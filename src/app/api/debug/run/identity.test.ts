import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 调试接口 GET 一侧的服务端契约（docs/wiring.md S-81 到 S-83，E1b G-g1-08、G-g4-12、G-g5-07、G-g7-01）与 Mock 会话的 followerB（S-02，G-g2-08），
// 直接调用路由本身。网页、后台两条事务换成替身：只回 current_user，记下是不是只读事务。
const PASSWORD = "pw-should-not-leak";
const seen: Array<{ purpose: string; readOnly: boolean }> = [];
const fakeDb = (role: string) => ({
  query: async (sql: string) => {
    if (/current_user/.test(sql)) return { rows: [{ r: role }], rowCount: 1 };
    if (/count\(\*\)/.test(sql)) return { rows: [{ n: "0" }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  },
});
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: unknown) => Promise<T>, opts: { readOnly?: boolean } = {}) => {
    seen.push({ purpose: "worker", readOnly: opts.readOnly === true });
    return fn(fakeDb("test_worker"));
  },
  workerConnectionUrl: (env: Record<string, string | undefined> = process.env) => env.WORKER_DATABASE_URL,
}));
vi.mock("@/lib/db/server", () => ({
  withWebTransaction: async <T,>(fn: (db: unknown) => Promise<T>, opts: { readOnly?: boolean } = {}) => {
    seen.push({ purpose: "web", readOnly: opts.readOnly === true });
    return fn(fakeDb("test_web"));
  },
}));
// 会话动作只关心身份是否被收下：范围核对与账号上限换成替身，签名照真实实现。
vi.mock("@/lib/debug/run", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/debug/run")>()), ensureRegistered: async (s: string) => s }));
vi.mock("@/lib/auth/session", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/auth/session")>()), admitAccount: async () => true }));

const { GET, POST } = await import("./route");
const TOKEN = "d".repeat(32);
const req = (path: string, headers: Record<string, string> = { "x-debug-token": TOKEN }, init: RequestInit = {}) =>
  new Request(`https://unit.invalid${path}`, { ...init, headers: { "content-type": "application/json", ...headers } });

const KEYS = ["VERCEL_ENV", "RUNNER_ENV", "DEBUG_TOKEN", "MOCK_SESSION_SECRET", "AUTH_ADAPTER", "DATABASE_URL", "WORKER_DATABASE_URL", "PREVIEW_SCHEMA_MODE"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  seen.length = 0;
  process.env.VERCEL_ENV = "preview";
  process.env.DEBUG_TOKEN = TOKEN;
  process.env.MOCK_SESSION_SECRET = "m".repeat(32);
  process.env.AUTH_ADAPTER = "mock";
  process.env.DATABASE_URL = `postgres://test_web:${PASSWORD}@ep-shared-2-pooler.example.tech/db`;
  process.env.WORKER_DATABASE_URL = `postgres://test_worker:${PASSWORD}@ep-shared-2-pooler.example.tech/db`;
  delete process.env.PREVIEW_SCHEMA_MODE;
  delete process.env.RUNNER_ENV;
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("S-81 GET /api/debug/run?op=identity", () => {
  it("G-g1-08 令牌对：200，只有网页、后台两条连接的角色与项目四项；两条都是只读事务；不回连接串和口令", async () => {
    const r = await GET(req("/api/debug/run?op=identity"));
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(JSON.parse(text)).toEqual({ databaseRole: "test_web", databaseProject: "ep-shared-2", workerRole: "test_worker", workerProject: "ep-shared-2" });
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain("postgres://");
    expect(seen).toEqual([{ purpose: "web", readOnly: true }, { purpose: "worker", readOnly: true }]);
  });
  it.each([
    ["没带令牌", {}],
    ["令牌不对", { "x-debug-token": "x".repeat(32) }],
  ] as Array<[string, Record<string, string>]>)("G-g5-07 %s：404，不碰数据库", async (_label, headers) => {
    expect((await GET(req("/api/debug/run?op=identity", headers))).status).toBe(404);
    expect((await GET(req("/api/debug/run?op=live-counts", headers))).status).toBe(404);
    expect((await GET(req("/api/debug/run?scope=e2e-probe-1", headers))).status).toBe(404);
    expect(seen).toEqual([]);
  });
  it("G-g7-01 生产环境令牌正确也是 404（三种 GET 都是）", async () => {
    process.env.VERCEL_ENV = "production";
    for (const path of ["/api/debug/run?op=identity", "/api/debug/run?op=live-counts", "/api/debug/run?scope=e2e-probe-1"]) expect((await GET(req(path))).status).toBe(404);
    expect(seen).toEqual([]);
  });
});

describe("S-82 GET /api/debug/run?scope=…", () => {
  it.each(["live", "prod", ""])("G-g4-12 范围不是 e2e-（%j）：400 scope-not-allowed，不碰数据库", async (scope) => {
    const r = await GET(req(`/api/debug/run?scope=${scope}`));
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "scope-not-allowed" });
    expect(seen).toEqual([]);
  });
  it("G-g4-12 e2e- 但没登记：400 run-not-registered", async () => {
    const r = await GET(req("/api/debug/run?scope=e2e-never-registered"));
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "run-not-registered" });
  });
});

describe("S-83 GET /api/debug/run?op=live-counts", () => {
  it("G-g7-01 只回四张表的 live 行数", async () => {
    const r = await GET(req("/api/debug/run?op=live-counts"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ job_runs: 0, e2e_runs: 0, commands: 0, real_chain_records: 0 });
  });
});

describe("S-02 调试接口的 Mock 会话收 followerB", () => {
  it("G-g2-08 followerB 拿到签名 Cookie；不认识的身份 400", async () => {
    const post = (identity: string) => POST(req("/api/debug/run", { "x-debug-token": TOKEN }, { method: "POST", body: JSON.stringify({ action: "session", scope: "e2e-g2-08", identity }) }));
    const ok = await post("followerB");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toMatch(/^btdr_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    expect((await post("followerC")).status).toBe(400);
  });
});
