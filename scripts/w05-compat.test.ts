import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createBootstrapTestDb, type TestDb } from "@/lib/testing/pglite";
import { PRICE_READINGS_COMPAT_DISPOSABLE, PRICE_READINGS_COMPAT_DROP, PRICE_READINGS_COMPAT_MARKER, PRICE_READINGS_COMPAT_REGISTER, priceReadingsCompatSql } from "@/lib/testing/price-readings-compat";

// scripts/w05-compat.mjs（E1b G-g4-01）：只打印 SQL，不连数据库；和单元测试装的是同一份兼容表。纯 JS 模块，按路径动态导入。
type Script = { main(argv: string[]): { code: number; out: string }; SOURCE: string; DROP: string; REGISTER: string };
const SCRIPT = "./w05-compat.mjs";
const load = async () => (await import(/* @vite-ignore */ SCRIPT)) as Script;

describe("scripts/w05-compat.mjs", () => {
  it("G-g4-01 默认按 test 角色打印，包在一个事务里；内容与单元测试装的同一份", async () => {
    const { main } = await load();
    const r = main([]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(priceReadingsCompatSql("test"));
    expect(r.out).toMatch(/^-- 只装进一次性测试库[^\n]*\nbegin;\n/);
    expect(r.out.trimEnd().endsWith("commit;")).toBe(true);
    expect(r.out).not.toContain(':"web_role"');
    expect(r.out).toContain("to test_web, test_worker");
  });
  it("G-g4-01 --scope preview 换成预览角色；prod 与其他写法拒绝", async () => {
    const { main } = await load();
    expect(main(["--scope", "preview"]).out).toContain("to preview_web, preview_worker");
    expect(main(["--scope", "prod"]).code).toBe(2);
    expect(main(["--apply"]).code).toBe(2);
  });
  it("G-g4-01 --drop 只打印删表；脚本里没有任何连库的代码", async () => {
    const { main, DROP } = await load();
    expect(main(["--drop"])).toEqual({ code: 0, out: DROP + "\n" });
    const text = readFileSync("scripts/w05-compat.mjs", "utf8");
    expect(text).not.toMatch(/from "pg"|import\("pg"\)|process\.env|child_process/);
  });
  it("兼容表不在 db/migrations 里（正式表由 prices 的迁移交付）", async () => {
    const { SOURCE } = await load();
    expect(SOURCE.startsWith("src/lib/testing/")).toBe(true);
    const migrations = readFileSync("db/migrations/20261228170000_foundation_schema.sql", "utf8");
    expect(migrations).not.toMatch(/create table price_readings/);
  });
});

// E1b 第二轮（l3）G2-g7-07：--drop 原来打印的是不带条件的 drop table if exists price_readings，当前 schema 已有 prices 的正式表时会把它删掉。
// 现在只删带兼容表标记的表，并先核对不是生产 schema、生产角色；在只装引导迁移的一次性库（PGlite）里实跑。
describe("G2-g7-07 兼容表删表前核对标记与 schema", () => {
  const OFFICIAL = `create table price_readings (id uuid primary key default gen_random_uuid(), scope text not null, produced_by text not null, trading_day date not null, unique (scope, trading_day), check (scope = 'live' or scope like 'e2e-%'));
    alter table price_readings enable row level security;`;
  const regclass = async (db: TestDb) => (await db.as(`${db.scope}_migrator`, (q) => q.query<{ r: string | null }>("select to_regclass('price_readings')::text as r"))).rows[0]?.r ?? null;
  const drop = (db: TestDb) => db.as(`${db.scope}_migrator`, (q) => q.query(PRICE_READINGS_COMPAT_DROP));
  // E1b 第三轮 G3-c-03：删表 SQL 先核对"当前库登记为一次性目标"，下面两条原有用例在删之前先登记（断言不变）。
  const register = (db: TestDb) => db.as(`${db.scope}_migrator`, (q) => q.query(PRICE_READINGS_COMPAT_REGISTER));

  it("G2-g7-07 脚本的 --drop 与 TS 一侧是同一段；装表 SQL 写标记", async () => {
    const { main, DROP } = await load();
    expect(DROP).toBe(PRICE_READINGS_COMPAT_DROP);
    expect(main(["--drop"]).out).toBe(PRICE_READINGS_COMPAT_DROP + "\n");
    expect(DROP).not.toMatch(/drop table if exists price_readings/);
    expect(priceReadingsCompatSql("test")).toContain(`comment on table price_readings is '${PRICE_READINGS_COMPAT_MARKER}';`);
  });
  it("G2-g7-07 带标记的兼容表：删得掉；再跑一次只提示、不报错", async () => {
    const db = await createBootstrapTestDb("test", { extraMigrations: [priceReadingsCompatSql("test")] });
    try {
      expect(await regclass(db)).toBe("price_readings");
      await register(db);
      await drop(db);
      expect(await regclass(db)).toBeNull();
      await expect(drop(db)).resolves.toBeDefined();
    } finally {
      await db.close();
    }
  }, 120_000);
  it("G2-g7-07 同名的正式表（没有标记）：拒绝，表和行都还在", async () => {
    const db = await createBootstrapTestDb("test", { extraMigrations: [OFFICIAL] });
    try {
      await db.as("test_migrator", (q) => q.query("insert into price_readings (scope, produced_by, trading_day) values ('live', 'prices.daily', '2027-01-05')"));
      await register(db);
      await expect(drop(db)).rejects.toThrow(/没有 W-05 兼容表的标记/);
      expect(await regclass(db)).toBe("price_readings");
      expect((await db.as("test_migrator", (q) => q.query("select 1 from price_readings where scope = 'live'"))).rows).toHaveLength(1);
    } finally {
      await db.close();
    }
  }, 120_000);
  it("G2-g7-07 生产 schema：即使带标记也拒绝，表还在", async () => {
    const db = await createBootstrapTestDb("prod", { extraMigrations: [`${OFFICIAL}\ncomment on table price_readings is '${PRICE_READINGS_COMPAT_MARKER}';`] });
    try {
      await expect(drop(db)).rejects.toThrow(/不在生产 schema 或生产角色下执行/);
      expect(await regclass(db)).toBe("price_readings");
    } finally {
      await db.close();
    }
  }, 120_000);
});

// E1b 第三轮返修（G3-c-03）：--drop 原来只排除生产 schema、生产角色再核对表标记；共享测试库若误装了带标记的兼容表，生成的 SQL 照样删表。
// 现在要先用 --register 把一次性库（库名与 schema）显式登记在 schema 注释里，删表 SQL 在核对表标记之前先核对当前库与登记一致。
describe("G3-c-03 兼容表只在登记过的一次性库里删", () => {
  const MARKED = priceReadingsCompatSql("test");
  const regclass = async (db: TestDb) => (await db.as(`${db.scope}_migrator`, (q) => q.query<{ r: string | null }>("select to_regclass('price_readings')::text as r"))).rows[0]?.r ?? null;
  const drop = (db: TestDb) => db.as(`${db.scope}_migrator`, (q) => q.query(PRICE_READINGS_COMPAT_DROP));
  const register = (db: TestDb) => db.as(`${db.scope}_migrator`, (q) => q.query(PRICE_READINGS_COMPAT_REGISTER));
  const seedRow = (db: TestDb) => db.as("test_migrator", (q) => q.query("insert into price_readings (scope, produced_by, trading_day) values ('e2e-g3c03', 'fixture', '2027-01-05')"));

  it("G3-c-03 脚本的 --register 与 TS 一侧同一段；用法里列出 --register", async () => {
    const { main, REGISTER } = await load();
    expect(REGISTER).toBe(PRICE_READINGS_COMPAT_REGISTER);
    expect(main(["--register"])).toEqual({ code: 0, out: PRICE_READINGS_COMPAT_REGISTER + "\n" });
    expect(main(["--register", "x"]).code).toBe(2);
    expect(PRICE_READINGS_COMPAT_REGISTER).toContain(PRICE_READINGS_COMPAT_DISPOSABLE);
    expect(PRICE_READINGS_COMPAT_DROP).toContain(PRICE_READINGS_COMPAT_DISPOSABLE);
    // 删表 SQL 里登记核对排在表标记核对之前。
    expect(PRICE_READINGS_COMPAT_DROP.indexOf(PRICE_READINGS_COMPAT_DISPOSABLE)).toBeLessThan(PRICE_READINGS_COMPAT_DROP.indexOf("obj_description(target"));
  });
  it("G3-c-03 共享目标（没登记）：同样带标记的兼容表也拒绝，表和行都还在", async () => {
    const db = await createBootstrapTestDb("test", { extraMigrations: [MARKED] });
    try {
      await seedRow(db);
      await expect(drop(db)).rejects.toThrow(/没有登记为一次性库/);
      expect(await regclass(db)).toBe("price_readings");
      expect((await db.as("test_migrator", (q) => q.query("select 1 from price_readings where scope = 'e2e-g3c03'"))).rows).toHaveLength(1);
    } finally {
      await db.close();
    }
  }, 120_000);
  it("G3-c-03 登记的是别的库或别的 schema（注释对不上）：拒绝，表还在；登记过的一次性目标：删得掉", async () => {
    const db = await createBootstrapTestDb("test", { extraMigrations: [MARKED] });
    try {
      await seedRow(db);
      await db.as("test_migrator", (q) => q.query(`do $$ begin execute format('comment on schema %I is %L', current_schema(), format('${PRICE_READINGS_COMPAT_DISPOSABLE} db=%s schema=%s', 'another-db', current_schema())); end $$;`));
      await expect(drop(db)).rejects.toThrow(/没有登记为一次性库/);
      await db.as("test_migrator", (q) => q.query(`do $$ begin execute format('comment on schema %I is %L', current_schema(), format('${PRICE_READINGS_COMPAT_DISPOSABLE} db=%s schema=%s', current_database(), 'business_other')); end $$;`));
      await expect(drop(db)).rejects.toThrow(/没有登记为一次性库/);
      expect(await regclass(db)).toBe("price_readings");
      await register(db);
      await drop(db);
      expect(await regclass(db)).toBeNull();
    } finally {
      await db.close();
    }
  }, 120_000);
  it("G3-c-03 登记过的一次性目标里没有标记的正式表：照旧拒绝，原行还在；生产 schema 登记本身也拒绝", async () => {
    const db = await createBootstrapTestDb("test", { extraMigrations: ["create table price_readings (id uuid primary key default gen_random_uuid(), scope text not null, produced_by text not null, trading_day date not null, unique (scope, trading_day), check (scope = 'live' or scope like 'e2e-%')); alter table price_readings enable row level security;"] });
    try {
      await seedRow(db);
      await register(db);
      await expect(drop(db)).rejects.toThrow(/没有 W-05 兼容表的标记/);
      expect((await db.as("test_migrator", (q) => q.query("select 1 from price_readings where scope = 'e2e-g3c03'"))).rows).toHaveLength(1);
    } finally {
      await db.close();
    }
    const prod = await createBootstrapTestDb("prod");
    try {
      await expect(register(prod)).rejects.toThrow(/不在生产 schema 或生产角色下执行/);
    } finally {
      await prod.close();
    }
  }, 120_000);
});
