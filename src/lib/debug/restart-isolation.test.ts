import { Worker } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import { RunClosedError } from "@/lib/auth/session";
import { DatabaseUnavailableError } from "@/lib/db/types";
import { DebugRequestError } from "./errors";
import { ScenarioError } from "./scenario";

// E1b 收尾补修（chk3 G3-c-02）：runInWorker 与工作线程之间的消息协议，用一个真的 node:worker_threads 线程核对
// （线程里的代码是内联的替身，不是打包后的 restart-worker.ts：vitest 里起不了打包后的入口）。
vi.mock("@/lib/db/admin", () => ({ withWorkerTransaction: async () => { throw new Error("no db in this test"); }, workerConnectionUrl: () => undefined }));
const { fromWire, runInWorker, toWire } = await import("./restart-isolation");

const input = { scope: "e2e-iso-1", scenario: "synthetic", steps: ["restart"] };
const inline = (code: string) => (data: unknown) => new Worker(code, { eval: true, workerData: data });

describe("runInWorker：新线程里跑、经一条消息拿结果", () => {
  it("线程回 ok：拿到结果，线程号大于 0（不是主线程），入参原样传进线程", async () => {
    const r = await runInWorker(input, inline(`
      const { parentPort, workerData, threadId } = require("node:worker_threads");
      parentPort.postMessage({ ok: true, result: { scope: workerData.scope, scenario: workerData.scenario, refs: {}, cycles: workerData.steps.map((s) => ({ cycleId: "x:" + s, jobs: [] })), instance: { thread: threadId, calls: 1 } } });
      setInterval(() => {}, 1000);`));
    expect(r.scope).toBe("e2e-iso-1");
    expect(r.cycles.map((c) => c.cycleId)).toEqual(["x:restart"]);
    expect(r.instance.thread).toBeGreaterThan(0);
  });
  it("线程回错误分类：还原成路由认得的错误", async () => {
    const send = (error: unknown) => runInWorker(input, inline(`require("node:worker_threads").parentPort.postMessage({ ok: false, error: ${JSON.stringify(error)} });`));
    await expect(send({ kind: "debug", status: 400, message: "no-such-step" })).rejects.toBeInstanceOf(DebugRequestError);
    await expect(send({ kind: "scenario", message: "bad" })).rejects.toBeInstanceOf(ScenarioError);
    await expect(send({ kind: "run-closed" })).rejects.toBeInstanceOf(RunClosedError);
    await expect(send({ kind: "database", failure: "quota" })).rejects.toMatchObject({ kind: "quota" });
    await expect(send({ kind: "internal" })).rejects.toThrow("isolated-step-failed");
  });
  it("线程抛错、没回消息就退出：都算失败", async () => {
    await expect(runInWorker(input, inline(`throw new Error("boom")`))).rejects.toThrow("isolated-step-crashed");
    await expect(runInWorker(input, inline(`process.exit(0)`))).rejects.toThrow("isolated-step-no-result");
  });
  it("toWire / fromWire：只带分类和安全简因，未知异常不带原文", () => {
    expect(toWire(new DebugRequestError(409, "run-not-active"))).toEqual({ kind: "debug", status: 409, message: "run-not-active" });
    expect(toWire(new DatabaseUnavailableError("unreachable"))).toEqual({ kind: "database", failure: "unreachable" });
    expect(toWire(new Error("otp=111111"))).toEqual({ kind: "internal" });
    expect(fromWire({ kind: "debug", status: 404, message: "x" })).toMatchObject({ status: 404, message: "x" });
  });
});
