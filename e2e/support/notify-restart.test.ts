import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import type { TestDb } from "@/lib/testing/pglite";

// E1b 收尾补修（chk3 G3-c-02）：notify:fallback 的重启证明不再靠查字符串的门禁。notify 交付（delivered/notify.json 为 true）后，
// 这组用例在 verify 里真的跑真实的 notify 任务（src/features/notify/jobs.ts 登记的那一套）和锁定场景 notify-fallback：
// 经调试入口同一个请求路径（restart-isolation.ts#runScenarioRequest）逐步请求 s1、s2、restart、s4、s5，restart 步换新的执行单元
// （单元测试里是 freshModuleIsolation：vi.resetModules 后重新导入，进程内存一概不带过去），断言与锁定用例 notify:fallback 一致：
// 第 3 次失败后重启，跨事件的失败计数仍生效（restart 步自检成功、但不发心跳），成功投递之后的下一轮恢复心跳。
// 只放进程内存的计数在这里露馅：restart 步计数从 0 开始，会发出心跳。这份文件在受保护路径（e2e/support/），板块改不了它。
const delivered = (JSON.parse(readFileSync(join(process.cwd(), "e2e/acceptance/delivered/notify.json"), "utf8")) as { delivered?: unknown }).delivered === true;

let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));

describe("notify:fallback 真实任务的重启证明（chk3 G3-c-02）", () => {
  it("锁定场景的形状与这组用例的假定一致：五步依次是 s1、s2、restart、s4、s5，只有 restart 标了 restart: true", async () => {
    const { loadScenario } = await import("@/lib/debug/scenario");
    const steps = loadScenario("notify-fallback").steps;
    expect(steps.map((s) => s.name)).toEqual(["s1", "s2", "restart", "s4", "s5"]);
    expect(steps.filter((s) => s.restart === true).map((s) => s.name)).toEqual(["restart"]);
  });

  describe.runIf(delivered)("notify 已交付：经调试入口逐步跑 notify-fallback，restart 步换新的执行单元", () => {
    beforeAll(async () => {
      const { createTestDb } = await import("@/lib/testing/pglite");
      tdb = await createTestDb("test");
    }, 120_000);
    afterAll(() => tdb?.close());

    it("s1 一次心跳；s2 不发；restart 自检成功、不发心跳（计数没丢）；s4 只发还没用满的；s5 恢复心跳", async () => {
      const { readBack, registerRun } = await import("@/lib/debug/run");
      const { runScenarioRequest } = await import("@/lib/debug/restart-isolation");
      const { freshModuleIsolation } = await import("@/lib/testing/restart");
      const scope = "e2e-notify-restart";
      await registerRun(scope);
      const step = (name: string) => runScenarioRequest({ scope, scenario: "notify-fallback", step: name }, { isolated: freshModuleIsolation });
      const read = async () => readBack(scope);
      const beatsIn = async (name: string) => (await read()).mockLog
        .filter((s) => (s as { step: string }).step.endsWith(`:${name}`))
        .flatMap((s) => (s as { requests: Array<{ adapter: string; key: string }> }).requests)
        .filter((q) => q.adapter === "heartbeat" && q.key === "GET heartbeat ok");
      const attemptsBy = async (): Promise<Record<string, string[]>> => {
        const t = (await read()).tables;
        const keyOf = new Map((t.notifications ?? []).map((x) => [String(x.id), String(x.event_key)]));
        const out: Record<string, string[]> = {};
        const rows = (t.delivery_attempts ?? []).filter((a) => a.produced_by === "notify.deliver" && a.outcome !== "started");
        for (const a of rows.sort((x, y) => Number(x.attempt) - Number(y.attempt))) (out[keyOf.get(String(a.notification_id)) ?? "?"] ??= []).push(String(a.outcome));
        return out;
      };
      const jobIn = async (name: string, job: string) => ((await read()).tables.job_runs ?? []).filter((j) => j.job === job && String(j.cycle_id).split(":")[1] === name);

      expect((await step("s1")).isolation).toBeUndefined();
      expect(await beatsIn("s1")).toHaveLength(1);
      expect(await attemptsBy()).toEqual({ e1: ["failed"], e2: ["unknown"], e3: ["failed"] });
      await step("s2");
      expect(await beatsIn("s2")).toEqual([]);
      expect(await attemptsBy()).toEqual({ e1: ["failed", "failed"], e2: ["unknown", "failed"], e3: ["failed", "failed"], e4: ["failed"] });

      const restarted = await step("restart");
      expect(restarted.isolation?.map((x) => x.steps)).toEqual([["restart"]]);
      expect(restarted.isolation?.[0]?.instance.calls).toBe(1);
      expect((await jobIn("restart", "foundation.self-check")).map((j) => j.status)).toEqual(["ok"]);
      expect(await beatsIn("restart")).toEqual([]);

      await step("s4");
      expect(await attemptsBy()).toEqual({ e1: ["failed", "failed"], e2: ["unknown", "failed"], e3: ["failed", "failed"], e4: ["failed", "sent"], e5: ["sent"] });
      await step("s5");
      expect((await jobIn("s5", "foundation.self-check")).map((j) => j.status)).toEqual(["ok"]);
      expect(await beatsIn("s5")).toHaveLength(1);
    }, 120_000);
  });
});
