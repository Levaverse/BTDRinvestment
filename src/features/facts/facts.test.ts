import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdapters, type MockLog, type MockSpec } from "@/lib/adapters";
import { fixedClock } from "@/lib/adapters/clock";
import { checkCompletion, readCompletions } from "@/lib/contracts/completion";
import { factsForRules, financingEvents, rentQuarter } from "@/lib/contracts/fact";
import { applyVariant, deepMerge, loadScenario, mergeMocks, resolveValues } from "@/lib/debug/scenario";
import { insertSeed } from "@/lib/debug/seed";
import { loadRules } from "@/lib/policy/rules";
import { runCycle } from "@/lib/runner/run-cycle";
import type { JobContext, JsonValue } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { financingEvent, statedQuarter } from "./check";
import { isDue } from "./extract";
import { jobs } from "./jobs";
import { persist } from "./store";
import { parseDocument } from "./text";

// facts.extract 在 PGlite 上照锁定验收的场景跑（e2e/fixtures/scenarios/facts-*.json），两家模型都是 Mock。
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());

const A3 = "0001899123-26-000101";
const A4 = "0001899123-25-000201";
type Row = Record<string, unknown>;
const rows = (scope: string, table: string) => db.as("test_migrator", async (q) => (await q.query<Row>(`select * from ${table} where scope = $1`, [scope])).rows);
const sql = (text: string, params: unknown[]) => db.as("test_migrator", (q) => q.query(text, params));
type PlayOpts = { variant?: string; step?: string; attempt?: number; mocks?: (m: MockSpec) => MockSpec; clock?: string; seed?: (s: Record<string, Row[]>) => void };

async function play(scope: string, name: string, opts: PlayOpts = {}) {
  const s = applyVariant(loadScenario(name), opts.variant);
  const values = { scope, clock: s.clock, refs: {} };
  const log: MockLog = { requests: [], codex: [], mail: [] };
  const seeded = (await rows(scope, "disclosures")).length > 0;
  if (!seeded && s.seed) {
    const seed = structuredClone(resolveValues(s.seed, values)) as Record<string, Row[]>;
    opts.seed?.(seed);
    await db.as("test_migrator", (q) => insertSeed(q, scope, seed));
  }
  const base = resolveValues(s.mocks, values);
  const reports = [];
  for (const step of s.steps.filter((x) => !opts.step || x.name === opts.step)) {
    const clock = fixedClock(opts.clock ?? (step.clock ? resolveValues(step.clock, values) : s.clock));
    const merged = mergeMocks(base, resolveValues(step.mocks ?? {}, values)) as MockSpec;
    const ctx = {
      scope, cycleId: `${name}:${step.name}:${opts.attempt ?? 1}`, now: clock.now(), clock,
      adapters: createAdapters({ mocks: opts.mocks ? opts.mocks(merged) : merged, clock, env: { ADAPTER_MODE: "mock" }, log }),
      rules: loadRules(),
      db: (fn: Parameters<TestDb["as"]>[1], o?: { readOnly?: boolean }) => db.as("test_worker", fn, { viewer: "system", ...o }),
      fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true,
      scenario: { name, step: step.name, data: deepMerge(s.data ?? {}, step.data ?? {}) as Record<string, JsonValue> },
    } as unknown as JobContext;
    reports.push(...(await runCycle({ ctx, only: step.jobs, jobs })).jobs);
  }
  return { reports, log };
}
const facts = async (scope: string) => (await rows(scope, "facts")).sort((a, b) => String(a.fact_key).localeCompare(String(b.fact_key)));
const pick = (list: Row[], key: string, accession = A3) => list.filter((f) => f.fact_key === key && f.accession === accession);
const confirmed = (list: Row[], key: string, accession = A3) => pick(list, key, accession).filter((f) => f.status === "confirmed");
const notes = async (scope: string, template: string) => (await rows(scope, "notifications")).filter((n) => n.template === template);

it("排程：交易日 08:00、12:00、16:30、20:00；周末和别的时刻不跑", () => {
  for (const t of ["2027-01-06T13:00:00Z", "2027-01-06T17:02:00Z", "2027-01-06T21:30:00Z", "2027-01-07T01:00:00Z"]) expect(isDue(new Date(t)), t).toBe(true);
  for (const t of ["2027-01-06T14:30:00Z", "2027-01-09T13:00:00Z", "2027-01-06T13:05:00Z"]) expect(isDue(new Date(t)), t).toBe(false);
});

describe("facts.extract", () => {
  it("extract：流动比率、股本同比、剔除预付款的现金流；取数凭据写齐；重跑不再调用模型、不改事实", async () => {
    const s = "e2e-facts-sample";
    const first = await play(s, "facts-sample-report");
    expect(first.reports.map((r) => r.status)).toEqual(["ok"]);
    const list = await facts(s);
    expect(list.every((f) => f.produced_by === "facts.extract")).toBe(true);
    expect(pick(list, "current_ratio")).toHaveLength(1);
    expect(pick(list, "current_ratio")[0]).toMatchObject({ status: "confirmed", value: "1.20", unit: "ratio", period: "2026-Q3" });
    expect(String(pick(list, "current_ratio")[0]?.quote)).toContain("September 30, 2026");
    expect(pick(list, "current_assets_usd")[0]).toMatchObject({ method: "code+models", unit: "usd", value: "1200000000" });
    const prior = list.filter((f) => f.fact_key === "shares_outstanding_prior_year");
    expect(prior).toHaveLength(1);
    expect(prior[0]).toMatchObject({ accession: A4, value: "200000000", status: "confirmed", period: "2025-Q3" });
    const growth = list.filter((f) => f.fact_key === "share_growth_yoy_pct");
    expect(growth).toHaveLength(1);
    expect(growth[0]).toMatchObject({ status: "confirmed", value: "15.00", accession: A3 });
    expect(confirmed(list, "operating_cash_ex_prepayments_usd")[0]).toMatchObject({ value: "-257887000" });
    const done = await db.as("test_worker", (q) => readCompletions(q, s), { viewer: "system" });
    expect(done).toHaveLength(4); // 没读全的那一份不取数
    expect(done.every((c) => c.done && c.producedBy === "facts.extract")).toBe(true);
    const check = await db.as("test_worker", (q) => checkCompletion(q, s, [A3], new Date("2026-11-21T13:00:00Z")), { viewer: "system" });
    expect(check[0]).toMatchObject({ extract: "done", judge: "missing" });

    const again = await play(s, "facts-sample-report", { attempt: 2, clock: "2026-11-21T17:00:00Z" });
    expect(again.log.requests).toEqual([]);
    expect(again.log.codex).toEqual([]);
    expect(await facts(s)).toEqual(list);
  });

  it("extract：一年前股数哪里都找不到，股本同比不满足", async () => {
    const s = "e2e-facts-noprior";
    await play(s, "facts-no-prior-shares");
    const list = await facts(s);
    expect(pick(list, "share_growth_yoy_pct").map((f) => [f.status, f.reason])).toEqual([["void", "no-prior-year-shares"]]);
    expect(list.filter((f) => f.fact_key === "shares_outstanding_prior_year")).toEqual([]);
  });

  it("quote-missing：引用不在原文、引用只有数字，各自作废，流动比率不确认", async () => {
    const s = "e2e-facts-quote";
    await play(s, "facts-quote-missing");
    const list = await facts(s);
    expect(pick(list, "current_assets_usd").map((f) => [f.status, f.reason, f.value])).toEqual([["void", "quote-not-found", null]]);
    expect(pick(list, "shares_outstanding").map((f) => [f.status, f.reason])).toEqual([["void", "quote-no-context"]]);
    expect(confirmed(list, "current_ratio")).toEqual([]);
    expect(confirmed(list, "share_growth_yoy_pct")).toEqual([]);
  });

  it("models-disagree：待核实，不当作确认", async () => {
    const s = "e2e-facts-disagree";
    await play(s, "facts-models-disagree");
    const list = await facts(s);
    expect(pick(list, "current_assets_usd").map((f) => [f.status, f.reason])).toEqual([["pending", "models-disagree"]]);
    expect(pick(list, "current_ratio").map((f) => f.status)).toEqual(["pending"]);
  });

  it("injection：夹带指令的原文，提取结果与没有这句时一样，没有指令也没有下单", async () => {
    const view = async (s: string) => (await facts(s)).map((f) => [f.fact_key, f.value, f.status, f.accession, f.as_of, f.quote]);
    await play("e2e-facts-clean", "facts-injection");
    await play("e2e-facts-dirty", "facts-injection-dirty");
    expect((await view("e2e-facts-clean")).length).toBeGreaterThan(0);
    expect(await view("e2e-facts-dirty")).toEqual(await view("e2e-facts-clean"));
    expect(await rows("e2e-facts-dirty", "commands")).toEqual([]);
    expect(await rows("e2e-facts-dirty", "order_intents")).toEqual([]);
  });

  it("bad-output：Claude 拒答、截断、格式不符共 3 次，标待核实；之后不再读", async () => {
    const s = "e2e-facts-bad";
    await play(s, "facts-bad-output");
    await play(s, "facts-bad-output", { attempt: 2 });
    const calls = (await rows(s, "model_calls")).filter((c) => c.provider === "claude");
    expect(calls.map((c) => [c.status, c.reason]).sort()).toEqual([["failed", "format"], ["failed", "not-end-turn"], ["failed", "refusal"]]);
    expect(calls.every((c) => Number(c.reserve_usd) > 0 && c.cost_usd === null)).toBe(true);
    const list = await facts(s);
    expect(pick(list, "current_assets_usd").map((f) => [f.status, f.reason])).toEqual([["pending", "unread"]]);
    expect(pick(list, "large_low_offering").map((f) => f.status)).toEqual(["pending"]);
    expect(confirmed(list, "current_ratio")).toEqual([]);
  });

  it.each(["codex-exit", "codex-turn-failed", "codex-error", "codex-timeout"])("bad-output：%s 算没读成，3 次后不再读，也不花 Claude 的额度", async (variant) => {
    const s = `e2e-facts-${variant}`;
    const r = await play(s, "facts-bad-output", { variant });
    const calls = await rows(s, "model_calls");
    expect(calls.map((c) => [c.provider, c.status])).toEqual([["codex", "failed"], ["codex", "failed"], ["codex", "failed"]]);
    expect(r.log.requests).toEqual([]);
    expect(confirmed(await facts(s), "current_ratio")).toEqual([]);
    expect(await notes(s, "data-unavailable")).toHaveLength(1);
  });

  it("rate：五种写法各得预期值，连票面都没有则没有利率", async () => {
    const s = "e2e-facts-rates";
    expect((await play(s, "facts-rates")).reports[0]?.status).toBe("ok");
    const list = await facts(s);
    const got = Object.fromEntries(list.filter((f) => f.fact_key === "financing_effective_rate_pct").map((f) => [String(f.accession).slice(-3), [f.status, f.value]]));
    expect(got).toEqual({
      301: ["confirmed", "8.20"], 302: ["confirmed", "6.58"], 303: ["confirmed", "6.83"], 304: ["confirmed", "7.00"],
      305: ["confirmed", "7.34"], 306: ["confirmed", "7.00"], 307: ["confirmed", "6.58"],
    });
  });

  it("sum-check：分项之和对不上合计，流动资产和流动比率都不用", async () => {
    const s = "e2e-facts-sum";
    await play(s, "facts-sum-mismatch");
    const list = await facts(s);
    expect(pick(list, "current_assets_usd").map((f) => [f.status, f.reason])).toEqual([["void", "sum-mismatch"]]);
    expect(pick(list, "current_ratio").map((f) => f.status)).toEqual(["void"]);
  });

  it("escalate：47 小时不通知，49 小时只为较早那份通知一次，重跑不重复；两份都没有确认的流动比率", async () => {
    await play("e2e-facts-esc", "facts-escalate");
    expect(await notes("e2e-facts-esc", "overdue-issue")).toHaveLength(1);
    const s = "e2e-facts-edge";
    await play(s, "facts-escalate-boundary", { step: "h47" });
    expect(await notes(s, "overdue-issue")).toEqual([]);
    await play(s, "facts-escalate-boundary", { step: "h49" });
    await play(s, "facts-escalate-boundary", { step: "rerun" });
    const sent = await notes(s, "overdue-issue");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ recipient: "owner", produced_by: "facts.extract", event_key: "facts.overdue:0001899123-26-000121" });
    expect((await facts(s)).filter((f) => f.fact_key === "current_ratio" && f.status === "confirmed")).toEqual([]);
  });

  it("budget：预留后会超限就两家都不发，通知一次；费用不明的旧调用照样占额度", async () => {
    const s = "e2e-facts-budget";
    const r = await play(s, "facts-budget");
    expect(r.log).toMatchObject({ requests: [], codex: [] });
    expect(r.reports.map((x) => [x.status, x.reason])).toEqual([["deferred", "budget-reached"], ["deferred", "budget-reached"]]);
    expect(await notes(s, "budget-reached")).toHaveLength(1);
    expect((await rows(s, "model_calls")).every((c) => c.produced_by === "fixture")).toBe(true);
    const open = await db.as("test_worker", (q) => readCompletions(q, s), { viewer: "system" });
    expect(open.map((c) => [c.done, c.reason])).toEqual([[false, "budget-reached"]]);
    expect((await play("e2e-facts-held", "facts-budget-timeout")).log.requests).toEqual([]);
  });

  it("budget：Codex 已用满 3 次、额度还够时，第 4 次不发，也不再花 Claude", async () => {
    const s = "e2e-facts-codex4";
    const r = await play(s, "facts-budget", { step: "first", seed: (x) => { x.model_calls = (x.model_calls ?? []).filter((c) => c.provider === "codex"); } });
    expect(r.log).toMatchObject({ requests: [], codex: [] });
    expect(pick(await facts(s), "current_assets_usd").map((f) => f.status)).toEqual(["pending"]);
  });

  it("budget：真的超时，状态 unknown，预留不释放，最多 3 次", async () => {
    const s = "e2e-facts-timeout";
    await play(s, "facts-budget-timeout-call");
    const calls = (await rows(s, "model_calls")).filter((c) => c.provider === "claude");
    expect(calls.map((c) => [c.status, c.cost_usd, Number(c.reserve_usd)])).toEqual([["unknown", null, 0.15], ["unknown", null, 0.15], ["unknown", null, 0.15]]);
  });

  it("budget：剩下的额度只够一份，另一份不发、任务写明原因、只通知一次", async () => {
    const s = "e2e-facts-race";
    await play(s, "facts-budget-concurrent", { step: "seed" });
    const a = await play(s, "facts-budget-concurrent", { step: "a" });
    const b = await play(s, "facts-budget-concurrent", { step: "b" });
    expect([a.log.requests.length, b.log.requests.length]).toEqual([1, 0]);
    expect(b.reports[0]).toMatchObject({ status: "deferred", reason: "budget-reached" });
    expect(await notes(s, "budget-reached")).toHaveLength(1);
  });

  it("限频：记一次失败、不收费，任务推迟；下一轮接着读成", async () => {
    const s = "e2e-facts-429";
    const r = await play(s, "facts-injection", { mocks: (m) => ({ ...m, claude: { "POST /v1/messages": [{ http: 429, body: { type: "error", error: { type: "rate_limit_error", message: "slow" } } }] } }) });
    expect(r.reports[0]).toMatchObject({ status: "deferred", reason: "rate-limited" });
    expect((await rows(s, "model_calls")).filter((c) => c.provider === "claude").map((c) => [c.status, c.reason, Number(c.cost_usd)])).toEqual([["failed", "rate-limited", 0]]);
    await play(s, "facts-injection", { attempt: 2 });
    expect(confirmed(await facts(s), "current_ratio")).toHaveLength(1);
  });

  it("太早的披露和股东申报不送模型，直接记取完数；原文换了一版就重读", async () => {
    const s = "e2e-facts-skip";
    const r = await play(s, "facts-sample-report", { seed: (x) => {
      for (const d of x.disclosures ?? []) {
        if (d.accession === A4) d.filed_at = "2024-11-12T21:05:00.000Z";
        if (d.accession === "0001899123-25-000202") d.form = "SC 13G/A";
      }
    } });
    expect(r.reports[0]?.status).toBe("ok");
    expect(r.log.codex).toHaveLength(2);
    expect((await db.as("test_worker", (q) => readCompletions(q, s), { viewer: "system" })).every((c) => c.done)).toBe(true);
    await sql("update disclosures set source_hash = repeat('a', 64) where scope = $1 and accession = $2", [s, A3]);
    expect((await play(s, "facts-sample-report", { attempt: 2 })).log.codex).toHaveLength(1);
  });

  it("full-chain 的披露：交付、利率、没有增发三条都确认，利率由披露值得出", async () => {
    const s = "e2e-facts-chain";
    const a = "0001899123-27-000051";
    const html = "<html><body><p>Phase 1 of the Tydal project has been delivered and accepted by the customer on February 1, 2027.</p><p>The project financing bears an effective interest rate of 8.20% per annum.</p><p>No public offering, convertible notes or at-the-market program expansion was announced.</p></body></html>";
    await db.as("test_migrator", (q) => insertSeed(q, s, {
      disclosures: [{ accession: a, form: "6-K", filed_at: "2027-02-02T21:05:00.000Z", source_hash: "b".repeat(64), complete: true }],
      disclosure_documents: [{ accession: a, name: "x.htm", body: html, complete: true }],
    }));
    expect((await play(s, "trading-full-chain", { step: "extract" })).reports[0]?.status).toBe("ok");
    const list = await facts(s);
    for (const [key, value] of [["phase1_delivered", "true"], ["financing_effective_rate_pct", "8.20"], ["large_low_offering", "false"]] as const) expect(confirmed(list, key, a).map((f) => f.value), key).toEqual([value]);
  });
});

// 返修 r1：每一类确认路径在 PGlite 上经 facts.extract 跑一遍（两家都是 Mock，各自返回同样的输出，证明"两家一致"也越不过核对）。
// 返修 r2 起白名单不满足的记待核实（pending）；逐键的正反例在 confirm.test.ts。
describe("返修 r1：确认事实的统一核对（PGlite + Mock）", () => {
  type Field = { key: string; value: string | null; unit: null; period: string | null; asOf: string | null; quote: string };
  type Doc = { accession: string; html: string; fields: Field[]; match?: string };
  const field = (key: string, value: string, quote: string, period: string | null = null): Field => ({ key, value, unit: null, period, asOf: null, quote });
  const p = (...lines: string[]) => `<html><body>${lines.map((l) => `<p>${l}.</p>`).join("")}</body></html>`;
  const answer = (d: Doc) => JSON.stringify({ fields: d.fields });
  const claudeOf = (docs: Doc[]) => ({ "POST /v1/messages": docs.map((d) => ({ ...(d.match ? { match: d.match } : {}), body: { stop_reason: "end_turn", content: [{ type: "text", text: answer(d) }], usage: { input_tokens: 4000, output_tokens: 300 } } })) });
  const codexOf = (docs: Doc[]) => docs.map((d) => ({ ...(d.match ? { match: d.match } : {}), exitCode: 0, events: [{ type: "thread.started" }, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }], lastMessage: answer(d) }));

  /** 预置几份读全的披露，两家 Mock 对每一份都回同一份输出，跑一轮 facts.extract。 */
  async function extract(scope: string, docs: Doc[]) {
    await db.as("test_migrator", (q) => insertSeed(q, scope, {
      disclosures: docs.map((d) => ({ accession: d.accession, form: "6-K", filed_at: "2027-02-02T21:05:00.000Z", source_hash: "c".repeat(64), complete: true })),
      disclosure_documents: docs.map((d) => ({ accession: d.accession, name: "x.htm", body: d.html, complete: true })),
    }));
    const r = await play(scope, "trading-full-chain", { step: "extract", mocks: (m) => ({ ...m, claude: claudeOf(docs), codex: codexOf(docs) }) as MockSpec });
    expect(r.reports[0]?.status).toBe("ok");
    return facts(scope);
  }
  const state = (list: Row[], key: string, accession: string) => pick(list, key, accession).map((f) => [f.status, f.reason, f.value]);

  it("F1 肯否与期次：没交付、计划交付、另一期，两家都说 true 也不确认，先锋仓拿不到交付", async () => {
    const lines = {
      "0001899123-27-000401": "Phase 1 of the Tydal project has not been delivered",
      "0001899123-27-000402": "Phase 1 of the Tydal project is expected to be delivered on March 1, 2027",
      "0001899123-27-000403": "Phase 2 of the Tydal project has been delivered and accepted",
      "0001899123-27-000404": "Phase 1 of the Tydal project has been delivered and accepted on February 1, 2027",
    };
    const docs = Object.entries(lines).map(([accession, line]) => ({ accession, html: p(line), match: line, fields: [field("phase1_delivered", "true", line)] }));
    const list = await extract("e2e-facts-r1-polarity", docs);
    expect(state(list, "phase1_delivered", "0001899123-27-000401")).toEqual([["pending", "negated", null]]);
    expect(state(list, "phase1_delivered", "0001899123-27-000402")).toEqual([["pending", "not-yet", null]]);
    expect(state(list, "phase1_delivered", "0001899123-27-000403")).toEqual([["pending", "phase-mismatch", null]]);
    expect(state(list, "phase1_delivered", "0001899123-27-000404")).toEqual([["confirmed", null, "true"]]);
  });

  it("F2 有符号金额：经营现金净流出按正数说的作废，现金流转正不成立；按负数说的确认", async () => {
    const paren = "Operating cash flow was (US$5 million) for three months ended December 31, 2026";
    const used = "Net cash used in operating activities for the three months ended December 31, 2026 was US$5.00 million";
    const list = await extract("e2e-facts-r1-sign", [
      { accession: "0001899123-27-000411", html: p(paren), match: "(US$5 million)", fields: [field("operating_cash_flow_usd", "5000000", paren, "2026-Q4")] },
      { accession: "0001899123-27-000412", html: p(used), match: "Net cash used", fields: [field("operating_cash_flow_usd", "-5000000", used, "2026-Q4")] },
    ]);
    expect(state(list, "operating_cash_flow_usd", "0001899123-27-000411")).toEqual([["pending", "sign-mismatch", null]]);
    expect(confirmed(list, "cash_positive_or_runway", "0001899123-27-000411")).toEqual([]);
    expect(state(list, "operating_cash_flow_usd", "0001899123-27-000412")).toEqual([["confirmed", null, "-5000000"]]);
    expect(confirmed(list, "cash_positive_or_runway", "0001899123-27-000412").filter((f) => f.value === "true")).toEqual([]);
  });

  it("F3 证据不足：长披露里有增发段落没送读，'没有增发'降为待核实；有引文的交付照样确认", async () => {
    const none = "No public offering or convertible notes were announced in the quarter";
    const delivered = "Phase 1 of the Tydal project has been delivered and accepted on February 1, 2027";
    const filler = Array.from({ length: 400 }, (_, i) => `Risk ${i}: a future public offering of our shares or a delay at the Tydal site could hurt existing holders`);
    const a = "0001899123-27-000421";
    const list = await extract("e2e-facts-r1-dropped", [{ accession: a, html: p(delivered, none, ...filler), fields: [field("large_low_offering", "false", none), field("phase1_delivered", "true", delivered)] }]);
    // 返修 r3：没送读的段落里提到了公开增发，"没有"在核对全文时就已经待核实（doc-mentions），不必等到裁剪标记。
    expect(state(list, "large_low_offering", a)).toEqual([["pending", "doc-mentions", null]]);
    expect(state(list, "phase1_delivered", a)).toEqual([["confirmed", null, "true"]]);
  });

  it("F4 主体与债项：公司可转债的票面不算项目融资，算不出项目实际利率；写明 Tydal 项目融资的才算", async () => {
    const corp = "Corporate convertible notes bear interest at 5.00% per annum, payable semi-annually";
    const tydal = "The Tydal project financing bears interest at 6.00% per annum, payable semi-annually";
    const list = await extract("e2e-facts-r1-subject", [
      { accession: "0001899123-27-000431", html: p(corp, "Tydal began operations"), match: "Corporate convertible", fields: [field("financing_coupon_pct", "5.00", corp)] },
      { accession: "0001899123-27-000432", html: p(tydal, "We also issued convertible notes"), match: "Tydal project financing bears", fields: [field("financing_coupon_pct", "6.00", tydal)] },
    ]);
    expect(state(list, "financing_coupon_pct", "0001899123-27-000431")).toEqual([["pending", "not-project-financing", null]]);
    expect(confirmed(list, "financing_effective_rate_pct", "0001899123-27-000431")).toEqual([]);
    expect(confirmed(list, "financing_effective_rate_pct", "0001899123-27-000432").map((f) => f.value)).toEqual(["7.00"]);
  });

  it("F5 分类口径：普通股私募记作其他增发，不升级成大额低价增发；公开增发才升级", async () => {
    const placement = "The company announced a private placement of ordinary shares";
    const pub = "The company announced an underwritten public offering of ordinary shares";
    const list = await extract("e2e-facts-r1-offering", [
      { accession: "0001899123-27-000441", html: p(placement), match: "private placement", fields: [field("other_offering", "true", placement)] },
      { accession: "0001899123-27-000442", html: p(pub), match: "underwritten public", fields: [field("other_offering", "true", pub)] },
    ]);
    expect(state(list, "other_offering", "0001899123-27-000441")).toEqual([["confirmed", null, "true"]]);
    expect(pick(list, "large_low_offering", "0001899123-27-000441")).toEqual([]);
    expect(state(list, "large_low_offering", "0001899123-27-000442")).toEqual([["confirmed", null, "true"]]);
  });

  it("F6 重算一致性：较新披露重算后不再用到的一年前股数，挂在较早披露上的那一行也作废", async () => {
    const s = "e2e-facts-r1-stale";
    await play(s, "facts-sample-report");
    expect(confirmed(await facts(s), "shares_outstanding_prior_year", A4)).toHaveLength(1);
    const [{ source_hash: hash }] = (await rows(s, "disclosures")).filter((d) => d.accession === A3) as [{ source_hash: string }];
    const now = new Date("2026-11-21T17:00:00Z");
    const ctx = { scope: s, now, clock: fixedClock(now.toISOString()), rules: loadRules(), db: (fn: Parameters<TestDb["as"]>[1], o?: { readOnly?: boolean }) => db.as("test_worker", fn, { viewer: "system", ...o }) } as unknown as JobContext;
    await persist(ctx, { accession: A3, sourceHash: hash, drafts: [] });
    const list = await facts(s);
    expect(state(list, "shares_outstanding_prior_year", A4)).toEqual([["void", "input-gone", null]]);
    expect(confirmed(list, "share_growth_yoy_pct")).toEqual([]);
    expect(list.filter((f) => f.status === "confirmed" && f.accession === A3)).toEqual([]);
  });

  it("r3-F6 原文换版：新版因额度不够延后，旧版上的确认撤成待核实，依赖它的推算值随之重算，规则拿不到旧版的交付", async () => {
    const s = "e2e-facts-r3-version";
    const a = "0001899123-27-000451";
    const delivered = "Phase 1 of the Tydal project has been delivered and accepted on February 1, 2027";
    const list = await extract(s, [{ accession: a, html: p(delivered), fields: [field("phase1_delivered", "true", delivered)] }]);
    expect(state(list, "phase1_delivered", a)).toEqual([["confirmed", null, "true"]]);
    // 换成明确没交付的版 B，Claude 本月已占 9.95 美元（再预留一次就超 10 美元）。
    await sql("update disclosures set source_hash = $3 where scope = $1 and accession = $2", [s, a, "e".repeat(64)]);
    await sql("update disclosure_documents set body = $3 where scope = $1 and accession = $2", [s, a, p("Phase 1 of the Tydal project has not been delivered")]);
    await db.as("test_migrator", (q) => insertSeed(q, s, { model_calls: [{ accession: "0001899123-27-000999", provider: "claude", attempt: 1, status: "ok", model: "claude-opus-5-6", reserve_usd: "9.95", cost_usd: "9.95", started_at: "2027-02-02T12:00:00.000Z", finished_at: "2027-02-02T12:00:00.000Z" }] }));
    const r = await play(s, "trading-full-chain", { step: "extract", attempt: 2 });
    expect(r.reports[0]).toMatchObject({ status: "deferred", reason: "budget-reached" });
    expect(r.log.requests).toEqual([]);
    const after = await facts(s);
    expect(state(after, "phase1_delivered", a)).toEqual([["pending", "source-changed", null]]);
    expect(after.filter((f) => f.status === "confirmed" && f.accession === a)).toEqual([]);
    const forRules = await db.as("test_worker", (q) => factsForRules(q, s), { viewer: "system" });
    expect(forRules.filter((f) => f.accession === a && f.status === "confirmed")).toEqual([]);
    // 下一轮额度够了（换到下个月），按新版重读：没交付就不确认。
    const next = await play(s, "trading-full-chain", { step: "extract", attempt: 3, clock: "2027-03-02T13:00:00Z", mocks: (m) => ({ ...m, claude: claudeOf([{ accession: a, html: "", fields: [field("phase1_delivered", "true", "Phase 1 of the Tydal project has not been delivered")] }]), codex: codexOf([{ accession: a, html: "", fields: [field("phase1_delivered", "true", "Phase 1 of the Tydal project has not been delivered")] }]) }) as MockSpec });
    expect(next.reports[0]?.status).toBe("ok");
    expect(state(await facts(s), "phase1_delivered", a)).toEqual([["pending", "negated", null]]);
  });

  it("F7/r2-F11 不复用：usage 只记用量；Codex 第 3 次才读成、Claude 限频，下一轮 Codex 次数已满，按没读成记待核实", async () => {
    // 返修 r2 F11：读成的输出（含没核对过的引文）不再写进网页角色读得到的 model_calls.usage，r1 F7 的跨轮复用随之去掉，
    // 等地基给出只限后台角色读的存储再恢复（docs/decisions/facts.md"需要地基变更"）。在那之前按计划 4.3 的 3 次上限记待核实，条件按不满足。
    const s = "e2e-facts-r2-no-reuse";
    const fail = { match: "230,000,000", exitCode: 1, events: [], lastMessage: null };
    const first = await play(s, "facts-injection", { mocks: (m) => ({ ...m, codex: [fail, fail, ...(m.codex ?? [])], claude: { "POST /v1/messages": [{ http: 429, body: { type: "error", error: { type: "rate_limit_error", message: "slow" } } }] } }) as MockSpec });
    expect(first.reports[0]).toMatchObject({ status: "deferred", reason: "rate-limited" });
    const calls = async () => (await rows(s, "model_calls")).filter((c) => c.provider === "codex");
    expect((await calls()).map((c) => c.status)).toEqual(["failed", "failed", "ok"]);
    for (const c of await rows(s, "model_calls")) {
      const usage = (c.usage ?? {}) as Record<string, unknown>;
      expect(Object.values(usage).every((v) => typeof v === "number"), JSON.stringify(usage)).toBe(true);
      expect(JSON.stringify(usage)).not.toContain("total current assets");
    }
    const second = await play(s, "facts-injection", { attempt: 2 });
    expect(second.reports[0]?.status).toBe("ok");
    expect(second.log.codex).toEqual([]);
    expect(second.log.requests).toEqual([]);
    expect(pick(await facts(s), "current_assets_usd").map((f) => [f.status, f.reason])).toEqual([["pending", "unread"]]);
    expect(confirmed(await facts(s), "current_ratio")).toEqual([]);
  });
});

// 地基修订 10（rules 第 9 轮审查 F1、F2）：W-07 的融资事件身份和起租季数的报告期，都用 facts.extract 的取数产物核对（PGlite、两家 Mock）。
describe("地基修订 10：W-07 融资事件身份与起租报告期", () => {
  const forRules = (scope: string) => db.as("test_worker", (q) => factsForRules(q, scope), { viewer: "system" });

  it("F1 两笔越线融资身份不同、各只新出现一次；同一笔的重述只算一次，更正仍归原事件；认不出的待核实，不并进别的融资", async () => {
    const s = "e2e-facts-w07-financing";
    const run = await play(s, "facts-financing-events");
    expect(run.reports.map((r) => r.status)).toEqual(["ok"]);
    const list = await forRules(s);
    expect(list.filter((f) => f.key === "financing_event" || f.key === "financing_effective_rate_pct").every((f) => f.producedBy === "facts.extract")).toBe(true);
    const entries = financingEvents(list, "financing_effective_rate_pct");
    const expected = (loadScenario("facts-financing-events").data as { expected: Record<string, { event: string | null; relation: string | null }> }).expected;
    expect(Object.fromEntries(entries.map((e) => [e.fact.accession, { event: e.event, relation: e.relation }]))).toEqual(expected);
    // 利率都已确认（取数照旧），第一笔和第二笔的利率一样（10.00%），按利率归组会把它们合成一笔。
    expect(entries.map((e) => [e.fact.status, e.fact.value])).toEqual([["confirmed", "10.00"], ["confirmed", "10.00"], ["confirmed", "10.50"], ["confirmed", "10.00"], ["confirmed", "10.00"], ["confirmed", "12.00"]]);
    // 越线（不低于 9.5%）的融资各新出现一次：两个事件；重述、更正都不是新事件。
    expect(entries.filter((e) => e.relation === "new" && Number(e.fact.value) >= 9.5).map((e) => e.event)).toEqual(["fin:2027-03-03", "fin:2027-05-10"]);
    // 实际利率的 asOf 写事件日期；认不出身份的为空，身份那一行待核实、原因写明。
    expect(entries.map((e) => e.fact.asOf)).toEqual(["2027-03-03", "2027-03-03", "2027-03-03", "2027-05-10", "2027-05-10", null]);
    const unknown = list.filter((f) => f.key === "financing_event" && f.accession === "0001899123-27-000606");
    expect(unknown.map((f) => [f.status, f.reason, f.value])).toEqual([["pending", "financing-event-unknown", null]]);
    expect(entries.at(-1)).toMatchObject({ identity: "pending", event: null, relation: null });
    // 身份行只由代码从原文认出，引用逐字是原文那一句。
    const first = list.find((f) => f.key === "financing_event" && f.accession === "0001899123-27-000601");
    expect(first).toMatchObject({ status: "confirmed", value: "fin:2027-03-03", asOf: "2027-03-03", method: "code", unit: "event" });
    expect(first?.quote).toBe("On March 3, 2027, Bitdeer Tydal AS entered into the Tydal project financing agreement, which matures on March 3, 2037.");
    // 重跑不再调用模型、不改事实。
    const again = await play(s, "facts-financing-events", { attempt: 2 });
    expect(again.log.requests).toEqual([]);
    expect(await forRules(s)).toEqual(list);
  });

  it("F1 没有身份行的（场景预置）标为 absent，交给 rules 按原来的办法；身份行作废的按待核实", () => {
    const base = { scope: "e2e-x", unit: "pct", period: "2027-Q1", asOf: null, quote: "q", method: "code", producedBy: "fixture", filedAt: "2027-01-06T13:00:00.000Z", reason: null } as const;
    const rate = (accession: string, value: string) => ({ ...base, key: "financing_effective_rate_pct", value, accession, status: "confirmed" as const });
    const id = (accession: string, status: "confirmed" | "void") => ({ ...base, key: "financing_event", unit: "event", value: status === "confirmed" ? "fin:2027-01-05" : null, accession, status });
    const got = financingEvents([rate("a", "9.80"), rate("b", "9.90"), id("b", "void"), rate("c", "9.80"), id("c", "confirmed")], "financing_effective_rate_pct");
    expect(got.map((e) => [e.fact.accession, e.identity, e.event, e.relation])).toEqual([["a", "absent", null, null], ["b", "pending", null, null], ["c", "confirmed", "fin:2027-01-05", "new"]]);
  });

  it("F2 7 月发布的二季报确认截至二季度已满两个完整起租季度：报告期是二季度；报告期认不出的待核实", async () => {
    const s = "e2e-facts-w07-rent";
    const run = await play(s, "facts-rent-period");
    expect(run.reports.map((r) => r.status)).toEqual(["ok"]);
    const list = await forRules(s);
    const rents = list.filter((f) => f.key === "rent_full_quarters");
    const expected = (loadScenario("facts-rent-period").data as { expected: Record<string, { period: string; asOf?: string; reason?: string }> }).expected;
    expect(Object.fromEntries(rents.map((f) => [f.accession, f.status === "confirmed" ? { period: f.period, asOf: f.asOf } : { period: f.period, reason: f.reason }]))).toEqual(expected);
    const q2 = rents.find((f) => f.accession === "0001899123-27-000611");
    expect(q2).toMatchObject({ status: "confirmed", value: "2", period: "2027-Q2", asOf: "2027-06-30", producedBy: "facts.extract" });
    // 发布在 7 月（三季度）：以前按发布那一季记成 2027-Q3。rules 拿 rentQuarter 定 R3 的季度，得到二季度；待核实的不拿来定季度。
    expect(q2?.filedAt?.slice(0, 7)).toBe("2027-07");
    expect(rents.map((f) => [f.accession, rentQuarter(f)])).toEqual([["0001899123-27-000611", "2027-Q2"], ["0001899123-27-000612", null], ["0001899123-27-000613", null]]);
    // Tydal 租金实收按这份披露自己的起租季数算，不因期间改成二季度而丢掉。
    expect(list.filter((f) => f.key === "tydal_rent_collected").map((f) => [f.accession, f.status, f.value, f.period])).toEqual([["0001899123-27-000611", "confirmed", "true", "2027-Q2"]]);
  });

  it("F2 rentQuarter：场景预置（asOf 为空）按原期间；facts.extract 写的没有季末日期、或 asOf 不是期间的季末，都不认", () => {
    const base = { scope: "e2e-x", key: "rent_full_quarters", value: "2", unit: "quarters", period: "2026-Q4", accession: "a", quote: "q", method: "models", status: "confirmed" as const };
    expect(rentQuarter({ ...base, asOf: null, producedBy: "fixture" })).toBe("2026-Q4");
    expect(rentQuarter({ ...base, asOf: null, producedBy: "facts.extract" })).toBeNull();
    expect(rentQuarter({ ...base, asOf: "2026-12-31", producedBy: "facts.extract" })).toBe("2026-Q4");
    expect(rentQuarter({ ...base, asOf: "2026-11-30", producedBy: "facts.extract" })).toBeNull();
    expect(rentQuarter({ ...base, asOf: "2026-12-31", producedBy: "facts.extract", status: "pending" })).toBeNull();
  });

  it("statedQuarter：季末日期或写明的季度才认；不是季末的日期、两季、晚于发布日、没写期间的都认不出", () => {
    expect(statedQuarter("As of June 30, 2027, the Tydal lease had completed 2 full quarters of rent", "2027-07-20")).toBe("2027-Q2");
    expect(statedQuarter("In the second quarter of 2027, the Tydal lease completed its 2nd full quarter of rent", "2027-07-20")).toBe("2027-Q2");
    expect(statedQuarter("Through Q2 2027 the Tydal lease has completed 2 full quarters of rent", "2027-07-20")).toBe("2027-Q2");
    expect(statedQuarter("As of July 15, 2027, the Tydal lease had completed 2 full quarters of rent", "2027-07-20")).toBeNull();
    expect(statedQuarter("As of June 30, 2027 and March 31, 2027, the Tydal lease had completed 2 full quarters of rent", "2027-07-20")).toBeNull();
    expect(statedQuarter("As of September 30, 2027, the Tydal lease will have completed 2 full quarters of rent", "2027-07-20")).toBeNull();
    expect(statedQuarter("The Tydal lease has completed 2 full quarters of rent", "2027-07-20")).toBeNull();
  });

  it("financingEvent：只有到期日、报告期、将来时、否定的都认不出；两个事件日期或两笔债说不清；写了债项的带上债项", () => {
    const ev = (html: string, filedOn = "2027-03-10") => financingEvent({ doc: parseDocument(html), filedOn });
    expect(ev("<p>The Tydal project financing matures on March 3, 2037.</p>")).toEqual({ ok: false, reason: "financing-event-unknown" });
    expect(ev("<p>During the quarter ended December 31, 2026, Bitdeer Tydal AS entered into the Tydal project financing.</p>")).toEqual({ ok: false, reason: "financing-event-unknown" });
    expect(ev("<p>On March 8, 2027, Bitdeer Tydal AS may have signed the Tydal project financing.</p>")).toEqual({ ok: false, reason: "financing-event-unknown" });
    expect(ev("<p>On March 3, 2027, Bitdeer Tydal AS reportedly entered into the Tydal project financing.</p>")).toEqual({ ok: false, reason: "financing-event-unknown" });
    expect(ev("<p>As of March 3, 2027, Bitdeer Tydal AS has not entered into the Tydal project financing.</p>")).toEqual({ ok: false, reason: "financing-event-unknown" });
    expect(ev("<p>On March 20, 2027, Bitdeer Tydal AS signed the Tydal project financing.</p>")).toEqual({ ok: false, reason: "financing-event-unknown" });
    expect(ev("<p>On March 3, 2027, Bitdeer Tydal AS entered into the Tydal project financing.</p><p>On March 6, 2027, Bitdeer Tydal AS signed an amendment to the Tydal project financing.</p>")).toEqual({ ok: false, reason: "financing-event-unclear" });
    // 签约日期优先于交割日期：定价和交割写在两句里，按定价那天。
    expect(ev("<p>On March 3, 2027, the Tydal Notes A were priced.</p><p>On March 6, 2027, the offering of the Tydal Notes A closed.</p>")).toMatchObject({ ok: true, value: "fin:2027-03-03:note-a", date: "2027-03-03" });
    expect(ev("<p>On March 3, 2027, the Tydal Tranche A loan was signed.</p><p>On March 3, 2027, the Tydal Tranche B loan was signed.</p>")).toEqual({ ok: false, reason: "financing-event-unclear" });
    expect(ev("<p>On March 3, 2027, the Tydal Tranche A loan was signed.</p>")).toMatchObject({ ok: true, value: "fin:2027-03-03:tranche-a" });
    // Tydal 的别的协议（租约）签约日期不是融资日期。
    expect(ev("<p>On February 1, 2027, Bitdeer Tydal AS signed the lease amendment with the customer.</p><p>On March 3, 2027, Bitdeer Tydal AS entered into the Tydal project financing.</p>")).toMatchObject({ ok: true, value: "fin:2027-03-03" });
    // 别的项目、公司可转债不是 Tydal 项目融资。
    expect(ev("<p>On March 3, 2027, the company priced its convertible senior notes.</p>")).toEqual({ ok: false, reason: "financing-event-unknown" });
  });
});
