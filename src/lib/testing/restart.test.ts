import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "./pglite";
import { runStepsWithRestart } from "./restart";

// 场景步骤的重启选项（E1b 第二轮 l3，G2-g5-03）：notify:fallback 的 restart 原来只是一次普通的 runScenario 调用，进程和模块内存都沿用，
// 把失败次数只放在进程内存里的实现也能过"重启后计数不丢"。这里用两个合成任务对照：一个只在模块变量里计数，一个按库里的 job_runs 计数。
// 普通调用下两者看不出差别（缺口）；经 runStepsWithRestart 跑 restart: true 的那一步，模块变量的计数从头开始、库里的计数接着数。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));
// 合成任务放在 notify 板块的 jobs.ts 位置上：只放模块变量的计数（./restart-memory.ts，普通模块，重新导入就从 0 开始），以及按库计数的对照。
// vi.mock 的工厂结果不随 vi.resetModules 重建，所以模块变量不能放在这个工厂的闭包里，要放在任务运行时才导入的普通模块里。
vi.mock("@/features/notify/jobs", () => {
  return {
    jobs: [
      {
        name: "notify.memory-counter",
        module: "notify",
        due: () => false,
        run: async () => {
          const { bump } = await import("@/lib/testing/restart-memory");
          return { status: "ok" as const, details: { count: bump() } };
        },
      },
      {
        name: "notify.persisted-counter",
        module: "notify",
        due: () => false,
        run: async (ctx: JobContext) => {
          const n = await ctx.db(async (q) => Number((await q.query<{ n: string }>("select count(*)::text as n from job_runs where scope = $1 and job = 'notify.persisted-counter' and status = 'ok'", [ctx.scope])).rows[0]?.n));
          return { status: "ok" as const, details: { count: n + 1 } };
        },
      },
    ],
  };
});
vi.mock("@/lib/debug/scenario", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/debug/scenario")>();
  const jobs = ["notify.memory-counter", "notify.persisted-counter"];
  const synthetic = orig.ScenarioSchema.parse({
    name: "synthetic-restart",
    label: "重启选项",
    module: "foundation",
    clock: "2027-01-05T15:00:00Z",
    seed: {},
    steps: [
      { name: "s1", jobs },
      { name: "again", clock: "~clock+1h", jobs },
      { name: "restart", clock: "~clock+2h", jobs, restart: true },
    ],
  });
  return { ...orig, loadScenario: (name: string) => (name === "synthetic-restart" ? { ...synthetic, clock: "2027-01-05T15:00:00Z" } : orig.loadScenario(name)) };
});

const { readBack, registerRun, runScenario } = await import("@/lib/debug/run");
const { loadScenario } = await import("@/lib/debug/scenario");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

const STEPS = ["s1", "again", "restart"];
/** 每一步、每个计数任务记下的 count（按步骤顺序）。 */
async function counts(scope: string): Promise<Record<string, number[]>> {
  const rows = (await readBack(scope)).tables.job_runs ?? [];
  const out: Record<string, number[]> = {};
  for (const step of STEPS) {
    for (const r of rows.filter((x) => String(x.cycle_id).startsWith(`synthetic-restart:${step}:`))) {
      (out[String(r.job)] ??= []).push(Number((r.details as { count?: number }).count));
    }
  }
  return out;
}

describe("场景步骤的重启选项（G2-g5-03）", () => {
  it("G2-g5-03 场景格式保留 restart: true（原来会被当作未知键丢掉）", () => {
    expect(loadScenario("synthetic-restart").steps.map((s) => s.restart ?? false)).toEqual([false, false, true]);
  });
  it("G2-g5-03 缺口：普通的 runScenario 逐步调用沿用模块内存，只放内存的计数在 restart 步照样接着数", async () => {
    const scope = "e2e-restart-plain";
    await registerRun(scope);
    for (const step of STEPS) await runScenario({ scope, scenario: "synthetic-restart", step });
    const c = await counts(scope);
    expect(c["notify.persisted-counter"]).toEqual([1, 2, 3]);
    const mem = c["notify.memory-counter"] ?? [];
    expect(mem).toHaveLength(3);
    expect(mem[2]).toBe((mem[0] ?? 0) + 2);
  });
  it("G2-g5-03 runStepsWithRestart：restart 步换了新模块，只放内存的计数从 1 开始（对照实现会在这里露馅），库里的计数接着数", async () => {
    const scope = "e2e-restart-fresh";
    await registerRun(scope);
    const ran = await runStepsWithRestart({ scope, scenario: "synthetic-restart" }, STEPS);
    expect(ran.map((r) => [r.step, r.restarted])).toEqual([["s1", false], ["again", false], ["restart", true]]);
    const c = await counts(scope);
    expect(c["notify.persisted-counter"]).toEqual([1, 2, 3]);
    const mem = c["notify.memory-counter"] ?? [];
    expect(mem[1]).toBe((mem[0] ?? 0) + 1);
    expect(mem[2]).toBe(1);
    // 同一个范围、同一个库：重启后读回的还是这次运行登记的范围。
    expect((await readBack(scope)).status).toBe("active");
  });
  it("G2-g5-03 点名的步骤不存在时抛错，不跑任何一步", async () => {
    const scope = "e2e-restart-missing";
    await registerRun(scope);
    await expect(runStepsWithRestart({ scope, scenario: "synthetic-restart" }, ["nope"])).rejects.toThrow("no-such-step:nope");
    expect((await readBack(scope)).tables.job_runs).toEqual([]);
  });
  it("G2-g5-03 notify:fallback 的锁定场景与用例：restart 步跑自检与心跳；场景标上 restart: true（E1b 第二轮收尾追加），别的步都没标", () => {
    const s = JSON.parse(readFileSync("e2e/fixtures/scenarios/notify-fallback.json", "utf8")) as { steps: Array<{ name: string; jobs: string[]; restart?: boolean }> };
    expect(s.steps.find((x) => x.name === "restart")?.jobs).toEqual(["foundation.self-check", "notify.heartbeat"]);
    expect(s.steps.filter((x) => x.restart === true).map((x) => x.name)).toEqual(["restart"]);
    // 经场景格式读进来不丢这个键（原来 z.object 会把未知键删掉）。
    expect(loadScenario("notify-fallback").steps.find((x) => x.name === "restart")?.restart).toBe(true);
  });
});
