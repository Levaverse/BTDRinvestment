import { afterAll, beforeAll, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// 把锁定验收 e2e/acceptance/trading.spec.ts 原样放进 PGlite 里跑（与 follow 同一个办法：后台事务换成测试库，外部服务全是 Mock）。
// 断言一字不改，只换掉夹具：页面请求直接调接口的处理函数（登录 Cookie 放在内存里）。两个视口、真实数据库上的那一遍仍由 e2e 跑。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));
vi.mock("@/lib/db/server", () => ({
  withWebTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_web", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
}));
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined) }) }));
vi.mock("@playwright/test", async () => ({ expect: (await import("vitest")).expect }));
vi.mock("../../../e2e/support/delivered", () => ({ skipUnlessDelivered: () => undefined }));
vi.mock("../../../e2e/support/fixtures", async () => {
  const vitest = await import("vitest");
  const { Run } = await import("../../../e2e/support/run");
  const debug = await import("@/lib/debug/run");
  const reply = (status: number, body: unknown) => ({ status: () => status, json: async () => body, text: async () => JSON.stringify(body) });
  const routes: Record<string, () => Promise<{ POST: (request: Request) => Promise<Response> }>> = {
    "/api/debug/run": () => import("@/app/api/debug/run/route"),
    "/api/follow/claims": () => import("@/app/api/follow/claims/route"),
    "/api/follow/redemptions": () => import("@/app/api/follow/redemptions/route"),
    "/api/commands": () => import("@/app/api/commands/route"),
  };
  const page = {
    context: () => ({ clearCookies: async () => jar.clear() }),
    request: {
      post: async (url: string, opts: { data: Record<string, unknown>; headers?: Record<string, string> }) => {
        // 登记与跑场景直接调函数；登录和业务入口走接口。
        if (url === "/api/debug/run" && opts.data.action !== "session") {
          const { action, ...input } = opts.data;
          if (action === "register") return reply(201, await debug.registerRun(input.scope));
          return reply(200, await debug.runScenario(input as unknown as Parameters<typeof debug.runScenario>[0]));
        }
        const res = await (await routes[url]!()).POST(
          new Request(`http://127.0.0.1${url}`, { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1", ...opts.headers }, body: JSON.stringify(opts.data) }),
        );
        for (const cookie of res.headers.getSetCookie()) {
          const [name, value] = cookie.split(";")[0]!.split("=");
          jar.set(name!, value!);
        }
        const text = await res.text();
        return { status: () => res.status, json: async () => JSON.parse(text) as unknown, text: async () => text };
      },
      get: async (url: string) => {
        const q = new URL(url, "http://local").searchParams;
        return reply(200, await debug.readBack(q.get("scope"), { table: q.get("table") }));
      },
    },
  };
  let seq = 0;
  const test = (title: string, body: (fixtures: { run: InstanceType<typeof Run>; page: typeof page }) => Promise<void>) =>
    vitest.it(title, async () => {
      const run = new Run(page as never, `e2e-trading-${++seq}`);
      await run.register();
      await body({ run, page });
    }, 240_000);
  return { test, expect: vitest.expect };
});

vi.stubEnv("DEBUG_TOKEN", "unit-test-debug-token-0123456789abcdef");
vi.stubEnv("MOCK_SESSION_SECRET", "unit-test-mock-session-secret-0123456789");
vi.stubEnv("ADAPTER_MODE", "mock");
vi.stubEnv("AUTH_ADAPTER", "mock");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 180_000);
afterAll(() => tdb.close());

// 锁定用例在导入时登记。
await import("../../../e2e/acceptance/trading.spec");
