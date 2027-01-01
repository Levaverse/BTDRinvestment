import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activeDecision } from "@/lib/contracts/decision";
import type { Queryable } from "@/lib/db/types";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { runDecide } from "./decide";
import { find, play, type Result, type RulesRun, workerMock } from "./scenario-run";

// 第 1、2 轮审查各条在 PGlite（Mock 适配器）上经 rules.decide 走一遍：场景灌好起点，按时间追加披露，每次都由任务自己判断、写库。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => workerMock(() => tdb));
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb?.close());

const worker = <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { viewer: "system" });
const V13 = { completedOn: "2027-01-04", accession: "0001899123-27-000021", fieldNote: "合成" };
const rules = loadRules({ v13: V13 });
function decide(run: RulesRun, now: string) {
  const at = new Date(now);
  return runDecide({ scope: run.scope, cycleId: now, now: at, clock: { now: () => at }, rules, db: worker, scenario: null } as unknown as JobContext);
}
const acc = (n: number) => `0001899123-27-${String(n).padStart(6, "0")}`;
type F = { key: string; value: string; period?: string; asOf?: string | null };
/** 一份披露带几条已确认的事实。 */
async function disclose(run: RulesRun, n: number, filedAt: string, facts: F[]): Promise<string> {
  const accession = acc(n);
  await worker(async (db) => {
    await db.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'fixture', $2, '6-K', $3, true, $4)", [run.scope, accession, filedAt, "a".repeat(64)]);
    for (const f of facts) {
      await db.query("insert into facts (scope, produced_by, fact_key, value, period, as_of, accession, method, status) values ($1, 'fixture', $2, $3, $4, $5::date, $6, 'code', 'confirmed')", [run.scope, f.key, f.value, f.period ?? "2027-Q1", f.asOf ?? null, accession]);
    }
  });
  return accession;
}
const flags = async (run: RulesRun, code: string) => (await run.mine("red_flags")).filter((f) => f.code === code).map((f) => String(f.basis)).sort();
const pauses = async (run: RulesRun, code: string) => (await run.mine("notifications")).filter((n) => n.template === "auto-pause" && String(n.event_key).startsWith(`rules.red-flag:${code.toLowerCase()}:`)).length;
const state = async (run: RulesRun, day: string, tier: string, key: string) => {
  const d = (await run.rows("decisions")).find((x) => String(x.decision_date).slice(0, 10) === day) as { results: Result[] } | undefined;
  return d ? find(d, tier, key) : undefined;
};

describe("第 1 轮审查回归（PGlite）", () => {
  it("F2：先锋仓第一笔前公布了 60 个交易日内的增发公告，之后说\"没有\"也不买", async () => {
    const run = await play("rules-scout", "with-v13");
    const a = await disclose(run, 61, "2027-01-06T13:00:00Z", [{ key: "offering_announced_on", value: "2027-01-06" }]);
    await disclose(run, 62, "2027-01-06T14:00:00Z", [{ key: "large_low_offering", value: "false" }]);
    await decide(run, "2027-01-07T01:30:00Z");
    expect(await state(run, "2027-01-06", "scout-1", "no-large-low-offering")).toMatchObject({ state: "unmet", basis: expect.stringContaining(a) });
  }, 60_000);

  it("F3：两次扩额各停一次，各有自己的依据", async () => {
    const run = await play("rules-confirm");
    const a = await disclose(run, 61, "2027-01-06T13:00:00Z", [{ key: "atm_new_or_expanded", value: "true", asOf: "2027-01-06" }]);
    await decide(run, "2027-01-06T13:05:00Z");
    const b = await disclose(run, 62, "2027-01-08T13:00:00Z", [{ key: "atm_new_or_expanded", value: "true", asOf: "2027-01-08" }]);
    await decide(run, "2027-01-08T13:05:00Z");
    expect(await flags(run, "R4")).toEqual([a, b]);
    expect(await pauses(run, "R4")).toBe(2);
  }, 60_000);

  it("F4：起租满两季之前的旧季度不拿来比，只通知缺这一季的现金流", async () => {
    const run = await play("rules-confirm");
    await disclose(run, 61, "2027-01-06T13:00:00Z", [
      { key: "operating_cash_ex_prepayments_usd", value: "10", period: "2026-Q4" }, { key: "interest_expense_usd", value: "20", period: "2026-Q4" }, { key: "other_offering", value: "true", period: "2026-Q4" },
    ]);
    await disclose(run, 62, "2027-01-07T13:00:00Z", [{ key: "rent_full_quarters", value: "2", period: "2027-Q1" }]);
    await decide(run, "2027-01-07T13:05:00Z");
    expect(await flags(run, "R3")).toEqual([]);
    expect((await run.mine("notifications")).map((n) => n.event_key)).toContain("rules.unknown:r3-cash:2027-q1");
  }, 60_000);
});

describe("第 2 轮审查回归（PGlite）", () => {
  it("F1：盘前核对发现成交与订单对不上，同一事务里撤掉昨晚的买入决策，任务记失败和原因", async () => {
    const run = await play("rules-confirm");
    expect((await worker((db) => activeDecision(db, run.scope, "2027-01-06", loadRules().revision)))?.tier).toBe("confirm");
    await worker((db) => db.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'fixture', 'x-1', gen_random_uuid(), 'x', 1, 3, '2027-01-06T12:30:00Z')", [run.scope]));
    expect(await decide(run, "2027-01-06T13:00:00Z")).toMatchObject({ status: "failed", reason: "position-mismatch", details: { mismatchWithdrawn: 1 } });
    expect(await worker((db) => activeDecision(db, run.scope, "2027-01-06", loadRules().revision))).toBeNull();
    expect((await run.rows("decisions")).map((d) => String(d.valid_until).slice(0, 10))).toEqual(["2027-01-05"]);
  }, 60_000);

  it("F2：利息更正让 R3 消失后再次成立，按新的一段重新停买；同值重述不再停", async () => {
    const run = await play("rules-confirm");
    const q = "2026-Q4";
    await disclose(run, 61, "2027-01-06T13:00:00Z", [
      { key: "rent_full_quarters", value: "2", period: q }, { key: "operating_cash_ex_prepayments_usd", value: "10", period: q }, { key: "interest_expense_usd", value: "5", period: q }, { key: "other_offering", value: "true", period: q },
    ]);
    const first = await disclose(run, 62, "2027-01-07T13:00:00Z", [{ key: "interest_expense_usd", value: "20", period: q }]);
    await decide(run, "2027-01-07T13:05:00Z");
    await disclose(run, 63, "2027-01-08T13:00:00Z", [{ key: "interest_expense_usd", value: "5", period: q }]);
    await decide(run, "2027-01-08T13:05:00Z");
    const second = await disclose(run, 64, "2027-01-11T13:00:00Z", [{ key: "interest_expense_usd", value: "25", period: q }]);
    await decide(run, "2027-01-11T13:05:00Z");
    await disclose(run, 65, "2027-01-12T13:00:00Z", [{ key: "interest_expense_usd", value: "25", period: q }]);
    await decide(run, "2027-01-12T13:05:00Z");
    expect(await flags(run, "R3")).toEqual([first, second]);
    expect(await pauses(run, "R3")).toBe(2);
  }, 60_000);

  it("F3：新季度缺递延收入变动，不退回上一季触发，只通知", async () => {
    const run = await play("rules-confirm");
    await disclose(run, 61, "2027-01-06T13:00:00Z", [
      { key: "rent_full_quarters", value: "2", period: "2026-Q3" }, { key: "operating_cash_ex_prepayments_usd", value: "10", period: "2026-Q3" },
      { key: "interest_expense_usd", value: "20", period: "2026-Q3" }, { key: "other_offering", value: "true", period: "2026-Q3" },
      { key: "rent_full_quarters", value: "3", period: "2026-Q4" }, { key: "operating_cash_flow_usd", value: "15", period: "2026-Q4" },
    ]);
    await decide(run, "2027-01-06T13:05:00Z");
    expect(await flags(run, "R3")).toEqual([]);
    expect((await run.mine("notifications")).map((n) => n.event_key)).toContain("rules.unknown:r3-cash:2026-q4");
  }, 60_000);

  it("F4：同一次扩额重述两次、中间夹一条\"否\"：只有一条依据，只停一次", async () => {
    const run = await play("rules-confirm");
    const first = await disclose(run, 61, "2027-01-06T13:00:00Z", [{ key: "atm_new_or_expanded", value: "true", asOf: "2027-01-06" }]);
    await decide(run, "2027-01-06T13:05:00Z");
    await disclose(run, 62, "2027-01-07T13:00:00Z", [{ key: "atm_new_or_expanded", value: "false" }]);
    await decide(run, "2027-01-07T13:05:00Z");
    await disclose(run, 63, "2027-01-08T13:00:00Z", [{ key: "atm_new_or_expanded", value: "true", asOf: "2027-01-06" }]);
    await decide(run, "2027-01-08T13:05:00Z");
    expect(await flags(run, "R4")).toEqual([first]);
    expect(await pauses(run, "R4")).toBe(1);
  }, 60_000);

  it("F5：第一笔成交后确认过条款撤回，之后一条\"未再更改\"盖不过，第二笔不买", async () => {
    const run = await play("rules-scout-second", "normal");
    const withdrawn = await disclose(run, 61, "2027-01-20T13:00:00Z", [{ key: "financing_terms_changed", value: "true" }]);
    await disclose(run, 62, "2027-02-03T13:00:00Z", [{ key: "financing_terms_changed", value: "false" }]);
    const r = await decide(run, "2027-02-04T01:30:00Z");
    expect(r.details).toMatchObject({ decisionDate: "2027-02-03" });
    expect(r.details?.conclusion).not.toBe("buy");
    expect(await state(run, "2027-02-03", "scout-2", "terms-unchanged")).toMatchObject({ state: "unmet", basis: expect.stringContaining(withdrawn) });
  }, 60_000);
});
