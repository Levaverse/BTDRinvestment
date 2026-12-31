import { vi } from "vitest";
import type { runScenario } from "@/lib/debug/run";

// 场景步骤的重启选项（E1b 第二轮 G2-g5-03）在单元测试里的执行：按顺序跑点名的几步；遇到 restart: true 的那一步，先 vi.resetModules()
// 再重新导入调试入口（连带 runner、各板块的 jobs.ts 和它们的模块变量），等于换了一个新进程——数据库（测试里 vi.mock 的后台连接）和
// 已登记的运行范围照旧，进程内存里的计数、缓存一概不带过去。只在 vitest 里用（plan 3.3 的单元测试）；部署上的调试入口起不了新进程。
// 板块的单元测试用它证明"重启后不丢"的状态确实在库里：例如 notify:fallback 的跨事件失败计数（plan 4.7）。

type Input = Omit<Parameters<typeof runScenario>[0], "step">;
type Report = Awaited<ReturnType<typeof runScenario>>;

export async function runStepsWithRestart(input: Input, steps: string[]): Promise<Array<{ step: string; restarted: boolean; report: Report }>> {
  const { applyVariant, loadScenario } = await import("@/lib/debug/scenario");
  const scenario = applyVariant(loadScenario(String(input.scenario)), typeof input.variant === "string" ? input.variant : undefined);
  let entry = await import("@/lib/debug/run");
  const out: Array<{ step: string; restarted: boolean; report: Report }> = [];
  for (const name of steps) {
    const step = scenario.steps.find((s) => s.name === name);
    if (!step) throw new Error(`no-such-step:${name}`);
    const restarted = step.restart === true;
    if (restarted) {
      vi.resetModules();
      entry = await import("@/lib/debug/run");
    }
    out.push({ step: name, restarted, report: await entry.runScenario({ ...input, step: name }) });
  }
  return out;
}

/**
 * E1b 收尾补修（chk3 G3-c-02）：调试入口 runScenarioRequest 的 isolated 在单元测试里的替身。部署上 restart 起的那一段在新的
 * 工作线程里跑（src/lib/debug/restart-isolation.ts#runInWorker）；vitest 里起不了打包后的工作线程，这里 vi.resetModules() 后
 * 重新导入调试入口再跑那一段，模块内存同样从头开始，数据库（vi.mock 的后台连接）与已登记的范围照旧。
 */
export const freshModuleIsolation = async (input: Parameters<typeof runScenario>[0] & { steps: string[] }): Promise<Report> => {
  vi.resetModules();
  const entry = await import("@/lib/debug/run");
  return entry.runScenario(input);
};
