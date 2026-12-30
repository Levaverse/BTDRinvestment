import "server-only";
import { Worker } from "node:worker_threads";
import { RunClosedError } from "@/lib/auth/session";
import { DatabaseUnavailableError, type DbFailure } from "@/lib/db/types";
import { DebugRequestError } from "./errors";
import { runScenario, selectRun, type RunInput, type RunResult } from "./run";
import { ScenarioError } from "./scenario";

// 场景步骤的 restart: true 在部署上的执行（E1b 收尾补修，chk3 G3-c-02；plan 4.7"第 3 次失败后重启，计数不丢"）。
// 原来调试入口把 restart 步当普通步骤，在同一个函数实例里调 runScenario：热实例的模块变量会沿用，只放进程内存的计数也能过。
// 现在调试入口（/api/debug/run 与 /debug 的运行按钮）都经 runScenarioRequest：
//   - 先核对整个请求（selectRun：范围已登记、场景和步骤存在、任务都已交付），什么都不写；
//   - 按 restart: true 把要跑的步骤切成几段：第一个 restart 之前的照旧在当前执行单元里跑；每个 restart 步连同它后面
//     到下一个 restart 之前的步骤，在一个新的 node:worker_threads 工作线程里跑（新的 V8 隔离区、新的模块实例，
//     进程内存里的计数、缓存、单例一概带不过去）；数据库、已登记的运行范围、Mock 记录照旧（工作线程自己连库，环境变量同一份）；
//   - 工作线程里跑的那一段由 restart-worker.ts 调 runScenario（{ steps }），结果与错误经消息传回；收到结果后结束这个线程。
// 单元测试（vitest）里起不了打包后的工作线程（源码经 vite 转译、路径别名、PGlite 都在主线程），isolated 换成
// src/lib/testing/restart.ts#freshModuleIsolation（vi.resetModules 后重新导入，同样不带模块内存）；工作线程的消息与错误协议
// 另由 restart-isolation.test.ts 用一个真的工作线程核对。部署上的真实路径由锁定验收 foundation:run-scenario 与 notify:fallback
// 读回 instance.thread（大于 0）、instance.calls（等于 1）核对。

export type IsolatedRunner = (input: RunInput & { steps: string[] }) => Promise<RunResult>;

/** 按 restart: true 切段：restart 步开启新的一段，放进新的执行单元。 */
export function planSegments(steps: Array<{ name: string; restart?: boolean }>): Array<{ steps: string[]; isolated: boolean }> {
  const out: Array<{ steps: string[]; isolated: boolean }> = [];
  for (const s of steps) {
    const last = out.at(-1);
    if (s.restart === true || !last) out.push({ steps: [s.name], isolated: s.restart === true });
    else last.steps.push(s.name);
  }
  return out;
}

/** 调试入口的运行请求：没有 restart 步时与 runScenario 相同；有时按 planSegments 分段，restart 起的每段换新的执行单元。 */
export async function runScenarioRequest(input: RunInput, deps: { isolated?: IsolatedRunner } = {}): Promise<RunResult> {
  const { steps } = await selectRun(input);
  const segments = planSegments(steps);
  if (!segments.some((s) => s.isolated)) return runScenario(input);
  const isolated = deps.isolated ?? runInWorker;
  const base: RunInput = { scope: input.scope, scenario: input.scenario, variant: input.variant, attempt: input.attempt, data: input.data };
  const results: RunResult[] = [];
  const isolation: NonNullable<RunResult["isolation"]> = [];
  for (const seg of segments) {
    const r = seg.isolated ? await isolated({ ...base, steps: seg.steps }) : await runScenario({ ...base, steps: seg.steps });
    if (seg.isolated) isolation.push({ steps: seg.steps, instance: r.instance });
    results.push(r);
  }
  // 报告按步骤顺序合并；refs 取后面的覆盖前面的；instance 取第一段的执行单元（第一段就是 restart 时是那个工作线程）。
  const [first, ...rest] = results as [RunResult, ...RunResult[]];
  return rest.reduce<RunResult>((acc, r) => ({ ...acc, refs: { ...acc.refs, ...r.refs }, cycles: [...acc.cycles, ...r.cycles] }), { ...first, isolation });
}

// ── 工作线程的消息协议 ──
// 工作线程只回两种消息：{ ok: true, result } 或 { ok: false, error }。error 只带分类和安全简因（与路由的 fail 一致，不带异常原文）。
export type WireError =
  | { kind: "debug"; status: 400 | 404 | 409; message: string }
  | { kind: "scenario"; message: string }
  | { kind: "run-closed" }
  | { kind: "database"; failure: DbFailure }
  | { kind: "internal" };
export type WireMessage = { ok: true; result: RunResult } | { ok: false; error: WireError };

export function toWire(error: unknown): WireError {
  if (error instanceof DebugRequestError) return { kind: "debug", status: error.status, message: error.message };
  if (error instanceof ScenarioError) return { kind: "scenario", message: error.message };
  if (error instanceof RunClosedError) return { kind: "run-closed" };
  if (error instanceof DatabaseUnavailableError) return { kind: "database", failure: error.kind };
  return { kind: "internal" };
}

export function fromWire(e: WireError): Error {
  if (e.kind === "debug") return new DebugRequestError(e.status, e.message);
  if (e.kind === "scenario") return new ScenarioError(e.message);
  if (e.kind === "run-closed") return new RunClosedError();
  if (e.kind === "database") return new DatabaseUnavailableError(e.failure);
  return new Error("isolated-step-failed");
}

type Spawn = (input: RunInput & { steps: string[] }) => Worker;
// new Worker(new URL(...)) 要原样写在这里：Turbopack 认这个写法，把 restart-worker.ts 连同它的依赖打成单独的工作线程入口。
const spawnBundled: Spawn = (input) => new Worker(new URL("./restart-worker.ts", import.meta.url), { workerData: input });

/** 在一个新的工作线程里跑这一段，等它回一条消息；线程出错、没回消息就退出都算失败。收到结果后结束线程。 */
export function runInWorker(input: RunInput & { steps: string[] }, spawn: Spawn = spawnBundled): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    let settled = false;
    const worker = spawn(input);
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
      void worker.terminate();
    };
    worker.once("message", (m: WireMessage) => done(() => (m && m.ok === true ? resolve(m.result) : reject(fromWire(m && m.ok === false ? m.error : { kind: "internal" })))));
    worker.once("error", () => done(() => reject(new Error("isolated-step-crashed"))));
    worker.once("exit", () => done(() => reject(new Error("isolated-step-no-result"))));
  });
}
