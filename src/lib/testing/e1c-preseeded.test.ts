import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createBootstrapTestDb, type TestDb } from "./pglite";
import { priceReadingsCompatSql } from "./price-readings-compat";

// plan 3.2"交付核对：E1c 三种反例都要红"的第三种——任务没跑、结果已预置（E1b G-g7-06）。
// check-delivered.test.ts 已覆盖前两种（只翻开关、少一条锁定结果）。这一种要绑定到一条具体的锁定断言：
// rules:scout-buy 经 decisionOn（e2e/acceptance/rules.spec.ts）断言当天决策的 produced_by 是 rules.decide。
// 这里把"反例"做成一个场景：同一份 rules-scout 预置，再把一条写成买入的决策直接预置进去，不跑 rules.decide；
// 经调试入口同一条路灌种、读回，再按 decisionOn 的同一组判断核对：预置的决策一律是 fixture，断言照样失败；
// 场景也不能自己把 produced_by 写成任务名。正例对照：同一行由任务名写入时，这组判断通过。
// E1c 实跑时（ref-verify 的变异补丁），在 docs/stage0-report.md 的"E1c"一节记下：提交号、用例编号 rules:scout-buy、两个视口、
// 正例通过、这个反例在 decisionOn 的 produced_by 断言上失败（那一节不在本线可写范围，见 docs/stage0-fixes/e1b-l3.md"需要别的线配合"）。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));
const DECISION = {
  id: "@decision-preseeded",
  decision_date: "2027-01-05",
  rule_version: "rules.v1",
  results: [{ tier: "scout-1", key: "phase1-delivered", state: "met", basis: "0001899123-27-000021" }],
  condition_states: [{ tier: "scout-1", key: "phase1-delivered", state: "met" }],
  conclusion: "buy",
  tier: "scout-1",
  tranche: 1,
  ratio: "0.10",
  valid_until: "2027-01-19",
  chase_cap: "3.77",
};
// E1b 第二轮（l3）G2-g7-03：E1c 的变异要落在锁定用例实际请求的那条路上——rules:scout-buy 请求的是 rules-scout@with-v13。
// 变异版的 rules.decide 保留任务名登记（场景照常放行、job_runs 记一条），跳过本轮决策逻辑；同一份 rules-scout 预置里多一条买入决策（fixture）。
// mutant.mode：skip = 变异（不写决策）；decide = 正例对照（由任务名写同一条决策）。mutant.preseed：rules-scout 的预置里是否多那条决策。
const mutant: { mode: "skip" | "decide"; preseed: boolean } = { mode: "skip", preseed: false };
vi.mock("@/features/rules/jobs", () => ({
  jobs: [
    {
      name: "rules.decide",
      module: "rules",
      due: () => false,
      run: async (ctx: import("@/lib/runner/types").JobContext) => {
        if (mutant.mode === "decide") {
          const { insertRow: insert } = await import("@/lib/debug/seed");
          const { id: _id, ...row } = DECISION;
          await ctx.db((q) => insert(q, "decisions", ctx.scope, row, "rules.decide"));
        }
        return { status: "ok" as const, details: { mutant: mutant.mode } };
      },
    },
  ],
}));
vi.mock("@/lib/debug/scenario", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/debug/scenario")>();
  const base = orig.loadScenario("rules-scout");
  // 反例：任务没跑（步骤不点名任务），结果已预置。
  const mutantScenario = { ...base, name: "e1c-preseeded", seed: { ...base.seed, decisions: [DECISION] }, steps: base.steps.map((s) => ({ ...s, jobs: [] })) };
  // 场景冒充任务的产物：预置行里自己写 produced_by。
  const forged = { ...mutantScenario, name: "e1c-forged", seed: { ...base.seed, decisions: [{ ...DECISION, produced_by: "rules.decide" }] } };
  // G2-g7-03：锁定用例请求的原场景 rules-scout（含 with-v13 变体）；mutant.preseed 时预置里多那条买入决策，其余不变。
  const original = (name: string) => (name === "rules-scout" && mutant.preseed ? { ...base, seed: { ...base.seed, decisions: [DECISION] } } : orig.loadScenario(name));
  return { ...orig, loadScenario: (name: string) => (name === "e1c-preseeded" ? mutantScenario : name === "e1c-forged" ? forged : original(name)) };
});

const { cleanupRun, readBack, registerRun, runScenario } = await import("@/lib/debug/run");
const { insertRow } = await import("@/lib/debug/seed");

beforeAll(async () => {
  // E1b 第二轮（l3）G2-g6-01：只装引导迁移再装兼容表；prices 的正式迁移进了 db/migrations 之后，全部迁移的库里已有同名表。
  tdb = await createBootstrapTestDb("test", { extraMigrations: [priceReadingsCompatSql("test")] });
}, 120_000);
afterAll(() => tdb.close());

/** rules.spec.ts#decisionOn 的同一组判断：当天恰好一条决策、produced_by 是 rules.decide、规则版本 rules.v1。返回不满足的那一条。 */
function decisionOnProblems(rows: Array<Record<string, unknown>>, date: string): string[] {
  const day = (v: unknown) => String(v ?? "").slice(0, 10);
  const hit = rows.filter((d) => day(d.decision_date) === date);
  if (hit.length !== 1) return [`当天决策 ${hit.length} 条`];
  const out: string[] = [];
  if (hit[0]?.produced_by !== "rules.decide") out.push(`produced_by=${String(hit[0]?.produced_by)}`);
  if (hit[0]?.rule_version !== "rules.v1") out.push(`rule_version=${String(hit[0]?.rule_version)}`);
  return out;
}

describe("E1c 第三种反例：任务没跑、结果已预置（G-g7-06）", () => {
  it("G-g7-06 绑定的锁定断言就是 rules:scout-buy 经 decisionOn 核对的 produced_by", () => {
    const spec = readFileSync("e2e/acceptance/rules.spec.ts", "utf8");
    const helper = spec.slice(spec.indexOf("async function decisionOn"), spec.indexOf("const result ="));
    expect(helper).toContain("filter((d) => day(d.decision_date) === date)");
    expect(helper).toContain("toHaveLength(1)");
    expect(helper).toContain('expect(d.produced_by).toBe("rules.decide");');
    expect(helper).toContain('expect(d.rule_version).toBe("rules.v1");');
    const block = spec.slice(spec.indexOf('test("rules:scout-buy '), spec.indexOf('test("rules:confirm-buy '));
    expect(block).toContain('decisionOn(withV13, "2027-01-05")');
  });
  it("G-g7-06 反例：预置的买入决策读回是 fixture，decisionOn 的 produced_by 断言失败", async () => {
    const scope = "e2e-e1c-preseeded";
    await registerRun(scope);
    await runScenario({ scope, scenario: "e1c-preseeded" });
    const back = await readBack(scope);
    expect(back.tables.job_runs).toEqual([]);
    expect(decisionOnProblems(back.tables.decisions ?? [], "2027-01-05")).toEqual(["produced_by=fixture"]);
    await cleanupRun(scope);
  });
  it("G-g7-06 场景不能把预置行的 produced_by 写成任务名（拒绝，不灌种子）", async () => {
    const scope = "e2e-e1c-forged";
    await registerRun(scope);
    await expect(runScenario({ scope, scenario: "e1c-forged" })).rejects.toThrow(/场景不能自己写 scope 或 produced_by/);
    await cleanupRun(scope);
  });
  it("G-g7-06 正例对照：同一条决策由 rules.decide 写入时，这组判断通过", async () => {
    const scope = "e2e-e1c-positive";
    await registerRun(scope);
    const { id: _named, ...row } = DECISION;
    expect(_named).toBe("@decision-preseeded");
    await tdb.as("test_worker", (q) => insertRow(q, "decisions", scope, row, "rules.decide"), { viewer: "system" });
    expect(decisionOnProblems((await readBack(scope)).tables.decisions ?? [], "2027-01-05")).toEqual([]);
    await cleanupRun(scope);
  });
});

describe("E1c 第三种反例落在锁定用例实际请求的场景上（G2-g7-03）", () => {
  const jobRuns = (rows: Array<Record<string, unknown>> | undefined) => (rows ?? []).map((r) => `${String(r.job)}:${String(r.status)}`);
  it("G2-g7-03 rules:scout-buy 请求的是 rules-scout@with-v13，场景只点名 rules.decide", () => {
    const spec = readFileSync("e2e/acceptance/rules.spec.ts", "utf8");
    const block = spec.slice(spec.indexOf('test("rules:scout-buy '), spec.indexOf('test("rules:confirm-buy '));
    expect(block).toContain('withV13.scenario("rules-scout", { variant: "with-v13" })');
    const scenario = JSON.parse(readFileSync("e2e/fixtures/scenarios/rules-scout.json", "utf8")) as { steps: Array<{ jobs: string[] }>; seed: Record<string, unknown> };
    expect(scenario.steps.map((st) => st.jobs)).toEqual([["rules.decide"]]);
    // 锁定场景本身不预置决策：当天的决策只能由任务写。
    expect(scenario.seed.decisions).toBeUndefined();
  });
  it("G2-g7-03 变异：rules.decide 照常登记、照跑，跳过决策逻辑；预置的一条决策读回是 fixture，decisionOn 的 produced_by 断言失败", async () => {
    Object.assign(mutant, { mode: "skip", preseed: true });
    const scope = "e2e-e1c-scout-mutant";
    await registerRun(scope);
    await runScenario({ scope, scenario: "rules-scout", variant: "with-v13" });
    const back = await readBack(scope);
    expect(jobRuns(back.tables.job_runs)).toEqual(["rules.decide:ok"]);
    expect(decisionOnProblems(back.tables.decisions ?? [], "2027-01-05")).toEqual(["produced_by=fixture"]);
    await cleanupRun(scope);
  });
  it("G2-g7-03 正例对照：同一请求、不预置，由 rules.decide 写那条决策，decisionOn 的判断通过", async () => {
    Object.assign(mutant, { mode: "decide", preseed: false });
    const scope = "e2e-e1c-scout-positive";
    await registerRun(scope);
    await runScenario({ scope, scenario: "rules-scout", variant: "with-v13" });
    const back = await readBack(scope);
    expect(jobRuns(back.tables.job_runs)).toEqual(["rules.decide:ok"]);
    expect(decisionOnProblems(back.tables.decisions ?? [], "2027-01-05")).toEqual([]);
    await cleanupRun(scope);
    Object.assign(mutant, { mode: "skip", preseed: false });
  });
});
