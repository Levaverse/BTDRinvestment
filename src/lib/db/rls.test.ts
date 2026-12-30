import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appendMigrationProblems, bootstrapMigrationFiles, createBootstrapTestDb, createTestDb, migrationFiles, rejected, type TestDb } from "@/lib/testing/pglite";
import { priceReadingsCompatSql } from "@/lib/testing/price-readings-compat";

/**
 * 表结构规则：地基迁移建的 38 张表都在；每张表（含各板块以后追加的，例如 prices 的 price_readings）都有 scope 与 produced_by，
 * 唯一键都含 scope。不按总表数卡，板块追加表不会让地基测试变红（审查返修 R2-F20）。返回不满足的地方。
 */
async function tableShapeProblems(db: TestDb): Promise<string[]> {
  const problems: string[] = [];
  const rows = await db.pg.query<{ table_name: string; cols: string[] }>(`
    select table_name, array_agg(column_name::text) as cols from information_schema.columns
    where table_schema = $1 and table_name in (select table_name from information_schema.tables where table_schema = $1 and table_type = 'BASE TABLE')
    group by table_name`, [db.schema]);
  const foundation = foundationTables();
  if (foundation.length !== 38) problems.push(`地基迁移建了 ${foundation.length} 张表`);
  const present = new Set(rows.rows.map((r) => r.table_name));
  for (const t of foundation) if (!present.has(t)) problems.push(`${t} 不在`);
  for (const r of rows.rows) for (const col of ["scope", "produced_by"]) if (!r.cols.includes(col)) problems.push(`${r.table_name} 没有 ${col}`);
  const uniques = await db.pg.query<{ def: string; rel: string }>(`
    select pg_get_indexdef(i.indexrelid) as def, c.relname as rel from pg_index i join pg_class c on c.oid = i.indrelid
    join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and i.indisunique and not i.indisprimary`, [db.schema]);
  for (const u of uniques.rows) if (!/\bscope\b/.test(u.def)) problems.push(`${u.rel} 的唯一键不含 scope`);
  // 主键不含 scope 的唯一例外（a4 审计 F5）：主键只能是数据库随机生成的 uuid 列 id（不是业务编号），场景预置只许写按范围推导的 "@名字"
  // （src/lib/debug/scenario.ts#assertScopedIds）。别的主键写法（业务编号、不带随机默认值）一律当作"唯一键不含 scope"拦下。
  const pks = await db.pg.query<{ rel: string; cols: string; def: string | null; type: string }>(`
    select c.relname as rel, string_agg(a.attname, ',' order by a.attnum) as cols, max(pg_get_expr(d.adbin, d.adrelid)) as def, max(format_type(a.atttypid, a.atttypmod)) as type
    from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum = any(i.indkey)
    left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
    where n.nspname = $1 and i.indisprimary group by c.relname`, [db.schema]);
  for (const pk of pks.rows) if (!/\bscope\b/.test(pk.cols) && !(pk.cols === "id" && pk.type === "uuid" && pk.def === "gen_random_uuid()")) problems.push(`${pk.rel} 的主键不含 scope，也不是随机生成的 id`);
  return problems;
}

/** 地基迁移文件里建的表（按 create table 数）。 */
function foundationTables(): string[] {
  const sql = readFileSync(join(process.cwd(), "db/migrations/20261228170000_foundation_schema.sql"), "utf8");
  return [...sql.matchAll(/^create table (\w+)/gm)].map((m) => m[1] as string);
}

// plan 3.1"行级权限"的角色表，在真实 PostgreSQL（PGlite）里用 prod_web、prod_worker、test_web、test_worker 实跑。
// 模板的迁移脚本没有类型声明：按路径动态导入，再标注它的签名。
type AssertTables = (client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, schema: string, scope: string) => Promise<void>;
const TEMPLATE_MIGRATE = "../../../.github/scripts/migrate-schema.mjs";
async function assertTables(...args: Parameters<AssertTables>): Promise<void> {
  const mod = (await import(/* @vite-ignore */ TEMPLATE_MIGRATE)) as { assertTables: AssertTables };
  return mod.assertTables(...args);
}

const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b2";
const E2E_A = "00000000-0000-4000-8000-0000000000e1";
const E2E_B = "00000000-0000-4000-8000-0000000000e2";

async function seedLive(db: TestDb, scope: string, a = A, b = B) {
  // 以迁移角色（表的属主）预置数据：属主不受行级权限约束。
  await db.as(`${db.scope}_migrator`, async (q) => {
    await q.query("insert into system_state (scope, produced_by, updated_by) values ($1, 'fixture', 'seed')", [scope]);
    await q.query("insert into holder_ledger (scope, produced_by, holder, available) values ($1, 'fixture', 'owner', 1000)", [scope]);
    await q.query("insert into holder_ledger (scope, produced_by, holder, available) values ($1, 'fixture', $2, 500)", [scope, a]);
    await q.query("insert into holder_ledger (scope, produced_by, holder, available) values ($1, 'fixture', $2, 300)", [scope, b]);
    for (const [id, user] of [[a, "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa"], [b, "did:privy:bbbbbbbbbbbbbbbbbbbbbbbbb"]]) {
      await q.query(
        "insert into followers (id, scope, produced_by, privy_user_id, signer_address, email, approved_at, status) values ($1, $2, 'fixture', $3, '0x00000000000000000000000000000000000000f1', 'f@example.com', now(), 'approved')",
        [id, scope, user],
      );
    }
    await q.query("insert into commands (scope, produced_by, kind) values ($1, 'fixture', 'pause')", [scope]);
    const cmd = await q.query<{ id: string }>("select id from commands where scope = $1 limit 1", [scope]);
    await q.query("insert into command_secrets (scope, produced_by, command_id, code) values ($1, 'fixture', $2, '123456')", [scope, cmd.rows[0]?.id]);
  });
}

describe("生产库（prod_web、prod_worker）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("prod");
    await seedLive(db, "live");
    await seedLive(db, "e2e-probe-1", E2E_A, E2E_B);
  }, 120_000);
  afterAll(() => db.close());

  it("迁移通过模板的表检查：每张表开行级权限、有明确策略、没有全放开、没有公开授权", async () => {
    // local-roles.sql 在 business_prod 里留了一张演示跨 schema 权限用的 permission_fixture（没有策略），不是迁移建的。
    await db.pg.exec("drop table business_prod.permission_fixture");
    await expect(assertTables({ query: (s: string, p?: unknown[]) => db.pg.query(s, p) }, "business_prod", "prod")).resolves.toBeUndefined();
  });

  it("prod_web 只读 live：写、改、删账本和暂停状态都被拒绝", async () => {
    await db.as("prod_web", async (q) => {
      expect((await q.query("select * from system_state where scope = 'live'")).rows).toHaveLength(1);
      expect(await rejected(q, "insert into holder_ledger (scope, produced_by, holder) values ('live', 'x', 'evil')")).toMatch(/row-level security/);
      expect(await rejected(q, "insert into system_state (scope, produced_by, updated_by) values ('live', 'x', 'x')")).toMatch(/row-level security|duplicate/);
      expect((await q.query("update system_state set pause_level = 'none' where scope = 'live'")).rowCount).toBe(0);
      expect((await q.query("delete from holder_ledger where scope = 'live'", [])).rowCount).toBe(0);
    }, { viewer: "owner" });
    await db.as("prod_migrator", async (q) => {
      expect((await q.query("select * from holder_ledger where scope = 'live'")).rows).toHaveLength(3);
    });
  });

  it("prod_web 读不到 live 的动态码", async () => {
    await db.as("prod_web", async (q) => {
      expect((await q.query("select * from command_secrets")).rows).toHaveLength(0);
    });
  });

  it("prod_web 提交 live 指令：只许数据库生成的提交时间、待处理、核验字段为空", async () => {
    await db.as("prod_web", async (q) => {
      expect(await rejected(q, "insert into commands (scope, produced_by, kind) values ('live', 'console.web', 'pause')")).toBeNull();
      expect(await rejected(q, "insert into commands (scope, produced_by, kind, submitted_at) values ('live', 'console.web', 'sell', now() - interval '1 hour')")).toMatch(/row-level security/);
      expect(await rejected(q, "insert into commands (scope, produced_by, kind, verify_status) values ('live', 'console.web', 'sell', 'verified')")).toMatch(/row-level security/);
      expect(await rejected(q, "insert into commands (scope, produced_by, kind, verified_at) values ('live', 'console.web', 'sell', now())")).toMatch(/row-level security/);
      expect(await rejected(q, "insert into command_secrets (scope, produced_by, command_id, code) values ('live', 'console.web', gen_random_uuid(), '000000')")).toBeNull();
    }, { commit: false });
  });

  it("prod_web 碰不到 e2e- 行，也写不了不认识的范围", async () => {
    await db.as("prod_web", async (q) => {
      expect((await q.query("select * from system_state where scope like 'e2e-%'")).rows).toHaveLength(0);
      expect(await rejected(q, "insert into job_runs (scope, produced_by, cycle_id, job, status) values ('e2e-probe-1', 'x', 'c', 'j', 'ok')")).toMatch(/row-level security/);
      expect(await rejected(q, "insert into commands (scope, produced_by, kind) values ('staging', 'x', 'pause')")).toMatch(/row-level security|check constraint/);
    }, { viewer: "owner" });
  });

  it("prod_worker 读写 live、不能删；只能删 command_secrets；碰不到 e2e- 行", async () => {
    await db.as("prod_worker", async (q) => {
      expect(await rejected(q, "insert into job_runs (scope, produced_by, cycle_id, job, status) values ('live', 'runner', 'c1', 'j', 'ok')")).toBeNull();
      expect((await q.query("update system_state set pause_level = 'buy' where scope = 'live'")).rowCount).toBe(1);
      expect((await q.query("delete from holder_ledger where scope = 'live'")).rowCount).toBe(0);
      expect((await q.query("delete from command_secrets where scope = 'live'")).rowCount).toBe(1);
      expect((await q.query("select * from holder_ledger where scope like 'e2e-%'")).rows).toHaveLength(0);
      expect(await rejected(q, "insert into job_runs (scope, produced_by, cycle_id, job, status) values ('e2e-probe-1', 'x', 'c', 'j', 'ok')")).toMatch(/row-level security/);
    }, { commit: false });
  });

  it("跟投人只读得到自己的行；没绑定编号时什么都读不到；发起人看得到全部", async () => {
    const holders = (opts: { viewer?: string; followerId?: string }) =>
      db.as("prod_web", async (q) => (await q.query<{ holder: string }>("select holder from holder_ledger where scope = 'live' order by holder")).rows.map((r) => r.holder), opts);
    expect(await holders({})).toEqual([]);
    expect(await holders({ followerId: A })).toEqual([A]);
    expect(await holders({ followerId: B })).toEqual([B]);
    expect((await holders({ viewer: "owner" })).length).toBe(3);
    const followers = await db.as("prod_web", async (q) => (await q.query("select id from followers where scope = 'live'")).rows, { followerId: A });
    expect(followers).toEqual([{ id: A }]);
  });

  it("跟投人在 live 上只能以自己的身份登记跟投和提交赎回", async () => {
    await db.as("prod_web", async (q) => {
      const claim = "insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status) values ('live', 'follow.web', $1, 8453, 500, '0x00000000000000000000000000000000000000c3', 'searching')";
      expect(await rejected(q, claim, [A])).toBeNull();
      expect(await rejected(q, claim, [B])).toMatch(/row-level security/);
      expect(await rejected(q, "insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status) values ('live', 'follow.web', $1, 8453, 500, '0x0', 'confirmed')", [A])).toMatch(/row-level security/);
      expect(await rejected(q, "insert into redemptions (scope, produced_by, follower_id, trigger_kind) values ('live', 'follow.web', $1, 'self')", [A])).toBeNull();
      expect(await rejected(q, "insert into redemptions (scope, produced_by, follower_id, trigger_kind, verify_status) values ('live', 'follow.web', $1, 'self', 'verified')", [A])).toMatch(/row-level security/);
    }, { followerId: A, commit: false });
  });
});

describe("测试库（test_web、test_worker）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
    await seedLive(db, "live");
    await seedLive(db, "e2e-probe-2", E2E_A, E2E_B);
  }, 120_000);
  afterAll(() => db.close());

  it("迁移通过模板的表检查", async () => {
    await expect(assertTables({ query: (s: string, p?: unknown[]) => db.pg.query(s, p) }, "business_test", "test")).resolves.toBeUndefined();
  });

  it("test_web 对 e2e- 行可读写、可删；对 live 只读", async () => {
    await db.as("test_web", async (q) => {
      expect(await rejected(q, "insert into job_runs (scope, produced_by, cycle_id, job, status) values ('e2e-probe-2', 'x', 'c', 'j', 'ok')")).toBeNull();
      expect((await q.query("delete from system_state where scope = 'e2e-probe-2'")).rowCount).toBe(1);
      expect((await q.query("delete from system_state where scope = 'live'")).rowCount).toBe(0);
      expect(await rejected(q, "insert into holder_ledger (scope, produced_by, holder) values ('live', 'x', 'evil')")).toMatch(/row-level security/);
      expect((await q.query("select * from command_secrets where scope = 'live'")).rows).toHaveLength(0);
      expect((await q.query("select * from command_secrets where scope = 'e2e-probe-2'")).rows).toHaveLength(1);
    }, { viewer: "system", commit: false });
  });

  it("运行范围之间靠查询条件隔开，不是行级权限；生产与测试之间才是数据库权限（第二次审查 F15，docs/wiring.md S-05 起）", async () => {
    await db.as("test_worker", async (q) => {
      await q.query("insert into disclosures (scope, produced_by, accession, form) values ('e2e-other-run', 'test', 'abc', '6-K')");
      // 同一个测试角色看得到别的 e2e- 运行的行：行级权限不按运行分。
      expect((await q.query("select * from disclosures where scope = 'e2e-other-run'")).rows).toHaveLength(1);
      // 读取契约都带 scope = 运行编号，别的运行的行不会被返回。
      expect((await q.query("select * from disclosures where scope = $1", ["e2e-probe-2"])).rows.map((r) => r.scope)).not.toContain("e2e-other-run");
      // 测试角色碰不到生产 schema。
      expect(await rejected(q, "select * from business_prod.disclosures")).toMatch(/permission denied|does not exist/);
    }, { commit: false });
  });

  it("test_worker 对 e2e- 行有完整权限；对 live 可读写不能删", async () => {
    await db.as("test_worker", async (q) => {
      expect((await q.query("delete from holder_ledger where scope = 'e2e-probe-2'")).rowCount).toBe(3);
      expect((await q.query("delete from holder_ledger where scope = 'live'")).rowCount).toBe(0);
      expect((await q.query("update system_state set mode = 'shadow' where scope = 'live'")).rowCount).toBe(1);
      // 第二次审查 F3：live 的动态码只有 prod_worker 能删，test_worker 删不掉；e2e- 的照旧能删。
      expect((await q.query("select * from command_secrets where scope = 'live'")).rows).toHaveLength(1);
      expect((await q.query("delete from command_secrets where scope = 'live'")).rowCount).toBe(0);
      expect((await q.query("delete from command_secrets where scope = 'e2e-probe-2'")).rowCount).toBe(1);
    }, { commit: false });
  });

  it("每张表都有 scope 与 produced_by 两列，唯一键都含 scope", async () => {
    expect(await tableShapeProblems(db)).toEqual([]);
  });

  it("a4-F3 test_worker 不能把一行在 live 与 e2e- 之间改范围（改了就落进可删范围）；改同一范围里的其他列照旧", async () => {
    await db.as("test_worker", async (q) => {
      expect(await rejected(q, "update system_state set scope = 'e2e-probe-moved' where scope = 'live'")).toMatch(/row-level security/);
      expect(await rejected(q, "update holder_ledger set scope = 'live' where scope = 'e2e-probe-2'")).toMatch(/row-level security|duplicate/);
      expect(await rejected(q, "update disclosures set scope = 'e2e-probe-moved'")).toBeNull(); // 表是空的：没有行可改
      expect((await q.query("update system_state set mode = 'shadow' where scope = 'live'")).rowCount).toBe(1);
      expect((await q.query("select count(*)::int as n from system_state where scope = 'live'")).rows).toEqual([{ n: 1 }]);
    }, { commit: false });
    await db.as("test_web", async (q) => {
      expect(await rejected(q, "update system_state set scope = 'e2e-probe-other' where scope = 'e2e-probe-2'")).toMatch(/row-level security/);
      expect((await q.query("update system_state set mode = 'shadow' where scope = 'e2e-probe-2'")).rowCount).toBe(1);
    }, { commit: false });
  });

  it("a4-F3 每张地基表都有限制 scope 不变的 UPDATE 策略", async () => {
    const r = await db.pg.query<{ rel: string }>(
      "select c.relname as rel from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and not p.polpermissive and p.polcmd = 'w' and p.polname like '%_scope_fixed'",
      [db.schema],
    );
    // E1b 第三轮返修（G3-c-01，改正而不是放松）：这个库装的是 db/migrations 的全部迁移，prices 交付 price_readings、price_bars 时会照
    // 同样的写法带上 <表>_scope_fixed（plan 3.1、docs/wiring.md W-05 的开跑前提），原来的精确相等会让正确的板块迁移把 verify 变红。
    // 精确比较只限在地基表上：38 张地基表每张都有、一张不少；板块追加的表另由下一条检查行级权限都开着。
    const foundation = new Set(foundationTables());
    expect(r.rows.map((x) => x.rel).filter((rel) => foundation.has(rel)).sort()).toEqual([...foundationTables()].sort());
  });

  it("G3-c-01 完整迁移库里每张业务表（地基的、板块追加的）都开着行级权限；带范围不变策略的表都是业务表", async () => {
    const tables = await db.pg.query<{ rel: string; rls: boolean }>(
      "select c.relname as rel, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind = 'r'",
      [db.schema],
    );
    expect(tables.rows.filter((t) => !t.rls).map((t) => t.rel)).toEqual([]);
    for (const t of foundationTables()) expect(tables.rows.map((x) => x.rel), t).toContain(t);
    const fixed = await db.pg.query<{ rel: string }>(
      "select c.relname as rel from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and p.polname like '%_scope_fixed'",
      [db.schema],
    );
    const names = new Set(tables.rows.map((t) => t.rel));
    expect(fixed.rows.filter((x) => !names.has(x.rel))).toEqual([]);
  });

  it("G3-c-01 对照：多装一张照地基写法带 <表>_scope_fixed 的板块表，地基表的比较照旧通过；再装一张没开行级权限的表，会被查出来", async () => {
    // 合成表名，不用 price_readings：prices 交付正式表之后这条照样能装（地基单测不依赖板块交付状态，G-e1c-11）。
    const MODULE_TABLE = `create table g3c01_module_rows (id uuid primary key default gen_random_uuid(), scope text not null, produced_by text not null, check (scope = 'live' or scope like 'e2e-%'));
      alter table g3c01_module_rows enable row level security;
      grant select, insert, update, delete on g3c01_module_rows to test_web, test_worker;
      create policy g3c01_module_rows_worker_all on g3c01_module_rows for all to test_worker using (scope like 'e2e-%' and current_user = 'test_worker') with check (scope like 'e2e-%' and current_user = 'test_worker');
      create policy g3c01_module_rows_scope_fixed on g3c01_module_rows as restrictive for update to test_web, test_worker
        with check (scope = (select old_scope from g3c01_module_rows as prior (old_id, old_scope) where old_id = id));`;
    const NO_RLS = "create table g3c01_open_rows (id uuid primary key default gen_random_uuid(), scope text not null, produced_by text not null);";
    const extra = await createTestDb("test", { extraMigrations: [MODULE_TABLE, NO_RLS] });
    try {
      const fixed = (await extra.pg.query<{ rel: string }>(
        "select c.relname as rel from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and not p.polpermissive and p.polcmd = 'w' and p.polname like '%_scope_fixed'",
        [extra.schema],
      )).rows.map((x) => x.rel);
      expect(fixed).toContain("g3c01_module_rows");
      // 原来的精确相等在这里会失败（多了板块表）；改正后的比较只看地基表，照旧通过。
      expect([...fixed].sort()).not.toEqual([...foundationTables()].sort());
      const foundation = new Set(foundationTables());
      expect(fixed.filter((rel) => foundation.has(rel)).sort()).toEqual([...foundationTables()].sort());
      const open = (await extra.pg.query<{ rel: string }>(
        "select c.relname as rel from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind = 'r' and not c.relrowsecurity",
        [extra.schema],
      )).rows.map((x) => x.rel);
      expect(open).toEqual(["g3c01_open_rows"]);
    } finally {
      await extra.close();
    }
  }, 120_000);

  it("a4-F4 少付（mismatch）用过的转账不能再核销另一张付款单；没核销的凭证不占用", async () => {
    await db.as("test_worker", async (q) => {
      // 第六轮审查 F1：payouts 加了 mismatch_reason（status 为 mismatch 时必填），原来这条的少付行补上 short；其余断言不变。
      const sql = "insert into payouts (scope, produced_by, payout_address, chain_id, usdc_contract, amount, status, tx_hash, mismatch_reason) values ($1, 'fixture', 'payout-test', 1, 'contract-test', 10, $2, $3, $4)";
      expect(await rejected(q, sql, ["e2e-probe-2", "mismatch", "tx-under", "short"])).toBeNull();
      expect(await rejected(q, sql, ["e2e-probe-2", "paid", "tx-under", null])).toMatch(/duplicate key/);
      expect(await rejected(q, sql, ["e2e-probe-2", "pending", "tx-rejected", null])).toBeNull();
      expect(await rejected(q, sql, ["e2e-probe-2", "paid", "tx-rejected", null])).toBeNull();
      // 不同范围互不影响。
      expect(await rejected(q, sql, ["e2e-probe-3", "paid", "tx-under", null])).toBeNull();
    }, { commit: false });
  });

  it("第六轮审查 F1：收款地址或链不对、早于付款单也记金额不符（计划 4.8），但不核销——不记交易编号、不占唯一索引，也不挡这笔转账核销对的付款单", async () => {
    await db.as("test_worker", async (q) => {
      const sql = "insert into payouts (scope, produced_by, payout_address, chain_id, usdc_contract, amount, status, tx_hash, mismatch_reason) values ($1, 'fixture', 'payout-test', 1, 'contract-test', 10, $2, $3, $4)";
      const s = "e2e-probe-f1";
      // 不核销的金额不符：不能记交易编号。
      for (const reason of ["wrong-address", "wrong-chain", "wrong-token", "before-sheet", "unreadable"]) {
        expect(await rejected(q, sql, [s, "mismatch", "tx-wrong", reason]), reason).toMatch(/check constraint/);
        expect(await rejected(q, sql, [s, "mismatch", null, reason]), reason).toBeNull();
      }
      // 金额不符必须写原因；别的状态不写原因；原因只能是这六种。
      expect(await rejected(q, sql, [s, "mismatch", null, null])).toMatch(/check constraint/);
      expect(await rejected(q, sql, [s, "paid", "tx-paid", "short"])).toMatch(/check constraint/);
      expect(await rejected(q, sql, [s, "pending", null, "wrong-address"])).toMatch(/check constraint/);
      expect(await rejected(q, sql, [s, "mismatch", null, "other"])).toMatch(/check constraint/);
      // 那笔转错地址的转账还能核销它真正对得上的付款单；少付核销过的就不能再核销。
      expect(await rejected(q, sql, [s, "paid", "tx-wrong", null])).toBeNull();
      expect(await rejected(q, sql, [s, "mismatch", "tx-short", "short"])).toBeNull();
      expect(await rejected(q, sql, [s, "paid", "tx-short", null])).toMatch(/duplicate key/);
      expect(await rejected(q, sql, [s, "mismatch", "tx-short", "short"])).toMatch(/duplicate key/);
    }, { commit: false });
  });
});

describe("板块追加迁移之后（审查返修 R2-F20）", () => {
  // E1b 第二轮（l3）G2-g6-02：这三项自己建合成的 price_readings，只装引导迁移（createBootstrapTestDb）；
  // prices 的正式迁移进了 db/migrations 之后，全部迁移的库里已有同名表，用 createTestDb 会初始化失败。
  const extra = (unique: string) => `create table price_readings (id uuid primary key default gen_random_uuid(), scope text not null, produced_by text not null, trading_day date not null, ${unique}, check (scope = 'live' or scope like 'e2e-%'));
    alter table price_readings enable row level security;`;
  it("追加一张合规的表：表结构检查照样通过（旧实现按总数 38 卡，会变红）", async () => {
    const db = await createBootstrapTestDb("test", { extraMigrations: [extra("unique (scope, trading_day)")] });
    try {
      expect(await tableShapeProblems(db)).toEqual([]);
    } finally {
      await db.close();
    }
  }, 120_000);
  it("a4-F5 追加的表用业务编号作主键（不含 scope）：照样拦下", async () => {
    const sql = `create table price_readings (trading_day date primary key, scope text not null, produced_by text not null, check (scope = 'live' or scope like 'e2e-%'));
      alter table price_readings enable row level security;`;
    const db = await createBootstrapTestDb("test", { extraMigrations: [sql] });
    try {
      expect(await tableShapeProblems(db)).toEqual([expect.stringMatching(/^price_readings 的主键不含 scope/)]);
    } finally {
      await db.close();
    }
  }, 120_000);
  it("追加的表唯一键不含 scope：照样拦下", async () => {
    const db = await createBootstrapTestDb("test", { extraMigrations: [extra("unique (trading_day)")] });
    try {
      expect(await tableShapeProblems(db)).toEqual([expect.stringMatching(/^price_readings.*唯一键不含 scope$/)]);
    } finally {
      await db.close();
    }
  }, 120_000);
});

describe("板块追加迁移的行级权限对照（G2-g6-02 举一反三）", () => {
  const assertOn = (db: TestDb) => assertTables({ query: (sql: string, p?: unknown[]) => db.pg.query(sql, p) }, db.schema, db.scope);
  it("G2-g6-02 追加的表没开行级权限：模板的表检查拦下", async () => {
    const sql = `create table price_readings (id uuid primary key default gen_random_uuid(), scope text not null, produced_by text not null, trading_day date not null, unique (scope, trading_day), check (scope = 'live' or scope like 'e2e-%'));
      grant select on price_readings to :"web_role";`.replaceAll(':"web_role"', "test_web");
    const db = await createBootstrapTestDb("test", { extraMigrations: [sql] });
    try {
      await expect(assertOn(db)).rejects.toThrow(/Fix RLS.*price_readings/);
    } finally {
      await db.close();
    }
  }, 120_000);
  it("G2-g6-02 开了行级权限、策略同时看 scope 与 current_user 的追加表（W-05 兼容表）：模板的表检查通过", async () => {
    const db = await createBootstrapTestDb("test", { extraMigrations: [priceReadingsCompatSql("test")] });
    try {
      await expect(assertOn(db)).resolves.toBeUndefined();
      expect(await tableShapeProblems(db)).toEqual([]);
    } finally {
      await db.close();
    }
  }, 120_000);
});

describe("只有一份引导迁移（发起人 2026-12-29 定，审查 F1）", () => {
  // 原来的两份追加迁移（20261229070000 动态码删除、20261229082335 范围不变与付款单核销）从没在任何库上应用过（migrate.yml 没运行过），
  // 已并进引导迁移：E2 预演和发布链第 0 批只认一份 *_foundation_schema.sql。
  // E1b 第二轮（l3）G2-g6-02 改正：原来断言整个 db/migrations 只有这一份文件，prices 按 plan 4.1 追加任何合法的 *_prices_*.sql 都会让 verify 变红。
  // 这条测试要守的是"引导迁移只有一份"（E2 预演与发布链第 0 批只认一份 *_foundation_schema.sql）：引导迁移的清单仍断言为正好这一份、
  // 仍过模板的引导检查；清单之外的文件只许是合规的板块追加迁移（文件名、板块 ID、时间戳），并且逐个过模板的追加迁移检查（不带引导豁免，比原来多一道）。
  it("db/migrations 里的引导迁移只有 20261228170000_foundation_schema.sql，过得了模板的引导迁移检查；其余只许是合规的板块追加迁移", async () => {
    type Safe = (source: string, name: string, scope: string, opts?: { bootstrap?: boolean }) => string;
    const path = "../../../.github/scripts/migration-sql.mjs";
    const mod = (await import(/* @vite-ignore */ path)) as { safeMigration: Safe };
    expect(bootstrapMigrationFiles()).toEqual(["20261228170000_foundation_schema.sql"]);
    expect(migrationFiles()[0]).toBe("20261228170000_foundation_schema.sql");
    expect(appendMigrationProblems()).toEqual([]);
    for (const scope of ["test", "prod"]) {
      expect(() => mod.safeMigration(readFileSync(join(process.cwd(), "db/migrations/20261228170000_foundation_schema.sql"), "utf8"), "20261228170000_foundation_schema.sql", scope, { bootstrap: true }), scope).not.toThrow();
      for (const file of migrationFiles().filter((f) => !bootstrapMigrationFiles().includes(f))) {
        expect(() => mod.safeMigration(readFileSync(join(process.cwd(), "db/migrations", file), "utf8"), file, scope), `${file} ${scope}`).not.toThrow();
      }
    }
  });
  it("G2-g6-02 追加迁移的文件名规则：第二份引导迁移、未登记的板块、时间戳不晚于引导迁移、文件名不合规都报出来", () => {
    const boot = "20261228170000_foundation_schema.sql";
    const mods = ["foundation", "prices", "rules"];
    expect(appendMigrationProblems([boot, "20270102000000_prices_readings.sql", "20270103000000_rules_red-flags.sql"], mods)).toEqual([]);
    expect(appendMigrationProblems([boot, "20270102000000_foundation_schema.sql"], mods)).toEqual(["引导迁移应正好一份，现在 2 份"]);
    expect(appendMigrationProblems(["20270102000000_prices_readings.sql"], mods)).toEqual(["引导迁移应正好一份，现在 0 份"]);
    expect(appendMigrationProblems([boot, "20270102000000_quotes_readings.sql"], mods)).toEqual(["20270102000000_quotes_readings.sql：板块 quotes 不在 docs/modules.json"]);
    expect(appendMigrationProblems([boot, "20261228165959_prices_readings.sql"], mods)).toEqual(["20261228165959_prices_readings.sql：时间戳不晚于引导迁移"]);
    expect(appendMigrationProblems([boot, "2027_prices_readings.sql"], mods)).toEqual(["2027_prices_readings.sql：文件名不是 <14 位时间戳>_<板块ID>_<说明>.sql"]);
  });
  // G2-g6-02 举一反三：这一项数的是引导迁移建的表（*_scope_fixed 策略数 = 地基表数），板块追加的表也会带这条策略，所以只装引导迁移。
  it("并进来的内容都在：live 动态码只有 prod_worker 能删、每张表的范围不变策略、少付也算已核销的唯一索引，旧索引不在了", async () => {
    const db = await createBootstrapTestDb("test");
    try {
      const policy = (await db.as("test_migrator", (q) => q.query<{ qual: string }>("select pg_get_expr(polqual, polrelid) as qual from pg_policy where polname = 'command_secrets_worker_delete'"))).rows[0]?.qual ?? "";
      expect(policy).toContain("prod_worker");
      const idx = (await db.as("test_migrator", (q) => q.query<{ name: string; def: string }>("select indexname as name, indexdef as def from pg_indexes where schemaname = $1 and tablename = 'payouts'", [db.schema]))).rows;
      expect(idx.map((i) => i.name)).toContain("payouts_tx_applied_once");
      expect(idx.find((i) => i.name === "payouts_tx_applied_once")?.def).toContain("mismatch");
      expect(idx.map((i) => i.name)).not.toContain("payouts_tx_once");
      const fixed = (await db.as("test_migrator", (q) => q.query<{ n: string }>("select count(*)::text as n from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and p.polname like '%_scope_fixed'", [db.schema]))).rows[0]?.n;
      expect(Number(fixed)).toBe(foundationTables().length);
    } finally {
      await db.close();
    }
  }, 120_000);
});
