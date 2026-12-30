import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// E1b 第二轮返修（l1）：G2-g3-03、G2-g7-06。网页写入（W-35 到 W-37）在写之前核对运行仍是 active，并锁住登记行到事务结束（与场景任务的 activeRunDb 同一口径）。
// PGlite 只有一个会话，"清理等写事务提交"这一半测不出来（靠 PostgreSQL 的 for share 与清理的 update 互斥，同 admitAccountTx）；这里核对
// 先取锁、再写，以及清理开始后、清理完成后（会话仍有效）的写入都被拒、两张表都不写。
const h = vi.hoisted(() => ({ db: null as null | { as: <T>(role: string, fn: (q: Queryable) => Promise<T>) => Promise<T> } }));
vi.mock("@/lib/db/server", () => ({
  withWebTransaction: async <T,>(fn: (db: Queryable, ctx: unknown) => Promise<T>, options: { prepare?: (db: Queryable) => Promise<void> } = {}) => {
    if (!h.db) throw new Error("测试库没准备好");
    return h.db.as("test_web", async (q) => {
      await options.prepare?.(q);
      return fn(q, {});
    });
  },
}));

const { assertRunWritable, RunClosedError, withSessionWrite } = await import("./session");
type Resolved = Parameters<typeof withSessionWrite>[0];

const owner = (scope: string): Resolved => ({ viewer: { userId: "mock-owner", scope, via: "mock", debug: false }, role: "owner", follower: null });

describe("网页写入的运行门禁（E1b 第二轮 l1）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
    h.db = db;
    await db.as("test_worker", async (q) => {
      for (const [scope, status] of [["e2e-l1b-gate-active", "active"], ["e2e-l1b-gate-cleaning", "cleaning"], ["e2e-l1b-gate-cleaned", "cleaned"]]) {
        await q.query("insert into e2e_runs (scope, produced_by, status) values ($1, 'foundation.debug', $2)", [scope, status]);
      }
    });
  }, 120_000);
  afterAll(() => db.close());

  const submit = (scope: string) =>
    withSessionWrite(owner(scope), async (q) => {
      const c = (await q.query<{ id: string }>("insert into commands (scope, produced_by, kind, target, payload) values ($1, 'console.web', 'moved-in', 'x', '{}'::jsonb) returning id", [scope])).rows[0];
      await q.query("insert into command_secrets (scope, produced_by, command_id, code) values ($1, 'console.web', $2, '123456')", [scope, c?.id]);
      return c?.id;
    });
  const rows = (scope: string) =>
    db.as("test_worker", async (q) => ({
      commands: (await q.query("select 1 from commands where scope = $1", [scope])).rows.length,
      secrets: (await q.query("select 1 from command_secrets where scope = $1", [scope])).rows.length,
    }));

  it("G2-g3-03/G2-g7-06 缺口对照：没有门禁时，已清理的范围里网页事务照样写进 commands 和 command_secrets", async () => {
    const s = "e2e-l1b-gate-cleaned";
    await db.as("test_web", async (q) => {
      const c = (await q.query<{ id: string }>("insert into commands (scope, produced_by, kind, payload) values ($1, 'console.web', 'moved-in', '{}'::jsonb) returning id", [s])).rows[0];
      await q.query("insert into command_secrets (scope, produced_by, command_id, code) values ($1, 'console.web', $2, '123456')", [s, c?.id]);
    }, { viewer: "owner", commit: false });
  });

  it("G2-g3-03/G2-g7-06 运行还是 active：先 for share 锁住登记行，再写；两张表各一行", async () => {
    const s = "e2e-l1b-gate-active";
    await db.as("test_web", async (q) => {
      const seen: string[] = [];
      const spy: Queryable = { query: (sql: string, params?: unknown[]) => (seen.push(sql.trim().replace(/\s+/g, " ")), q.query(sql, params)) } as Queryable;
      await assertRunWritable(spy, s);
      expect(seen).toEqual(["select status from e2e_runs where scope = $1 for share"]);
    }, { commit: false });
    expect(await submit(s)).toMatch(/^[0-9a-f-]{36}$/);
    expect(await rows(s)).toEqual({ commands: 1, secrets: 1 });
  });

  it("G2-g3-03/G2-g7-06 清理中断后（cleaning）、清理完成后（cleaned）会话仍有效：都抛 RunClosedError（调用方回 409 run-not-active），两张表都不写", async () => {
    for (const s of ["e2e-l1b-gate-cleaning", "e2e-l1b-gate-cleaned"]) {
      await expect(submit(s)).rejects.toBeInstanceOf(RunClosedError);
      expect(await rows(s)).toEqual({ commands: 0, secrets: 0 });
    }
  });

  it("没登记的 e2e- 范围（manual-test 的 Privy 测试范围）与 live 不查 e2e_runs、不拦（与 admitAccountTx 同一口径）", async () => {
    await db.as("test_web", async (q) => {
      const seen: string[] = [];
      const spy: Queryable = { query: (sql: string, params?: unknown[]) => (seen.push(sql), q.query(sql, params)) } as Queryable;
      await assertRunWritable(spy, "live");
      expect(seen).toEqual([]);
      await expect(assertRunWritable(q, "e2e-manual-test")).resolves.toBeUndefined();
    }, { commit: false });
  });
});
