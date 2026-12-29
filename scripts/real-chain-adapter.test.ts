import { beforeAll, describe, expect, it } from "vitest";

// 适配器是给 .ai/bin/real-chain.mjs 加载的纯 JS 模块，没有类型声明：按路径动态导入，再标注用到的签名。
type Ctx = ReturnType<typeof ctx>;
type Adapter = {
  externalRoundtrip: (c: Ctx, a: { runId: string }) => Promise<{ ok: boolean; ref: string }>;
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
