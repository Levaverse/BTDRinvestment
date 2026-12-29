import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { accountAdmittedTx, admitAccountTx, RunClosedError } from "./session";

// 第三次审查 F11：400 人上限的计数与新增要串行。PGlite 只有一个会话，并发本身测不出来；这里核对先取锁、再计数，以及上限照常生效。
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());

describe("admitAccountTx", () => {
  it("先按范围取事务级咨询锁，再计数和新增", async () => {
    await db.as("test_web", async (q) => {
      const seen: string[] = [];
      const spy: Queryable = { query: (sql: string, params?: unknown[]) => (seen.push(sql.trim().split(/\s+/).slice(0, 2).join(" ")), q.query(sql, params)) } as Queryable;
      expect(await admitAccountTx(spy, "e2e-admit-1", "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(true);
      expect(seen[0]).toBe("select pg_advisory_xact_lock(hashtextextended('privy-accounts:'");
      // a4 审计 F10：取锁之后先核对这个 e2e- 运行没在清理（for share 锁住登记行），再计数和新增。
      expect(seen.slice(1)).toEqual(["select status", "select 1", "select count(*)::text", "insert into"]);
    }, { viewer: "system", commit: false });
  });
  it("到 400 个就拒绝新账号，已有账号照常", async () => {
    await db.as("test_migrator", async (q) => {
      await q.query("insert into privy_accounts (scope, produced_by, privy_user_id) select 'e2e-admit-2', 'fixture', 'did:privy:' || lpad(g::text, 25, '0') from generate_series(1, 399) g");
    });
    await db.as("test_web", async (q) => {
      expect(await admitAccountTx(q, "e2e-admit-2", "did:privy:new0000000000000000000001")).toBe(true);
      expect(await admitAccountTx(q, "e2e-admit-2", "did:privy:new0000000000000000000002")).toBe(false);
      expect(await admitAccountTx(q, "e2e-admit-2", "did:privy:" + "1".padStart(25, "0"))).toBe(true);
    }, { viewer: "system", commit: false });
  });
  it("a4-F2 accountAdmittedTx 只读核对登记：登记过的为真，没登记的为假，不新增", async () => {
    await db.as("test_web", async (q) => {
      expect(await accountAdmittedTx(q, "e2e-admit-3", "did:privy:ccccccccccccccccccccccccc")).toBe(false);
      expect(await admitAccountTx(q, "e2e-admit-3", "did:privy:ccccccccccccccccccccccccc")).toBe(true);
      expect(await accountAdmittedTx(q, "e2e-admit-3", "did:privy:ccccccccccccccccccccccccc")).toBe(true);
      expect(await accountAdmittedTx(q, "e2e-admit-3", "did:privy:ddddddddddddddddddddddddd")).toBe(false);
      expect((await q.query("select count(*)::int as n from privy_accounts where scope = 'e2e-admit-3'")).rows).toEqual([{ n: 1 }]);
    }, { viewer: "system", commit: false });
  });
  it("a4-F10 已在清理或清理完的运行：不再登记账号；没登记的范围、active 的运行照常", async () => {
    await db.as("test_migrator", async (q) => {
      await q.query("insert into e2e_runs (scope, produced_by, status) values ('e2e-admit-cleaned', 'fixture', 'cleaned'), ('e2e-admit-cleaning', 'fixture', 'cleaning'), ('e2e-admit-active', 'fixture', 'active')");
    });
    await db.as("test_web", async (q) => {
      await expect(admitAccountTx(q, "e2e-admit-cleaned", "did:privy:eeeeeeeeeeeeeeeeeeeeeeeee")).rejects.toBeInstanceOf(RunClosedError);
    }, { viewer: "system", commit: false });
    await db.as("test_web", async (q) => {
      await expect(admitAccountTx(q, "e2e-admit-cleaning", "did:privy:eeeeeeeeeeeeeeeeeeeeeeeee")).rejects.toBeInstanceOf(RunClosedError);
    }, { viewer: "system", commit: false });
    await db.as("test_web", async (q) => {
      expect(await admitAccountTx(q, "e2e-admit-active", "did:privy:eeeeeeeeeeeeeeeeeeeeeeeee")).toBe(true);
      expect(await admitAccountTx(q, "e2e-admit-unregistered", "did:privy:eeeeeeeeeeeeeeeeeeeeeeeee")).toBe(true);
    }, { viewer: "system", commit: false });
    await db.as("test_migrator", async (q) => {
      expect((await q.query("select scope from privy_accounts where scope in ('e2e-admit-cleaned', 'e2e-admit-cleaning')")).rows).toEqual([]);
    });
  });
});
