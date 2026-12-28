import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, rejected, type TestDb } from "@/lib/testing/pglite";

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

  it("test_worker 对 e2e- 行有完整权限；对 live 可读写不能删", async () => {
    await db.as("test_worker", async (q) => {
      expect((await q.query("delete from holder_ledger where scope = 'e2e-probe-2'")).rowCount).toBe(3);
      expect((await q.query("delete from holder_ledger where scope = 'live'")).rowCount).toBe(0);
      expect((await q.query("update system_state set mode = 'shadow' where scope = 'live'")).rowCount).toBe(1);
    }, { commit: false });
  });

  it("每张表都有 scope 与 produced_by 两列，唯一键都含 scope", async () => {
    const rows = await db.pg.query<{ table_name: string; cols: string[] }>(`
      select table_name, array_agg(column_name::text) as cols from information_schema.columns
      where table_schema = 'business_test' and table_name in (select table_name from information_schema.tables where table_schema = 'business_test' and table_type = 'BASE TABLE')
      group by table_name`);
    expect(rows.rows.length).toBe(38);
    for (const r of rows.rows) {
      expect(r.cols, r.table_name).toContain("scope");
      expect(r.cols, r.table_name).toContain("produced_by");
    }
    const uniques = await db.pg.query<{ def: string; rel: string }>(`
      select pg_get_indexdef(i.indexrelid) as def, c.relname as rel from pg_index i join pg_class c on c.oid = i.indrelid
      join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'business_test' and i.indisunique and not i.indisprimary`);
    for (const u of uniques.rows) expect(u.def, u.rel).toMatch(/\bscope\b/);
  });
});
