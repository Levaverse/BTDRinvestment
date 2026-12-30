import { parentPort, workerData } from "node:worker_threads";
import { toWire, type WireMessage } from "./restart-isolation";
import { runScenario } from "./run";

// restart: true 那一段的工作线程入口（E1b 收尾补修，chk3 G3-c-02，见 restart-isolation.ts）。由 restart-isolation.ts#runInWorker 起，
// Turbopack 把它连同依赖打成单独的入口：这里的模块实例（runner、各板块的 jobs.ts 和它们的模块变量）都是新的。
// 只跑传进来的那几步，结果或错误分类经一条消息传回，不打印入参、不回异常原文。
async function main(): Promise<WireMessage> {
  try {
    return { ok: true, result: await runScenario(workerData as Parameters<typeof runScenario>[0]) };
  } catch (error) {
    return { ok: false, error: toWire(error) };
  }
}

void main().then((m) => parentPort?.postMessage(m));
