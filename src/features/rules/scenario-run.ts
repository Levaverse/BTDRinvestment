import type { Queryable } from "@/lib/db/types";
import type { TestDb } from "@/lib/testing/pglite";

// 测试用：在 PGlite 上经调试入口跑锁定场景，再按运行编号读回。只由本目录的 *.test.ts 引用。
export type Row = Record<string, unknown>;
export type Result = { tier: string; key: string; state: string; basis: string };

export const dayOf = (v: unknown) => String(v ?? "").slice(0, 10);
export const workerMock = (get: () => TestDb) => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    get().as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
});

let counter = 0;
export async function newRun(label: string) {
  const { readBack, registerRun } = await import("@/lib/debug/run");
  const { runScenarioRequest } = await import("@/lib/debug/restart-isolation");
  const { freshModuleIsolation } = await import("@/lib/testing/restart");
  counter += 1;
  const scope = `e2e-rules-${label.toLowerCase()}-${counter}`;
  await registerRun(scope);
  const rows = async (t: string) => ((await readBack(scope)).tables[t] ?? []) as Row[];
  return {
    scope,
    rows,
    refs: async () => (await readBack(scope)).refs,
    scenario: (name: string, opts: { step?: string; variant?: string } = {}) => runScenarioRequest({ scope, scenario: name, ...opts }, { isolated: freshModuleIsolation }),
    mine: async (t: string) => (await rows(t)).filter((r) => r.produced_by === "rules.decide"),
    jobs: async (job: string) => (await rows("job_runs")).filter((j) => j.job === job),
    decision: async (date: string) => {
      const found = (await rows("decisions")).filter((d) => dayOf(d.decision_date) === date);
      if (found.length !== 1) throw new Error(`${date} 有 ${found.length} 条决策：${JSON.stringify((await rows("job_runs")).map((j) => [j.job, j.status, j.reason]))}`);
      return found[0] as Row & { results: Result[]; red_flags: string[] };
    },
  };
}
export type RulesRun = Awaited<ReturnType<typeof newRun>>;

/** 一次跑完一个场景（可带变体）。 */
export async function play(scenario: string, variant?: string): Promise<RulesRun> {
  const run = await newRun(variant ?? scenario);
  await run.scenario(scenario, variant ? { variant } : {});
  return run;
}
export const find = (d: { results: Result[] }, tier: string, key: string) => d.results.find((x) => x.tier === tier && x.key === key);
