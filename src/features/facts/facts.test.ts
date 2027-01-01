import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdapters, type MockLog, type MockSpec } from "@/lib/adapters";
import { fixedClock } from "@/lib/adapters/clock";
import { checkCompletion, readCompletions } from "@/lib/contracts/completion";
import { applyVariant, deepMerge, loadScenario, mergeMocks, resolveValues } from "@/lib/debug/scenario";
import { insertSeed } from "@/lib/debug/seed";
import { loadRules } from "@/lib/policy/rules";
import { runCycle } from "@/lib/runner/run-cycle";
import type { JobContext, JsonValue } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { isDue } from "./extract";
import { jobs } from "./jobs";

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
