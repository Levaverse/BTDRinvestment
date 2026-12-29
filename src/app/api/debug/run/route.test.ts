import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// plan 3.3"另有单元测试：生产环境下带正确令牌访问调试入口……仍是 404"（a4 审计 F15），直接调用路由本身（src/app/api/debug/run/route.ts）；
// 以及 500 只回安全简因、不回异常原文（a4 审计 F16）。后台事务换成一个总是失败、报错里带短动态码的替身。
const OTP = "1".repeat(6);
const calls: string[] = [];
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async () => {
    calls.push("worker");
    throw new Error(`otp=${OTP} token=short`);
  },
  workerConnectionUrl: () => undefined,
}));

const { DELETE, GET, POST } = await import("./route");
const TOKEN = "d".repeat(32);
const req = (path: string, init: RequestInit = {}) => new Request(`https://unit.invalid${path}`, { ...init, headers: { "x-debug-token": TOKEN, "content-type": "application/json", ...(init.headers ?? {}) } });

const saved = { ...process.env };
beforeEach(() => {
  calls.length = 0;
  process.env.DEBUG_TOKEN = TOKEN;
  process.env.MOCK_SESSION_SECRET = "m".repeat(32);
});
afterEach(() => {
  for (const k of ["VERCEL_ENV", "RUNNER_ENV", "DEBUG_TOKEN", "MOCK_SESSION_SECRET", "AUTH_ADAPTER"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("/api/debug/run 在生产环境", () => {
  it("a4-F15 生产环境带正确令牌：GET、POST、DELETE 都是 404，不碰数据库", async () => {
    process.env.VERCEL_ENV = "production";
    expect((await GET(req("/api/debug/run?scope=e2e-probe-1"))).status).toBe(404);
    expect((await GET(req("/api/debug/run?op=identity"))).status).toBe(404);
    expect((await POST(req("/api/debug/run", { method: "POST", body: JSON.stringify({ action: "register", scope: "e2e-probe-1" }) }))).status).toBe(404);
    expect((await POST(req("/api/debug/run", { method: "POST", body: JSON.stringify({ action: "session", scope: "e2e-probe-1", identity: "owner", debug: true }) }))).status).toBe(404);
    expect((await DELETE(req("/api/debug/run?scope=e2e-probe-1", { method: "DELETE" }))).status).toBe(404);
    expect(calls).toEqual([]);
  });
  it("a4-F15 生产 runner（RUNNER_ENV=production）同样 404", async () => {
    process.env.RUNNER_ENV = "production";
    expect((await GET(req("/api/debug/run?scope=e2e-probe-1"))).status).toBe(404);
  });
  it("预览带正确令牌能进到实现（对照：上面的 404 来自环境判断，不是令牌不对）", async () => {
    process.env.VERCEL_ENV = "preview";
    expect((await GET(req("/api/debug/run?scope=e2e-probe-1"))).status).toBe(500);
    expect(calls).toEqual(["worker"]);
  });
});

describe("/api/debug/run 的 500", () => {
  it("a4-F16 未预期的异常只回固定类别，不回原文（短动态码不出现在响应里）", async () => {
    process.env.VERCEL_ENV = "preview";
    for (const response of [
      await GET(req("/api/debug/run?scope=e2e-probe-1")),
      await POST(req("/api/debug/run", { method: "POST", body: JSON.stringify({ action: "register", scope: "e2e-probe-1" }) })),
      await DELETE(req("/api/debug/run?scope=e2e-probe-1", { method: "DELETE" })),
    ]) {
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).not.toContain(OTP);
      expect(body).not.toContain("token=");
      expect(JSON.parse(body)).toEqual({ error: "internal" });
    }
  });
});
