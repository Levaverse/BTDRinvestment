import { describe, expect, it } from "vitest";
import { localPostgresUrl, RESET_SQL } from "./pglite";

// 连 PostgreSQL 服务端跑权限测试（审查返修 R1-F18，plan 3.3）：会删 schema 和角色，只许本机。
describe("TEST_POSTGRES_URL", () => {
  it("只认本机回环地址", () => {
    expect(localPostgresUrl("postgres://postgres:postgres@localhost:5432/postgres")).toBe(true);
    expect(localPostgresUrl("postgresql://postgres@127.0.0.1:5432/postgres")).toBe(true);
    expect(localPostgresUrl("postgres://u:p@ep-x-pooler.example.neon.tech/neondb")).toBe(false);
    expect(localPostgresUrl("postgres://u:p@localhost.evil.example/db")).toBe(false);
    expect(localPostgresUrl("mysql://localhost/db")).toBe(false);
    expect(localPostgresUrl("not a url")).toBe(false);
  });
  it("a4-F6 按 pg 实际连的主机判断：查询参数 host= 指到别处的拒绝", () => {
    expect(localPostgresUrl("postgres://localhost/postgres?host=db.example.invalid")).toBe(false);
    expect(localPostgresUrl("postgres://127.0.0.1/postgres?host=ep-x.example.neon.tech")).toBe(false);
    expect(localPostgresUrl("postgres://localhost/postgres?host=/var/run/postgresql")).toBe(false);
    expect(localPostgresUrl("postgres://db.example.invalid/postgres?host=localhost")).toBe(true);
    expect(localPostgresUrl("postgres://u:p@[::1]:5432/postgres")).toBe(true);
  });
  it("重置只碰测试用的 schema 与角色", () => {
    expect(RESET_SQL).toMatch(/^drop schema if exists business_test, business_prod, business_test_backup, business_prod_backup cascade;/);
    expect(RESET_SQL).not.toMatch(/drop database|drop schema public/i);
  });
});

// E1b 第二轮（l3）G2-g6-01、G2-g6-02：prices 按 plan 4.1 把正式的 price_readings 迁移放进 db/migrations 之后，
// 自己建 price_readings（W-05 兼容表、合成表）或要"还没有这张表"的测试，都要只装引导迁移。这里在一份临时检出里模拟"追加了 prices 迁移"的仓库：
// 全部迁移的库照样建得起来、有正式表；在它上面再装兼容表失败（这就是缺口）；只装引导迁移的库装得上兼容表、也没有正式表。
describe("只装引导迁移的测试库（G2-g6-01、G2-g6-02）", () => {
  const PRICES_MIGRATION = `create table price_readings (
  id uuid primary key default gen_random_uuid(), scope text not null, produced_by text not null, created_at timestamptz not null default now(),
  trading_day date not null, usable boolean not null default false, check (scope = 'live' or scope like 'e2e-%'), unique (scope, trading_day));
alter table price_readings enable row level security;
grant select, insert, update, delete on price_readings to :"web_role", :"worker_role";
create policy price_readings_worker_read on price_readings for select to :"worker_role" using (scope = 'live' or (scope like 'e2e-%' and current_user in ('test_worker', 'preview_worker')));
`;
  it("G2-g6-01 追加了 prices 迁移的检出：createTestDb 有正式表、再装兼容表失败；createBootstrapTestDb 没有正式表、装得上兼容表", async () => {
    const { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { vi } = await import("vitest");
    const here = process.cwd();
    const tmp = mkdtempSync(join(tmpdir(), "bootstrap-db-"));
    try {
      for (const f of ["db/migrations/20261228170000_foundation_schema.sql", ".github/scripts/local-roles.sql", "docs/modules.json", "src/lib/testing/price-readings-compat.sql"]) {
        mkdirSync(join(tmp, f, ".."), { recursive: true });
        cpSync(join(here, f), join(tmp, f));
      }
      writeFileSync(join(tmp, "db/migrations/20270102000000_prices_readings.sql"), PRICES_MIGRATION);
      process.chdir(tmp);
      vi.resetModules();
      const fresh = await import("./pglite");
      const { priceReadingsCompatSql } = await import("./price-readings-compat");
      expect(fresh.migrationFiles()).toEqual(["20261228170000_foundation_schema.sql", "20270102000000_prices_readings.sql"]);
      expect(fresh.bootstrapMigrationFiles()).toEqual(["20261228170000_foundation_schema.sql"]);
      expect(fresh.appendMigrationProblems()).toEqual([]);
      const has = async (db: Awaited<ReturnType<typeof fresh.createTestDb>>) =>
        (await db.as("test_migrator", (q) => q.query<{ r: string | null }>("select to_regclass('price_readings')::text as r"))).rows[0]?.r ?? null;
      const all = await fresh.createTestDb("test");
      try {
        expect(await has(all)).toBe("price_readings");
      } finally {
        await all.close();
      }
      // 缺口：全部迁移的库再装兼容表（placeholder-drill、e1c-preseeded 原来的初始化）就失败。
      await expect(fresh.createTestDb("test", { extraMigrations: [priceReadingsCompatSql("test")] })).rejects.toThrow(/price_readings 已存在/);
      const boot = await fresh.createBootstrapTestDb("test");
      try {
        expect(await has(boot)).toBeNull();
      } finally {
        await boot.close();
      }
      const compat = await fresh.createBootstrapTestDb("test", { extraMigrations: [priceReadingsCompatSql("test")] });
      try {
        expect(await has(compat)).toBe("price_readings");
      } finally {
        await compat.close();
      }
    } finally {
      process.chdir(here);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 240_000);
  it("G2-g6-01 本线的兼容表演练、缺表对照与合成追加迁移都只装引导迁移", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["src/lib/testing/placeholder-drill.test.ts", "src/lib/testing/e1c-preseeded.test.ts"]) {
      const text = readFileSync(f, "utf8");
      expect(text, f).toContain('createBootstrapTestDb("test", { extraMigrations: [priceReadingsCompatSql("test")] })');
      expect(text, f).not.toMatch(/createTestDb\(/);
    }
    const rls = readFileSync("src/lib/db/rls.test.ts", "utf8");
    const block = rls.slice(rls.indexOf('describe("板块追加迁移之后'), rls.indexOf('describe("板块追加迁移的行级权限对照'));
    expect(block.match(/createBootstrapTestDb\("test", \{ extraMigrations:/g)).toHaveLength(3);
    expect(block).not.toMatch(/createTestDb\(/);
    // G2-g6-02 举一反三追加的行级权限对照两项，同样只装引导迁移。
    const controls = rls.slice(rls.indexOf('describe("板块追加迁移的行级权限对照'), rls.indexOf('describe("只有一份引导迁移'));
    expect(controls.match(/createBootstrapTestDb\("test", \{ extraMigrations:/g)).toHaveLength(2);
    expect(controls).not.toMatch(/createTestDb\(/);
  });
});
