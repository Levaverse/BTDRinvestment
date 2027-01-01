import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activeDecision } from "@/lib/contracts/decision";
import { recordCompletion, checkCompletion } from "@/lib/contracts/completion";
import type { Queryable } from "@/lib/db/types";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { runDecide } from "./decide";
import { dayOf, newRun, play, type RulesRun, workerMock } from "./scenario-run";

// 锁定场景之外的口径：场景灌好起点以后，直接改数据、换时刻再跑 rules.decide。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => workerMock(() => tdb));
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb?.close());

const worker = <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { viewer: "system" });
const V13 = { completedOn: "2027-01-04", accession: "0001899123-27-000021", fieldNote: "合成" };
function decide(run: RulesRun, now: string, v13: typeof V13 | null = V13) {
  const at = new Date(now);
  return runDecide({ scope: run.scope, cycleId: now, now: at, clock: { now: () => at }, rules: loadRules({ v13 }), db: worker, scenario: null } as unknown as JobContext);
}
async function disclose(run: RulesRun, n: number, filedAt: string, key: string, value: string, status = "confirmed") {
  const accession = `0001899123-27-${String(n).padStart(6, "0")}`;
  await worker(async (db) => {
    await db.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'fixture', $2, '6-K', $3, true, $4)", [run.scope, accession, filedAt, "a".repeat(64)]);
    await db.query("insert into disclosure_documents (scope, produced_by, accession, name, complete, body) values ($1, 'fixture', $2, 'a.htm', true, 'x')", [run.scope, accession]);
    await db.query("insert into facts (scope, produced_by, fact_key, value, period, accession, method, status) values ($1, 'fixture', $2, $3, '2027-Q1', $4, 'code', $5)", [run.scope, key, value, accession, status]);
  });
  return accession;
}
const active = (run: RulesRun, today: string) => worker((db) => activeDecision(db, run.scope, today, loadRules({ v13: V13 }).revision));

describe("决策的有效性", () => {
  it("第二天条件被破坏：轮次作废，前一天的买入决策不再有效", async () => {
    const run = await play("rules-scout", "with-v13");
    expect((await active(run, "2027-01-06"))?.tier).toBe("scout-1");
    await disclose(run, 61, "2027-01-06T13:00:00Z", "phase1_delivered", "false");
    expect((await decide(run, "2027-01-07T01:30:00Z")).details).toMatchObject({ conclusion: "no-buy" });
    expect(await active(run, "2027-01-07")).toBeNull();
    expect((await run.rows("buy_rounds")).map((r) => r.status)).toEqual(["void"]);
  }, 60_000);

  it("第二天只是待核实：今天不买、旧决策失效，但这一轮不重开，确认后在原有效期内接着买", async () => {
    const run = await play("rules-scout", "with-v13");
    await disclose(run, 61, "2027-01-06T13:00:00Z", "phase1_delivered", "true", "pending");
    await decide(run, "2027-01-07T01:30:00Z");
    expect(await active(run, "2027-01-07")).toBeNull();
    await worker((db) => db.query("update facts set status = 'confirmed' where scope = $1 and status = 'pending'", [run.scope]));
    await decide(run, "2027-01-08T01:30:00Z");
    expect(await active(run, "2027-01-08")).toMatchObject({ decisionDate: "2027-01-07", validUntil: "2027-01-19", chaseCap: "3.770000" });
    expect(await run.rows("buy_rounds")).toHaveLength(1);
  }, 60_000);

  it("决策之后早上又有新披露破坏条件：当场失效，仍只有一条决策", async () => {
    const run = await play("rules-scout", "with-v13");
    await disclose(run, 61, "2027-01-06T12:50:00Z", "large_low_offering", "true");
    expect(await decide(run, "2027-01-06T13:00:00Z")).toMatchObject({ status: "ok", reason: "decision-exists:2027-01-05", details: { withdrawn: true } });
    expect(await active(run, "2027-01-06")).toBeNull();
    expect(await run.rows("decisions")).toHaveLength(1);
  }, 60_000);

  it("条件齐备但已停买：结论是暂停，不给档和比例，不截止跟投", async () => {
    const run = await newRun("paused");
    await run.scenario("follow-lock", { step: "close" });
    await worker((db) => db.query("delete from decisions where scope = $1", [run.scope]));
    await worker((db) => db.query("delete from buy_rounds where scope = $1", [run.scope]));
    await worker((db) => db.query("update follow_locks set state = 'open', closed_at = null, decision_id = null where scope = $1", [run.scope]));
    await worker((db) => db.query("update system_state set pause_level = 'buy' where scope = $1", [run.scope]));
    await decide(run, "2027-02-02T01:30:00Z");
    expect((await run.rows("decisions"))[0]).toMatchObject({ conclusion: "paused", tier: null, ratio: null });
    expect((await run.rows("follow_locks"))[0]).toMatchObject({ state: "open" });
  }, 60_000);

  it("当天行情还没取到：22:00 前等，不写决策；过了就按无法判断写", async () => {
    const run = await play("rules-confirm");
    await worker((db) => db.query("delete from price_readings where scope = $1 and trading_day >= '2027-01-06'", [run.scope]));
    expect(await decide(run, "2027-01-07T01:30:00Z")).toMatchObject({ status: "deferred", reason: "waiting-for-reading" });
    expect(await run.rows("decisions")).toHaveLength(1);
    expect(await decide(run, "2027-01-07T03:00:00Z")).toMatchObject({ status: "ok", details: { conclusion: "no-buy" } });
    expect((await run.rows("buy_rounds")).map((r) => r.status)).toEqual(["open"]);
  }, 60_000);

  it("成交与订单对不上：照样写不买的决策，任务记失败", async () => {
    const run = await play("rules-scout", "with-v13");
    await worker((db) => db.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'fixture', 'x-1', gen_random_uuid(), 'x', 1, 3, '2027-01-06T15:30:00Z')", [run.scope]));
    expect(await decide(run, "2027-01-07T01:30:00Z")).toMatchObject({ status: "failed", reason: "position-mismatch", details: { conclusion: "no-buy" } });
    expect(await active(run, "2027-01-07")).toBeNull();
  }, 60_000);
});

describe("卖出建议", () => {
  const sells = async (run: RulesRun) => (await run.mine("sell_proposals")).map((p) => [p.status, Number(p.shares), p.reason_key]);

  it("没回复时不重复提；拒绝后同一理由不再提，有新理由才再提", async () => {
    const run = await play("rules-sell-scout", "loss-50");
    await decide(run, "2027-03-03T01:30:00Z");
    expect(await sells(run)).toEqual([["open", 32, "scout-1/loss-50"]]);
    expect((await run.mine("notifications")).filter((n) => n.template === "sell-proposal")).toHaveLength(1);
    await worker((db) => db.query("update sell_proposals set status = 'rejected' where scope = $1", [run.scope]));
    await decide(run, "2027-03-04T01:30:00Z");
    expect(await sells(run)).toHaveLength(1);
    const a = await disclose(run, 61, "2027-03-04T13:00:00Z", "offering_announced_on", "2027-03-04");
    await decide(run, "2027-03-05T01:30:00Z");
    expect((await sells(run)).find((s) => s[0] === "open")).toEqual(["open", 32, `scout-1/R4:${a}`]);
  }, 60_000);

  it("没回复期间持仓变了：旧建议作废，按现在的股数重提", async () => {
    const run = await play("rules-sell-scout", "loss-50");
    await worker((db) => db.query("update fills set quantity = 20 where scope = $1", [run.scope]));
    await decide(run, "2027-03-03T01:30:00Z");
    expect((await sells(run)).sort()).toEqual([["open", 20, "scout-1/loss-50"], ["void", 32, "scout-1/loss-50"]]);
  }, 60_000);
});

describe("判断凭据与恢复", () => {
  it("取过数的披露写判断凭据；没取数的不写；事实改过之后下一轮重新判断", async () => {
    const run = await play("rules-scout", "with-v13");
    const [a, b] = [await disclose(run, 61, "2027-01-06T13:00:00Z", "phase1_delivered", "true"), await disclose(run, 62, "2027-01-06T13:00:00Z", "other_offering", "false")];
    const now = new Date("2027-01-07T01:20:00Z");
    await worker((db) => recordCompletion(db, { scope: run.scope, stage: "extract", accession: a, sourceHash: "a".repeat(64), done: true, at: now, producedBy: "facts.extract" }));
    const states = (at: string) => worker(async (db) => (await checkCompletion(db, run.scope, [a, b], new Date(at))).map((c) => c.judge));
    await decide(run, "2027-01-07T01:30:00Z");
    expect(await states("2027-01-07T02:00:00Z")).toEqual(["done", "missing"]);
    await worker((db) => db.query("update facts set quote = 'changed' where scope = $1 and accession = $2", [run.scope, a]));
    expect(await states("2027-01-07T02:00:00Z")).toEqual(["stale-facts", "missing"]);
    await decide(run, "2027-01-07T13:00:00Z");
    expect(await states("2027-01-07T14:00:00Z")).toEqual(["done", "missing"]);
  }, 60_000);

  it("发起人确认之后暂停原因又变了：不恢复，指令记失败和原因", async () => {
    const run = await newRun("stale-resume");
    await run.scenario("rules-red-flag-ack");
    await worker((db) => db.query(`update system_state set pause_level = 'buy', pause_reasons = '[{"level":"buy","reason":"x","at":"2027-01-06T01:30:00.000Z"}]'::jsonb where scope = $1`, [run.scope]));
    await worker((db) => db.query(`insert into commands (scope, produced_by, kind, payload, submitted_at, verify_status, verified_at) values ($1, 'fixture', 'resume', $2::jsonb, '2027-01-07T15:00:00Z', 'verified', '2027-01-07T15:01:00Z')`, [run.scope, JSON.stringify({ pauseSnapshot: "b".repeat(64) })]));
    await decide(run, "2027-01-08T01:30:00Z");
    expect((await run.rows("commands"))[0]).toMatchObject({ exec_status: "failed", reason: "pause-changed" });
    expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
    expect((await run.rows("decisions")).map((d) => dayOf(d.decision_date)).sort()).toEqual(["2027-01-06", "2027-01-07"]);
  }, 60_000);
});
