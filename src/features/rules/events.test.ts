import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tradingDaysBetween } from "@/lib/calendar";
import { checkCompletion, recordCompletion } from "@/lib/contracts/completion";
import { activeDecision } from "@/lib/contracts/decision";
import type { Queryable } from "@/lib/db/types";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { insertSeed } from "@/lib/debug/seed";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { runDecide } from "./decide";
import { runReplay } from "./replay";
import { lookbackStart } from "./red-flags";
import { dayOf, find, newRun, play, type Result, type RulesRun, workerMock } from "./scenario-run";

// 第 1 到 5 轮审查各条在 PGlite（Mock 适配器）上经 rules.decide 走一遍：场景灌好起点，按时间追加披露，每次都由任务自己判断、写库。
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
type F = { key: string; value: string | null; period?: string; asOf?: string | null; status?: "confirmed" | "pending" };
/** 一份披露带几条事实（默认已确认）。 */
async function disclose(run: RulesRun, n: number, filedAt: string, facts: F[]): Promise<string> {
  const accession = acc(n);
  await worker(async (db) => {
    await db.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'fixture', $2, '6-K', $3, true, $4)", [run.scope, accession, filedAt, "a".repeat(64)]);
    for (const f of facts) {
      await db.query("insert into facts (scope, produced_by, fact_key, value, period, as_of, accession, method, status) values ($1, 'fixture', $2, $3, $4, $5::date, $6, 'code', $7)", [run.scope, f.key, f.value, f.period ?? "2027-Q1", f.asOf ?? null, accession, f.status ?? "confirmed"]);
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
      { key: "operating_cash_flow_usd", value: "10", period: "2026-Q3" }, { key: "deferred_revenue_change_usd", value: "0", period: "2026-Q3" }, { key: "interest_expense_usd", value: "20", period: "2026-Q3" }, { key: "other_offering", value: "true", period: "2026-Q3" },
    ]);
    await disclose(run, 62, "2027-01-07T13:00:00Z", [{ key: "rent_full_quarters", value: "2", period: "2027-Q1" }]);
    await decide(run, "2027-01-07T13:05:00Z");
    expect(await flags(run, "R3")).toEqual([]);
    expect((await run.mine("notifications")).map((n) => n.event_key)).toContain("rules.unknown:r3-cash:2026-q4");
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
      { key: "rent_full_quarters", value: "2", period: q }, { key: "operating_cash_flow_usd", value: "10", period: q }, { key: "deferred_revenue_change_usd", value: "0", period: q }, { key: "interest_expense_usd", value: "5", period: q }, { key: "other_offering", value: "true", period: q },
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
      { key: "rent_full_quarters", value: "2", period: "2026-Q3" }, { key: "operating_cash_flow_usd", value: "10", period: "2026-Q3" }, { key: "deferred_revenue_change_usd", value: "0", period: "2026-Q3" },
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

describe("第 3 轮审查回归（PGlite）", () => {
  /** W-04 的事件键格式（src/lib/notify/outbox.ts）。 */
  const W04 = /^[a-z0-9][a-z0-9:._-]*$/;
  const SOURCE = "a".repeat(64);
  /** 原文读全（W-06 要有读全的文件），再记 facts 的取数凭据。 */
  const extracted = (run: RulesRun, accession: string, at: string) =>
    worker(async (db) => {
      await db.query("insert into disclosure_documents (scope, produced_by, accession, name, complete) values ($1, 'fixture', $2, 'x', true)", [run.scope, accession]);
      return recordCompletion(db, { scope: run.scope, accession, sourceHash: SOURCE, stage: "extract", done: true, at: new Date(at), producedBy: "facts.extract" });
    });
  const judged = async (run: RulesRun, accessions: string[], asOf: string) =>
    (await worker((db) => checkCompletion(db, run.scope, accessions, new Date(asOf)))).map((c) => [c.accession, c.judge]);

  it("F1：晚于任务时钟公布的披露不参与判断，也不得判断凭据；到了公布之后的那一轮才判断、才得凭据", async () => {
    const run = await play("rules-confirm");
    const early = await disclose(run, 61, "2027-01-06T12:00:00Z", [{ key: "phase1_delay_days", value: "10" }]);
    const late = await disclose(run, 62, "2027-01-06T14:45:00Z", [{ key: "atm_new_or_expanded", value: "true", asOf: "2027-01-06" }]);
    await extracted(run, early, "2027-01-06T12:30:00Z");
    await extracted(run, late, "2027-01-06T13:00:00Z");
    expect(await decide(run, "2027-01-06T13:05:00Z")).toMatchObject({ status: "ok" });
    expect(await flags(run, "R4")).toEqual([]);
    expect(await judged(run, [early, late], "2027-01-06T13:05:00Z")).toEqual([[early, "done"], [late, "missing"]]);
    // 公布之后的下一轮：进了判断，停买，得凭据。
    expect(await decide(run, "2027-01-06T21:35:00Z")).toMatchObject({ status: "ok" });
    expect(await flags(run, "R4")).toEqual([late]);
    expect(await judged(run, [late], "2027-01-06T21:35:00Z")).toEqual([[late, "done"]]);
  }, 60_000);

  it("F2：Q2 2027 写法的 R3 缺数通知键合 W-04，同一事务里的 R2 停买不回滚；通知正文保留原期间", async () => {
    const run = await play("rules-confirm");
    const a = await disclose(run, 61, "2027-01-06T13:00:00Z", [{ key: "rent_full_quarters", value: "2", period: "Q2 2027" }, { key: "interest_expense_usd", value: "20", period: "Q2 2027" }, { key: "financing_effective_rate_pct", value: "10", period: "Q2 2027" }]);
    expect(await decide(run, "2027-01-06T13:05:00Z")).toMatchObject({ status: "ok" });
    expect(await flags(run, "R2")).toEqual([a]);
    expect(await pauses(run, "R2")).toBe(1);
    const mine = await run.mine("notifications");
    const notice = mine.find((n) => n.event_key === "rules.unknown:r3-cash:2027-q2");
    expect(JSON.stringify(notice?.params)).toContain("Q2 2027");
    for (const n of mine) expect(String(n.event_key)).toMatch(W04);
  }, 60_000);

  it("三种季度写法互相等价：2026-Q4、2026Q4、Q4 2026 混着报照样停买；换写法重述同一季不再停", async () => {
    const run = await play("rules-confirm");
    const a = await disclose(run, 61, "2027-01-06T13:00:00Z", [
      { key: "rent_full_quarters", value: "2", period: "2026-Q4" }, { key: "operating_cash_flow_usd", value: "10", period: "2026Q4" }, { key: "deferred_revenue_change_usd", value: "0", period: "2026Q4" },
      { key: "interest_expense_usd", value: "20", period: "Q4 2026" }, { key: "other_offering", value: "true", period: "Q4 2026" },
    ]);
    await decide(run, "2027-01-06T13:05:00Z");
    await disclose(run, 62, "2027-01-07T13:00:00Z", [{ key: "interest_expense_usd", value: "20", period: "2026-Q4" }, { key: "rent_full_quarters", value: "2", period: "2026Q4" }]);
    await decide(run, "2027-01-07T13:05:00Z");
    expect(await flags(run, "R3")).toEqual([a]);
    expect(await pauses(run, "R3")).toBe(1);
  }, 60_000);

  it("F4：同季起租时长从 2 更正为 1，以最新的为准，不停买", async () => {
    const run = await play("rules-confirm");
    await disclose(run, 61, "2027-01-06T13:00:00Z", [
      { key: "rent_full_quarters", value: "2", period: "2026-Q4" }, { key: "operating_cash_flow_usd", value: "10", period: "2026-Q4" }, { key: "deferred_revenue_change_usd", value: "0", period: "2026-Q4" },
      { key: "interest_expense_usd", value: "20", period: "2026-Q4" }, { key: "other_offering", value: "true", period: "2026-Q4" },
    ]);
    await disclose(run, 62, "2027-01-06T14:00:00Z", [{ key: "rent_full_quarters", value: "1", period: "Q4 2026" }]);
    await decide(run, "2027-01-06T17:05:00Z");
    expect(await flags(run, "R3")).toEqual([]);
    expect(await pauses(run, "R3")).toBe(0);
  }, 60_000);

  it("F5：新季度已披露、现金流待核实，按这一季缺数通知，不回退到旧季度停买", async () => {
    const run = await play("rules-confirm");
    await disclose(run, 61, "2027-01-05T13:00:00Z", [
      { key: "rent_full_quarters", value: "2", period: "2026-Q3" }, { key: "operating_cash_flow_usd", value: "10", period: "2026-Q3" }, { key: "deferred_revenue_change_usd", value: "0", period: "2026-Q3" },
      { key: "interest_expense_usd", value: "20", period: "2026-Q3" }, { key: "other_offering", value: "true", period: "2026-Q3" },
    ]);
    await disclose(run, 62, "2027-01-06T13:00:00Z", [{ key: "operating_cash_flow_usd", value: null, period: "Q4 2026", status: "pending" }]);
    await decide(run, "2027-01-06T13:05:00Z");
    expect(await flags(run, "R3")).toEqual([]);
    expect((await run.mine("notifications")).map((n) => n.event_key)).toContain("rules.unknown:r3-cash:2026-q4");
  }, 60_000);
});

describe("第 4 轮审查回归（PGlite）", () => {
  it("F1：2026 年 2 月公布的融资利率越线，追溯 R2 依据不碰交易日窗口，任务不抛错，停买提交", async () => {
    const run = await play("rules-confirm");
    const a = await disclose(run, 61, "2026-02-20T13:00:00Z", [{ key: "financing_effective_rate_pct", value: "10", period: "2026-Q1" }]);
    expect(await decide(run, "2027-01-06T21:35:00Z")).toMatchObject({ status: "ok" });
    expect(await flags(run, "R2")).toEqual([a]);
    expect(await pauses(run, "R2")).toBe(1);
    expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
  }, 60_000);

  it("F1：历史日历边界——回看窗口越过日历起点时从可用起点起算；判断日不在日历里按缺数", () => {
    expect(lookbackStart("2026-02-20", 60)).toBe("2026-01-01");
    expect(tradingDaysBetween(lookbackStart("2027-01-06", 60) as string, "2027-01-06")).toBe(60);
    expect(lookbackStart("2025-12-31", 60)).toBeNull();
    expect(lookbackStart("2031-01-02", 60)).toBeNull();
  });

  it("F1：R4 增发公告 2026 年 2 月就已公布，倒查历史经过日历起点附近不抛错，依据仍是那份披露", async () => {
    const run = await play("rules-confirm");
    const a = await disclose(run, 61, "2026-02-20T13:00:00Z", [{ key: "offering_announced_on", value: "2027-01-05" }]);
    await disclose(run, 62, "2026-03-02T13:00:00Z", [{ key: "financing_effective_rate_pct", value: "1", period: "2026-Q1" }]);
    expect(await decide(run, "2027-01-06T21:35:00Z")).toMatchObject({ status: "ok" });
    expect(await flags(run, "R4")).toEqual([a]);
    expect(await pauses(run, "R4")).toBe(1);
  }, 60_000);

  it("F2：公告日期晚于判断日的增发不触发 R4；到了公告日期那天才停买", async () => {
    const run = await play("rules-confirm");
    const a = await disclose(run, 61, "2027-01-06T13:00:00Z", [{ key: "offering_announced_on", value: "2027-01-12" }]);
    expect(await decide(run, "2027-01-06T21:35:00Z")).toMatchObject({ status: "ok" });
    expect(await flags(run, "R4")).toEqual([]);
    expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "none" });
    expect(await decide(run, "2027-01-12T21:35:00Z")).toMatchObject({ status: "ok" });
    expect(await flags(run, "R4")).toEqual([a]);
    expect(await pauses(run, "R4")).toBe(1);
  }, 60_000);

  it("F3：升级仓买入时流动比率达标；确认的低值之后同季最新一条待核实，不提卖出；最新值确认低于阈值才提", async () => {
    /** 把确认仓的那笔买入改成升级仓，买入时满足 current-ratio。 */
    const upgrade = async (variant: string) => {
      const run = await play("rules-sell-others", variant);
      await worker(async (db) => {
        await db.query("update order_intents set intent_key = 'upgrade' where scope = $1", [run.scope]);
        await db.query("update decisions set tier = 'upgrade', results = $2::jsonb where scope = $1 and conclusion = 'buy'", [run.scope, JSON.stringify([{ tier: "upgrade", key: "current-ratio", state: "met", basis: acc(23) }])]);
        await db.query("delete from sell_proposals where scope = $1", [run.scope]);
      });
      return run;
    };
    const upgradeSells = async (run: RulesRun) => (await run.mine("sell_proposals")).filter((p) => p.tier === "upgrade").map((p) => String(p.reason_key));

    const pending = await upgrade("never-above");
    await disclose(pending, 61, "2027-02-22T13:00:00Z", [{ key: "current_ratio", value: "0.8", period: "2026-Q4" }]);
    await disclose(pending, 62, "2027-02-24T13:00:00Z", [{ key: "current_ratio", value: "0.8", period: "2026-Q4", status: "pending" }]);
    expect(await decide(pending, "2027-02-27T01:30:00Z")).toMatchObject({ status: "ok" });
    expect(await upgradeSells(pending)).toEqual([]);

    const confirmed = await upgrade("never-above");
    const low = await disclose(confirmed, 61, "2027-02-22T13:00:00Z", [{ key: "current_ratio", value: "0.8", period: "2026-Q4" }]);
    await disclose(confirmed, 62, "2027-02-24T13:00:00Z", [{ key: "current_ratio", value: "0.7", period: "2026-Q4" }]);
    expect(await decide(confirmed, "2027-02-27T01:30:00Z")).toMatchObject({ status: "ok" });
    expect(await upgradeSells(confirmed)).toEqual([`upgrade/condition:current-ratio:${low}`]);
  }, 120_000);
});

describe("第 5 轮审查回归（PGlite）", () => {
  const seedOf = (name: string) => (JSON.parse(readFileSync(`e2e/fixtures/scenarios/${name}.json`, "utf8")) as { seed: Record<string, Record<string, unknown>[]> }).seed;
  const rounds = async (run: RulesRun) =>
    (await run.mine("buy_rounds")).map((r) => ({ tier: String(r.tier), openedOn: dayOf(r.opened_on), expiresOn: dayOf(r.expires_on), status: String(r.status) })).sort((a, b) => (a.openedOn < b.openedOn ? -1 : 1));

  it("F1：先锋仓事件早于交易日历，防追高基准不可用只拦先锋仓；同一事务里的红线停买照常提交", async () => {
    const run = await newRun("r5-f1");
    await worker((db) => insertSeed(db, run.scope, seedOf("rules-scout")));
    await disclose(run, 61, "2025-12-30T13:00:00Z", [
      { key: "phase1_delivered", value: "true", period: "2025-Q4" }, { key: "financing_effective_rate_pct", value: "8.50", period: "2025-Q4" }, { key: "large_low_offering", value: "false", period: "2025-Q4" },
    ]);
    const red = await disclose(run, 62, "2027-01-05T13:00:00Z", [{ key: "year10_unpaid_pct", value: "40", period: "2026-Q4" }]);
    expect(await decide(run, "2027-01-06T01:30:00Z")).toMatchObject({ status: "ok" });
    expect(await flags(run, "R2")).toEqual([red]);
    expect(await pauses(run, "R2")).toBe(1);
    expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
    expect(await state(run, "2027-01-05", "scout-1", "chase-cap")).toMatchObject({ state: "unmet", basis: expect.stringContaining("算不出") });
  }, 60_000);

  it("F2：2030-12-30 的周收盘日跨到日历外，不抛错；红线卖出建议照常生成，不提周线理由", async () => {
    const run = await play("rules-sell-others", "never-above");
    await worker((db) => db.query("delete from sell_proposals where scope = $1", [run.scope]));
    const red = await disclose(run, 61, "2030-12-30T13:00:00Z", [{ key: "year10_unpaid_pct", value: "40", period: "2030-Q3" }]);
    expect(await decide(run, "2030-12-31T03:05:00Z")).toMatchObject({ status: "ok" });
    // 到 2030 年 R1 的各期限也已过，一并提；周线理由证据缺失，不提。
    const sells = (await run.mine("sell_proposals")).filter((p) => p.tier === "confirm").map((p) => String(p.reason_key).split("|"));
    expect(sells).toHaveLength(1);
    expect(sells[0]).toContain(`confirm/R2:${red}`);
    expect(sells[0]?.some((k) => k.includes("below-10w-ma"))).toBe(false);
    expect(await pauses(run, "R2")).toBe(1);
  }, 60_000);

  it("决策日定不下来（今天不在交易日历里）：任务记失败和原因，不写决策，红线停买照常提交", async () => {
    const run = await play("rules-confirm");
    const before = (await run.rows("decisions")).length;
    const red = await disclose(run, 61, "2031-01-06T12:00:00Z", [{ key: "year10_unpaid_pct", value: "40", period: "2030-Q4" }]);
    expect(await decide(run, "2031-01-06T13:00:00Z")).toMatchObject({ status: "failed", reason: "calendar-unavailable", details: { decisionDate: null, redFlags: expect.arrayContaining([`R2:${red}`]) } });
    expect(await flags(run, "R2")).toEqual([red]);
    expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
    expect((await run.rows("decisions")).length).toBe(before);
  }, 60_000);

  it("F3：盘前复核发现确认仓条件明确不满足，同一事务里作废开放轮次并记原因；条件当晚恢复，按新的一轮重新起算有效期", async () => {
    const run = await play("rules-confirm");
    expect(await rounds(run)).toEqual([{ tier: "confirm", openedOn: "2027-01-05", expiresOn: "2027-01-19", status: "open" }]);
    await disclose(run, 61, "2027-01-06T12:00:00Z", [{ key: "tydal_rent_collected", value: "false", period: "2026-Q4" }]);
    expect(await decide(run, "2027-01-06T13:00:00Z")).toMatchObject({ status: "ok", details: { withdrawn: true, roundsVoided: [{ tier: "confirm", reason: "condition-unmet:rent-collected" }] } });
    expect((await rounds(run)).map((r) => r.status)).toEqual(["void"]);
    await disclose(run, 62, "2027-01-06T20:00:00Z", [{ key: "tydal_rent_collected", value: "true", period: "2026-Q4" }]);
    expect(await decide(run, "2027-01-07T01:30:00Z")).toMatchObject({ status: "ok" });
    expect(await rounds(run)).toEqual([
      { tier: "confirm", openedOn: "2027-01-05", expiresOn: "2027-01-19", status: "void" },
      { tier: "confirm", openedOn: "2027-01-06", expiresOn: "2027-01-20", status: "open" },
    ]);
  }, 60_000);

  it("回放区间跨到日历外：日历里的交易日照常重算，日历外的日子跳过并记个数，不抛错", async () => {
    const run = await play("rules-confirm");
    const at = new Date("2031-01-08T03:00:00Z");
    const r = await runReplay({ scope: run.scope, cycleId: "replay", now: at, clock: { now: () => at }, rules, db: worker, scenario: { data: { replay: { from: "2030-12-29", to: "2031-01-06" } } } } as unknown as JobContext);
    expect(r).toMatchObject({ status: "ok", details: { from: "2030-12-29", to: "2031-01-06", days: 2, outsideCalendarDays: 6 } });
  }, 60_000);

  it("第 6 轮 F3：回放里红线消失后不自动恢复模拟买入；输入里有恢复事件才恢复，同一依据不再停买", async () => {
    // rules-replay 原本 2027-01-11 触发确认仓。之前加一次 R2（利率 9.6%），两天后更正为 9.0%，红线消失。
    const replay = async (extra: Record<string, unknown> = {}) => {
      const run = await play("rules-replay");
      const a = await disclose(run, 61, "2027-01-04T13:00:00Z", [{ key: "financing_effective_rate_pct", value: "9.6" }]);
      await disclose(run, 62, "2027-01-06T13:00:00Z", [{ key: "financing_effective_rate_pct", value: "9.0" }]);
      const at = new Date("2027-02-27T03:00:00Z");
      const scenario = { data: { replay: { from: "2026-12-01", to: "2027-02-26", ...extra } } };
      const r = await runReplay({ scope: run.scope, cycleId: "replay", now: at, clock: { now: () => at }, rules, db: worker, scenario } as unknown as JobContext);
      return { r, a, dates: ((r.details?.triggers ?? []) as Array<{ date: string }>).map((t) => t.date) };
    };
    const held = await replay();
    expect(held.r.details).toMatchObject({ redFlags: [{ date: "2027-01-04", code: "R2", basis: held.a }], pausedAtEnd: true });
    expect(held.dates).toEqual([]);
    const resumed = await replay({ resumes: ["2027-01-08"] });
    expect(resumed.r.details).toMatchObject({ resumed: ["2027-01-08"] });
    expect(resumed.r.details).not.toHaveProperty("pausedAtEnd");
    expect(resumed.dates).toContain("2027-01-11");
    // 恢复事件写错不猜，按区间缺失。
    expect((await replay({ resumes: ["not-a-date"] })).r).toMatchObject({ status: "failed", reason: "replay-range-missing" });
  }, 120_000);

  it("F3：盘前复核只是待核实时只撤回决策，不作废轮次，当晚在原有效期里接着走", async () => {
    const run = await play("rules-confirm");
    await disclose(run, 61, "2027-01-06T12:00:00Z", [{ key: "tydal_rent_collected", value: "false", period: "2026-Q4", status: "pending" }]);
    const r = await decide(run, "2027-01-06T13:00:00Z");
    expect(r).toMatchObject({ status: "ok", details: { withdrawn: true } });
    expect(r.details).not.toHaveProperty("roundsVoided");
    expect(await rounds(run)).toEqual([{ tier: "confirm", openedOn: "2027-01-05", expiresOn: "2027-01-19", status: "open" }]);
  }, 60_000);
});

describe("第 7 轮审查回归（PGlite，F3：各档最近一轮含已过期的保留中断依据）", () => {
  const windowSeed = (JSON.parse(readFileSync("e2e/fixtures/scenarios/rules-window.json", "utf8")) as { seed: Record<string, Record<string, unknown>[]> }).seed;
  const confirmRounds = async (run: RulesRun) =>
    (await run.mine("buy_rounds")).filter((r) => r.tier === "confirm").map((r) => [dayOf(r.opened_on), String(r.status)]).sort();
  /** 确认仓 01-05 开一轮，到 01-19 为止；01-20 那次决策见它已过期。 */
  async function expiredRound(label: string): Promise<RulesRun> {
    const run = await newRun(label);
    await worker((db) => insertSeed(db, run.scope, windowSeed));
    for (const t of ["2027-01-06T01:30:00Z", "2027-01-20T01:30:00Z", "2027-01-21T01:30:00Z"]) expect(await decide(run, t)).toMatchObject({ status: "ok" });
    expect(await confirmRounds(run)).toEqual([["2027-01-05", "expired"]]);
    return run;
  }

  it("轮次过期后盘前查到明确不满足：最近一轮记成作废并记原因；恢复后下一次齐备的日终决策开新一轮，W-08 给出买入", async () => {
    const run = await expiredRound("r7-f3");
    await disclose(run, 61, "2027-01-21T12:00:00Z", [{ key: "tydal_rent_collected", value: "false", period: "2026-Q4" }]);
    expect(await decide(run, "2027-01-21T13:00:00Z")).toMatchObject({
      status: "ok", reason: "decision-exists:2027-01-20", details: { roundsVoided: [{ tier: "confirm", was: "expired", reason: "condition-unmet:rent-collected" }] },
    });
    expect(await confirmRounds(run)).toEqual([["2027-01-05", "void"]]);
    await disclose(run, 62, "2027-01-21T20:00:00Z", [{ key: "tydal_rent_collected", value: "true", period: "2026-Q4" }]);
    expect(await decide(run, "2027-01-23T01:30:00Z")).toMatchObject({ status: "ok", details: { conclusion: "buy", tier: "confirm" } });
    expect(await confirmRounds(run)).toEqual([["2027-01-05", "void"], ["2027-01-22", "open"]]);
    expect((await worker((db) => activeDecision(db, run.scope, "2027-01-25", rules.revision)))?.tier).toBe("confirm");
  }, 120_000);

  it("过期后只是待核实：不算中断，轮次保持已过期，恢复后仍按\"已过期\"不买", async () => {
    const run = await expiredRound("r7-f3-pending");
    await disclose(run, 61, "2027-01-21T12:00:00Z", [{ key: "tydal_rent_collected", value: "false", period: "2026-Q4", status: "pending" }]);
    const r = await decide(run, "2027-01-21T13:00:00Z");
    expect(r.details).not.toHaveProperty("roundsVoided");
    await disclose(run, 62, "2027-01-21T20:00:00Z", [{ key: "tydal_rent_collected", value: "true", period: "2026-Q4" }]);
    expect(await decide(run, "2027-01-23T01:30:00Z")).toMatchObject({ status: "ok", details: { conclusion: "no-buy", blocked: expect.arrayContaining(["confirm:round-expired"]) } });
    expect(await confirmRounds(run)).toEqual([["2027-01-05", "expired"]]);
  }, 120_000);

  it("当晚的决策见已过期的一轮条件明确不满足：同样记成作废并写进任务记录", async () => {
    const run = await expiredRound("r7-f3-evening");
    await disclose(run, 61, "2027-01-21T12:00:00Z", [{ key: "tydal_rent_collected", value: "false", period: "2026-Q4" }]);
    expect(await decide(run, "2027-01-22T01:30:00Z")).toMatchObject({ status: "ok", details: { conclusion: "no-buy", roundsVoided: [{ tier: "confirm", was: "expired" }] } });
    expect(await confirmRounds(run)).toEqual([["2027-01-05", "void"]]);
  }, 120_000);
});

describe("第 9 轮审查回归（PGlite，F3：过了有效期的触发不记成交）", () => {
  type Seed = Record<string, Record<string, unknown>[]>;
  const seed = (JSON.parse(readFileSync("e2e/fixtures/scenarios/rules-replay.json", "utf8")) as { seed: Seed }).seed;
  /** 确认仓 01-11 开一轮，到 01-25 为止；firstCheap 之前收盘高于防追高上限。之后条件中断一天再恢复。 */
  async function replayFrom(label: string, firstCheap: string) {
    const run = await newRun(label);
    const price_readings = (seed.price_readings ?? []).map((p) => (String(p.trading_day) >= "2027-01-11" && String(p.trading_day) < firstCheap ? { ...p, close_primary: "4.00", close_secondary: "4.00" } : p));
    await worker((db) => insertSeed(db, run.scope, { ...seed, price_readings }));
    await disclose(run, 61, "2027-01-27T13:00:00Z", [{ key: "tydal_rent_collected", value: "false", period: "2026-Q4" }]);
    await disclose(run, 62, "2027-01-28T13:00:00Z", [{ key: "tydal_rent_collected", value: "true", period: "2026-Q4" }]);
    const at = new Date("2027-02-27T03:00:00Z");
    const r = await runReplay({ scope: run.scope, cycleId: "replay", now: at, clock: { now: () => at }, rules, db: worker, scenario: { data: { replay: { from: "2026-12-01", to: "2027-02-26" } } } } as unknown as JobContext);
    return ((r.details?.triggers ?? []) as Array<{ date: string }>).map((t) => t.date);
  }

  it("有效期最后一晚才够到价格：记触发日、不记成交，条件中断后恢复可以重新触发", async () => {
    expect(await replayFrom("r9-last-night", "2027-01-25")).toEqual(["2027-01-25", "2027-01-28"]);
  }, 120_000);

  it("下一个交易日正好是有效期最后一天：照常记成交，之后不再触发", async () => {
    expect(await replayFrom("r9-last-day", "2027-01-22")).toEqual(["2027-01-22"]);
  }, 120_000);
});

describe("第 10 轮审查回归（PGlite，F3：模拟成交排到下一交易日，先按当时的事实复核）", () => {
  type Seed = Record<string, Record<string, unknown>[]>;
  const seed = (JSON.parse(readFileSync("e2e/fixtures/scenarios/rules-replay.json", "utf8")) as { seed: Seed }).seed;
  /** 确认仓 01-11 触发；01-12 盘前 07:00（美东）公布 before；第一轮 01-25 到期，01-27 条件中断、01-28 恢复，发起人同日确认恢复买入。 */
  async function replayWith(label: string, before: F[], at1012 = "2027-01-12T12:00:00Z") {
    const run = await newRun(label);
    await worker((db) => insertSeed(db, run.scope, seed));
    if (before.length) await disclose(run, 61, at1012, before);
    await disclose(run, 62, "2027-01-27T13:00:00Z", [{ key: "tydal_rent_collected", value: "false", period: "2026-Q4" }]);
    await disclose(run, 63, "2027-01-28T13:00:00Z", [{ key: "tydal_rent_collected", value: "true", period: "2026-Q4" }]);
    const at = new Date("2027-02-27T03:00:00Z");
    const r = await runReplay({ scope: run.scope, cycleId: "replay", now: at, clock: { now: () => at }, rules, db: worker, scenario: { data: { replay: { from: "2026-12-01", to: "2027-02-26", resumes: ["2027-01-28"] } } } } as unknown as JobContext);
    return (r.details?.triggers ?? []) as Array<{ date: string; tier: string }>;
  }
  const confirmDays = async (label: string, before: F[], filedAt?: string) => (await replayWith(label, before, filedAt)).filter((t) => t.tier === "confirm").map((t) => t.date);

  it("盘前出现 R2：昨晚的触发只记录、不成交；恢复后可以再触发", async () => {
    expect(await confirmDays("r10-flag", [{ key: "financing_effective_rate_pct", value: "9.6" }])).toEqual(["2027-01-11", "2027-01-28"]);
  }, 120_000);

  it("复核通过且仍在有效期：记成交，之后不再触发", async () => {
    expect(await confirmDays("r10-fill", [])).toEqual(["2027-01-11"]);
  }, 120_000);

  it("下单时点之后才公布的红线不拦这一笔", async () => {
    expect(await confirmDays("r10-after", [{ key: "financing_effective_rate_pct", value: "9.6" }], "2027-01-12T16:00:00Z")).toEqual(["2027-01-11"]);
  }, 120_000);
});
