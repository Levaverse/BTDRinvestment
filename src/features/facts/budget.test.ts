import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, localPostgresUrl, type TestDb } from "@/lib/testing/pglite";
import { monthRange, reserveCall } from "./calls";

// 额度的原子预留（plan 4.3、docs/wiring.md G2-g6-04）。两条连接的并发只在设了 TEST_POSTGRES_URL（本机回环地址的 PostgreSQL）时跑：
// PGlite 只有一个会话，测不出"第二个要等第一个"。去掉那把锁的对照也在这里：两个都预留成功，证明测的确实是锁。
const URL = process.env.TEST_POSTGRES_URL;
const SCOPE = "e2e-facts-lock";
const NOW = new Date("2026-11-21T13:00:00Z");
const A = "0001899123-26-000101";
const B = "0001899123-26-000111";
const LOCK = /pg_advisory_xact_lock/;
const withoutLock = (q: Queryable): Queryable => ({ query: (text, params) => q.query(LOCK.test(text) ? "select $1::text" : text, params) });
const seed = (db: TestDb, spent: string, at = "2026-11-19T13:00:00Z") =>
  db.as("test_migrator", async (q) => {
    await q.query("delete from model_calls where scope = $1", [SCOPE]);
    await q.query("insert into model_calls (scope, produced_by, accession, provider, attempt, status, reserve_usd, cost_usd, started_at) values ($1, 'fixture', 'x', 'claude', 1, 'ok', $2, $2, $3)", [SCOPE, spent, at]);
  });

describe("预留", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());
  const reserve = (accession: string, provider: "claude" | "codex" = "claude", now = NOW) => db.as("test_worker", (q) => reserveCall(q, SCOPE, accession, provider, now), { viewer: "system" });

  it("正好到 10 美元可以，再多就不行；上个月花的不算；Codex 不看费用，只看 3 次", async () => {
    await seed(db, "9.85");
    expect(await reserve(A)).toMatchObject({ ok: true, attempt: 1 });
    expect(await reserve(B)).toEqual({ ok: false, reason: "budget" });
    for (const attempt of [1, 2, 3]) expect(await reserve(B, "codex")).toMatchObject({ ok: true, attempt });
    expect(await reserve(B, "codex")).toEqual({ ok: false, reason: "call-limit" });
    await seed(db, "10", "2026-11-01T03:59:59Z"); // 美东还是 10 月 31 日
    expect(await reserve(A)).toMatchObject({ ok: true });
    await seed(db, "10", "2026-11-01T04:00:00Z");
    expect(await reserve(A)).toEqual({ ok: false, reason: "budget" });
    expect(monthRange(new Date("2026-12-01T04:30:00Z")).month).toBe("2026-11");
  });

  it("先取锁再合计：锁的语句排在读额度之前", async () => {
    await seed(db, "1");
    const seen: string[] = [];
    await db.as("test_worker", (q) => reserveCall({ query: (text, params) => (seen.push(text), q.query(text, params)) }, SCOPE, A, "claude", NOW), { viewer: "system" });
    expect(seen[0]).toMatch(LOCK);
    expect(seen.findIndex((t) => t.includes("sum("))).toBeGreaterThan(0);
  });
});

describe.skipIf(!URL)("两条连接同时预留（只在 TEST_POSTGRES_URL 的 PostgreSQL 上跑）", () => {
  let db: TestDb;
  let second: Client;
  beforeAll(async () => {
    if (!URL || !localPostgresUrl(URL)) throw new Error("TEST_POSTGRES_URL 只许指向本机");
    db = await createTestDb("test");
    second = new (await import("pg")).Client({ connectionString: URL });
    await second.connect();
  }, 120_000);
  afterAll(async () => {
    await second?.end();
    await db?.close();
  });

  const onSecond = async (wrap: (q: Queryable) => Queryable) => {
    await second.query("begin");
    await second.query("set local role test_worker");
    await second.query(`set local search_path to ${db.schema}, pg_catalog`);
    await second.query("select set_config('app.viewer', 'system', true), set_config('app.follower_id', '', true)");
    const q: Queryable = { query: async <R,>(text: string, params?: unknown[]) => { const r = await second.query(text, params); return { rows: r.rows as R[], rowCount: r.rowCount }; } };
    const out = await reserveCall(wrap(q), SCOPE, B, "claude", NOW);
    await second.query("commit");
    return out;
  };
  /** 第一条连接预留后先不提交，第二条这时来；返回第二条有没有等、两边各自的结果。 */
  const race = async (wrap: (q: Queryable) => Queryable) => {
    await seed(db, "9.84");
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let reserved = () => {};
    const ready = new Promise<void>((r) => (reserved = r));
    const first = db.as("test_worker", async (q) => {
      const out = await reserveCall(wrap(q), SCOPE, A, "claude", NOW);
      reserved();
      await gate;
      return out;
    }, { viewer: "system" });
    await ready;
    const other = onSecond(wrap);
    const waited = await Promise.race([other.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), 500))]);
    release();
    return { waited, first: await first, second: await other };
  };

  it("第二个等第一个提交，随后因超限被拒", async () => {
    expect(await race((q) => q)).toMatchObject({ waited: true, first: { ok: true }, second: { ok: false, reason: "budget" } });
  });
  it("对照：去掉锁，两个都预留成功（超限）", async () => {
    expect(await race(withoutLock)).toMatchObject({ waited: false, first: { ok: true }, second: { ok: true } });
  });
});
