import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activeDecision } from "@/lib/contracts/decision";
import { recordCompletion, checkCompletion } from "@/lib/contracts/completion";
import type { Queryable } from "@/lib/db/types";
import { insertSeed } from "@/lib/debug/seed";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { runDecide, voidPending } from "./decide";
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

describe("第 6 轮审查回归（F2：复核开放轮次走完所有分支）", () => {
  const setRent = (run: RulesRun, status: string, value: string | null) =>
    worker((db) => db.query("update facts set status = $2, value = $3 where scope = $1 and fact_key = 'tydal_rent_collected'", [run.scope, status, value]));
  const rounds = async (run: RulesRun) => (await run.rows("buy_rounds")).map((r) => [r.status, dayOf(r.opened_on), dayOf(r.expires_on)]);

  it("先因待核实撤回买入决策，之后确认不满足：作废开放轮次并记条件键；恢复后按新的一轮重新起算有效期", async () => {
    // 审查的复现：确认仓 01-05 齐备开轮；次日 08:00 待核实撤回决策，12:00 确认为不满足。
    const run = await play("rules-confirm");
    expect(await rounds(run)).toEqual([["open", "2027-01-05", "2027-01-19"]]);
    await setRent(run, "pending", null);
    expect((await decide(run, "2027-01-06T13:00:00Z")).details).toMatchObject({ withdrawn: true });
    expect((await rounds(run)).map((r) => r[0])).toEqual(["open"]);
    await setRent(run, "confirmed", "false");
    const r = await decide(run, "2027-01-06T17:00:00Z");
    expect(r.details).toMatchObject({ withdrawn: false, roundsVoided: [{ tier: "confirm", reason: expect.stringContaining("rent-collected") }] });
    expect(await rounds(run)).toEqual([["void", "2027-01-05", "2027-01-19"]]);
    // 条件恢复：当晚按新的一轮起算，不沿用 01-05 起的旧有效期。
    await setRent(run, "confirmed", "true");
    expect((await decide(run, "2027-01-07T01:30:00Z")).details).toMatchObject({ decisionDate: "2027-01-06", conclusion: "buy", tier: "confirm" });
    expect(await rounds(run)).toEqual([["void", "2027-01-05", "2027-01-19"], ["open", "2027-01-06", "2027-01-20"]]);
    expect(await active(run, "2027-01-07")).toMatchObject({ decisionDate: "2027-01-06", validUntil: "2027-01-20" });
  }, 60_000);

  it("盘前补跑、等行情两支：条件明确不满足也作废开放轮次", async () => {
    const missed = await play("rules-confirm");
    await setRent(missed, "confirmed", "false");
    // 01-06 的 20:30 没跑；01-07 美东 08:00 补跑。
    expect((await decide(missed, "2027-01-07T13:00:00Z")).details).toMatchObject({ roundsVoided: [{ tier: "confirm" }] });
    expect((await rounds(missed)).map((r) => r[0])).toEqual(["void"]);

    const waiting = await play("rules-confirm");
    await worker((db) => db.query("delete from price_readings where scope = $1 and trading_day >= '2027-01-06'", [waiting.scope]));
    await setRent(waiting, "confirmed", "false");
    expect(await decide(waiting, "2027-01-07T01:30:00Z")).toMatchObject({ status: "deferred", details: { roundsVoided: [{ tier: "confirm" }] } });
    expect((await rounds(waiting)).map((r) => r[0])).toEqual(["void"]);
  }, 120_000);
});

describe("盘前补跑漏掉的决策（第 1 轮审查 F1）", () => {
  it("今早才公布的事实不补成昨天的买入：不写决策，留到当晚 20:30", async () => {
    // 审查的复现：场景"确认仓齐备"只灌起点，不跑 20:30；其中一份披露改成今早 07:55 公布。
    const f = JSON.parse(readFileSync(join(process.cwd(), "e2e/fixtures/scenarios/rules-confirm.json"), "utf8")) as { seed: Record<string, Record<string, unknown>[]> };
    (f.seed.disclosures as Record<string, unknown>[])[2] = { ...(f.seed.disclosures as Record<string, unknown>[])[2], filed_at: "2027-01-06T12:55:00Z" };
    const run = await newRun("backfill");
    await worker((db) => insertSeed(db, run.scope, f.seed));
    const r = await decide(run, "2027-01-06T13:00:00Z");
    expect(r).toMatchObject({ status: "ok", reason: "decision-missed:2027-01-05" });
    expect(r.details?.conclusion).toBeUndefined();
    expect(await run.rows("decisions")).toEqual([]);
    expect(await run.rows("buy_rounds")).toEqual([]);
    expect(await decide(run, "2027-01-07T01:30:00Z")).toMatchObject({ status: "ok", details: { decisionDate: "2027-01-06", conclusion: "buy", tier: "confirm" } });
  }, 60_000);

  it("旧的买入决策没按漏写那天核对过：盘前撤掉，不进今天的下单；轮次不动，当晚条件仍齐备就接着买", async () => {
    const run = await play("rules-scout", "with-v13");
    expect((await active(run, "2027-01-06"))?.decisionDate).toBe("2027-01-05");
    // 01-06 的 20:30 没跑；01-07 美东 08:00 补跑。
    await disclose(run, 61, "2027-01-07T12:55:00Z", "phase1_delivered", "true");
    expect(await decide(run, "2027-01-07T13:00:00Z")).toMatchObject({ status: "ok", reason: "decision-missed:2027-01-06", details: { withdrawn: true } });
    expect((await run.rows("decisions")).map((d) => dayOf(d.decision_date))).toEqual(["2027-01-05"]);
    expect(await active(run, "2027-01-07")).toBeNull();
    await decide(run, "2027-01-08T01:30:00Z");
    expect(await active(run, "2027-01-08")).toMatchObject({ decisionDate: "2027-01-07", tier: "scout-1", validUntil: "2027-01-19" });
    expect((await run.rows("buy_rounds")).map((r) => r.status)).toEqual(["open"]);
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

  // 第 1 轮审查 F5：过期和作废都先锁住、复核仍待回复，再经 W-11 voidProposal；已回复的不改写。
  it("到期没回复的经 W-11 作废（暂记 void）后按理由重提；到期时已同意、已拒绝的原样不动", async () => {
    const run = await play("rules-sell-scout", "loss-50");
    await decide(run, "2027-03-03T01:30:00Z");
    await worker((db) => db.query("update sell_proposals set valid_until = '2027-03-03T12:00:00Z' where scope = $1", [run.scope]));
    await decide(run, "2027-03-04T01:30:00Z");
    expect((await sells(run)).sort()).toEqual([["open", 32, "scout-1/loss-50"], ["void", 32, "scout-1/loss-50"]]);
    for (const answered of ["confirmed", "rejected"]) {
      const other = await play("rules-sell-scout", "loss-50");
      await decide(other, "2027-03-03T01:30:00Z");
      await worker((db) => db.query("update sell_proposals set status = $2, valid_until = '2027-03-03T12:00:00Z' where scope = $1", [other.scope, answered]));
      await decide(other, "2027-03-04T01:30:00Z");
      expect((await sells(other)).filter((s) => s[0] !== "open"), answered).toEqual([[answered, 32, "scout-1/loss-50"]]);
    }
  }, 120_000);

  it("作废前复核：已同意、已拒绝、已用过的不作废；没回复、稍后的才作废", async () => {
    const run = await play("rules-sell-scout", "loss-50");
    await decide(run, "2027-03-03T01:30:00Z");
    const id = String((await run.mine("sell_proposals"))[0]?.id);
    const statusOf = async () => (await run.mine("sell_proposals")).find((p) => p.id === id)?.status;
    for (const answered of ["confirmed", "rejected", "used", "expired"]) {
      await worker((db) => db.query("update sell_proposals set status = $2 where scope = $1 and id = $3", [run.scope, answered, id]));
      expect(await worker((db) => voidPending(db, run.scope, id)), answered).toBe(false);
      expect(await statusOf()).toBe(answered);
    }
    await worker((db) => db.query("update sell_proposals set status = 'later' where scope = $1 and id = $2", [run.scope, id]));
    expect(await worker((db) => voidPending(db, run.scope, id))).toBe(true);
    expect(await statusOf()).toBe("void");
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
