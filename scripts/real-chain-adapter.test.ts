import { beforeAll, describe, expect, it } from "vitest";

// 适配器是给 .ai/bin/real-chain.mjs 加载的纯 JS 模块，没有类型声明：按路径动态导入，再标注用到的签名。
type Ctx = ReturnType<typeof ctx>;
type Adapter = {
  externalRoundtrip: (c: Ctx, a: { runId: string }) => Promise<{ ok: boolean; ref: string }>;
  triggerFailure: (c: FailCtx, a: { runId: string }) => Promise<{ id: string }>;
  readBack: (c: Ctx, a: { kind: string; id: string }) => Promise<{ found: boolean }>;
};
const ADAPTER = "./real-chain-adapter.mjs";
let adapter: Adapter;
beforeAll(async () => {
  adapter = (await import(/* @vite-ignore */ ADAPTER)) as Adapter;
});

// 最小真实链路适配器（审查返修 R1-F8/R2-F6、R2-F7）：Mock 的 EDGAR 让样板任务成功也不能算真实往返。
type Init = { method?: string; headers?: Record<string, string>; body?: string };
type Back = { edgar?: string; ref?: string | null; record?: boolean };
const RUN = "abc-123";

function ctx(back: Back) {
  const calls: string[] = [];
  return {
    calls,
    secret: async () => "token-for-test",
    request: async (path: string, init: Init = {}) => {
      calls.push(`${init.method ?? "GET"} ${path}`);
      const json = (status: number, body: unknown) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });
      if (init.method === "POST") {
        const body = JSON.parse(init.body ?? "{}") as { action: string };
        if (body.action === "register") return json(201, { ok: true });
        if (body.action === "run") return json(200, { cycles: [{ jobs: [{ job: "foundation.edgar-sample", status: "ok", reason: null }] }] });
      }
      if (path.startsWith("/api/debug/run?scope=")) {
        return json(200, {
          tables: {
            job_runs: [{ job: "foundation.edgar-sample", status: "ok", details: back.edgar ? { edgar: back.edgar } : {} }],
            real_chain_records: back.record === false ? [] : [{ run_id: RUN, kind: "external", status: "ok", external_ref: back.ref === undefined ? "0001899123-27-000004" : back.ref }],
          },
        });
      }
      return json(404, null);
    },
  };
}

describe("externalRoundtrip", () => {
  it("EDGAR 是 Mock 时不算真实往返（旧实现只看任务状态，返回 ok）", async () => {
    expect(await adapter.externalRoundtrip(ctx({ edgar: "mock" }), { runId: RUN })).toEqual({ ok: false, ref: RUN });
    expect(await adapter.externalRoundtrip(ctx({}), { runId: RUN })).toEqual({ ok: false, ref: RUN });
  });
  it("EDGAR 真实、这次运行写了带披露编号的记录：ok", async () => {
    const c = ctx({ edgar: "real" });
    expect(await adapter.externalRoundtrip(c, { runId: RUN })).toEqual({ ok: true, ref: RUN });
    expect(c.calls).toEqual(["POST /api/debug/run", "POST /api/debug/run", "GET /api/debug/run?scope=e2e-abc-123"]);
  });
  it("真实但没有记录、或记录没有披露编号：不算", async () => {
    expect((await adapter.externalRoundtrip(ctx({ edgar: "real", record: false }), { runId: RUN })).ok).toBe(false);
    expect((await adapter.externalRoundtrip(ctx({ edgar: "real", ref: null }), { runId: RUN })).ok).toBe(false);
  });
});

describe("readBack", () => {
  it("不适用：不开 Mock 会话（manual-test 用 Privy 登录），直接说明", async () => {
    const c = ctx({});
    await expect(adapter.readBack(c, { kind: "external", id: RUN })).rejects.toThrow(/不适用/);
    expect(c.calls).toEqual([]);
  });
});

// 第四次审查 F30：failure 一项交出编号前，要核对注册、任务结果，以及任务确实用了真实 EDGAR、记下了失败。
type FailBack = { register?: number; run?: number; job?: string; status?: string; edgar?: string; recorded?: string; record?: { status: string; reason: string } | null };
type FailCtx = ReturnType<typeof failCtx>;
function failCtx(b: FailBack = {}) {
  const calls: string[] = [];
  const id = `${RUN}-f`;
  return {
    calls,
    secret: async () => "token-for-test",
    request: async (path: string, init: Init = {}) => {
      calls.push(`${init.method ?? "GET"} ${path}`);
      const json = (status: number, body: unknown) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });
      if (init.method === "POST") {
        const body = JSON.parse(init.body ?? "{}") as { action: string; scenario?: string };
        if (body.action === "register") return json(b.register ?? 201, { ok: true });
        if (body.action === "run") return json(b.run ?? 200, { cycles: [{ jobs: [{ job: b.job ?? "foundation.edgar-failure", status: b.status ?? "ok", reason: null }] }] });
      }
      if (path.startsWith("/api/debug/run?scope=")) {
        const record = b.record === undefined ? { run_id: id, kind: "failure", status: "failed", reason: "http-404" } : b.record === null ? null : { run_id: id, kind: "failure", ...b.record };
        return json(200, {
          tables: {
            job_runs: [{ job: b.job ?? "foundation.edgar-failure", status: b.status ?? "ok", details: { edgar: b.edgar ?? "real", recorded: b.recorded ?? "failed" } }],
            real_chain_records: record ? [record] : [],
          },
        });
      }
      return json(404, null);
    },
  };
}

describe("triggerFailure", () => {
  it("真实 EDGAR、任务记下了失败、记录状态为失败并带原因：交出编号", async () => {
    const c = failCtx();
    expect(await adapter.triggerFailure(c, { runId: RUN })).toEqual({ id: `${RUN}-f` });
    expect(c.calls).toEqual(["POST /api/debug/run", "POST /api/debug/run", "GET /api/debug/run?scope=e2e-abc-123-f"]);
  });
  it("注册返回 500、运行返回 500：抛错，不交出编号（旧实现照样交出）", async () => {
    await expect(adapter.triggerFailure(failCtx({ register: 500 }), { runId: RUN })).rejects.toThrow(/register/);
    await expect(adapter.triggerFailure(failCtx({ run: 500 }), { runId: RUN })).rejects.toThrow(/run/);
  });
  it("EDGAR 是 Mock、任务没记下失败、任务名或状态不对、没有失败记录：都抛错", async () => {
    for (const b of [{ edgar: "mock" }, { recorded: "none" }, { job: "foundation.edgar-sample" }, { status: "failed" }, { record: null }, { record: { status: "ok", reason: "x" } }, { record: { status: "failed", reason: "" } }] as FailBack[]) {
      await expect(adapter.triggerFailure(failCtx(b), { runId: RUN }), JSON.stringify(b)).rejects.toThrow();
    }
  });
});
