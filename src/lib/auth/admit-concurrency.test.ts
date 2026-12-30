import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, localPostgresUrl, type TestDb } from "@/lib/testing/pglite";
import { AdmissionIsolationError, admitAccountTx } from "./session";

// 审查欠账一轮（R1-F20，plan 2.9 Q10、PV-14）：400 人上限的名额分配在两条真正的数据库连接上并发。PGlite 只有一个会话，测不出
// "第二个新账号要等第一个提交"，所以这份和 run-gate-concurrency.test.ts 一样只在设了 TEST_POSTGRES_URL（CI 的 PostgreSQL 服务容器，
// 只许本机回环地址）时跑：一条连接是 createTestDb 的连接，另一条是新开的 pg 连接，两条都以网页角色、system 身份执行 admitAccountTx。
// 证明两件事：已有 399 个账号时两个新账号同时到，只有一个获准，另一个等前一个提交后被拒，总数正好 400；
// 调用方事务是 repeatable read、快照在对方提交之前就定了的，不会凭旧快照读到 399 而第 401 个获准，而是抛错、不登记。
const URL = process.env.TEST_POSTGRES_URL;
const SCOPE = "e2e-admit-race";
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const settledWithin = async (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

describe.skipIf(!URL)("400 人上限的名额分配在两条连接上并发（只在 TEST_POSTGRES_URL 的 PostgreSQL 上跑）", () => {
  let db: TestDb;
  let second: Client;
  beforeAll(async () => {
    if (!URL || !localPostgresUrl(URL)) throw new Error("TEST_POSTGRES_URL 只许指向本机");
    db = await createTestDb("test");
    const pg = await import("pg");
    second = new pg.Client({ connectionString: URL });
    await second.connect();
  }, 120_000);
  afterAll(async () => {
    await second?.end();
    await db?.close();
  });

  const wrap = (): Queryable =>
    ({
      query: async <R,>(sql: string, params?: unknown[]) => {
        const r = await second.query(sql, params);
        return { rows: r.rows as R[], rowCount: r.rowCount ?? r.rows.length };
      },
    }) as Queryable;
  /** 第二条连接上的网页事务（网页角色、system 身份），按给的隔离级别开头；fn 抛错就回滚。 */
  const onSecond = async <T,>(isolation: string, fn: (q: Queryable) => Promise<T>): Promise<T> => {
    await second.query(`begin isolation level ${isolation}`);
    await second.query("set local role test_web");
    await second.query(`set local search_path to ${db.schema}, pg_catalog`);
    await second.query("select set_config('app.viewer', 'system', true), set_config('app.follower_id', '', true)");
    try {
      const out = await fn(wrap());
      await second.query("commit");
      return out;
    } catch (error) {
      await second.query("rollback");
      throw error;
    }
  };
  const reset = () =>
    db.as("test_migrator", async (q) => {
      await q.query("delete from privy_accounts where scope = $1", [SCOPE]);
      await q.query("insert into privy_accounts (scope, produced_by, privy_user_id) select $1, 'fixture', 'did:privy:' || lpad(g::text, 25, '0') from generate_series(1, 399) g", [SCOPE]);
    });
  const total = () => db.as("test_migrator", async (q) => Number((await q.query<{ n: string }>("select count(*)::text as n from privy_accounts where scope = $1", [SCOPE])).rows[0]?.n));

  it("399 个账号时两个新账号同时到：先拿到名额的提交之前另一个在等，提交后它被拒，总数正好 400", async () => {
    await reset();
    const firstAdmitted = deferred();
    const releaseFirst = deferred();
    const first = db.as("test_web", async (q) => {
      const ok = await admitAccountTx(q, SCOPE, "did:privy:race0000000000000000000001");
      firstAdmitted.resolve();
      await releaseFirst.promise;
      return ok;
    }, { viewer: "system" });
    await firstAdmitted.promise;
    const other = onSecond("read committed", (q) => admitAccountTx(q, SCOPE, "did:privy:race0000000000000000000002"));
    expect(await settledWithin(other, 500), "第一个没提交时第二个应在等名额").toBe(false);
    releaseFirst.resolve();
    expect(await first).toBe(true);
    expect(await other).toBe(false);
    expect(await total()).toBe(400);
  }, 30_000);

  it("调用方是 repeatable read、快照早于对方提交：不凭旧快照的 399 获准第 401 个，抛错、不登记", async () => {
    await reset();
    const snapshotTaken = deferred();
    const firstDone = deferred();
    const late = onSecond("repeatable read", async (q) => {
      await q.query("select count(*) from privy_accounts where scope = $1", [SCOPE]);
      snapshotTaken.resolve();
      await firstDone.promise;
      return admitAccountTx(q, SCOPE, "did:privy:race0000000000000000000004");
    });
    await snapshotTaken.promise;
    expect(await db.as("test_web", (q) => admitAccountTx(q, SCOPE, "did:privy:race0000000000000000000003"), { viewer: "system" })).toBe(true);
    firstDone.resolve();
    await expect(late).rejects.toBeInstanceOf(AdmissionIsolationError);
    expect(await total()).toBe(400);
  }, 30_000);
});
