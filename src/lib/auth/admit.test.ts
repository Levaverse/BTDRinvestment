import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { admitAccountTx } from "./session";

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
      expect(seen.slice(1)).toEqual(["select 1", "select count(*)::text", "insert into"]);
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
});
