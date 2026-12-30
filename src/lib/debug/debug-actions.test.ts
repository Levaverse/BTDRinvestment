import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// S-84（E1b 第二轮 l3，G2-g7-01）：/debug 页的服务端动作 src/app/debug/actions.ts 的运行证明。原来 foundation:run-scenario 只点运行按钮、
// foundation:debug-guard 只看页面和调试 API，server-contract.test.ts 对 S-84 只核对登记文字；这里在 PGlite 上实跑两个动作：
// 有"可看调试页"标记的 Mock 会话按会话范围清理（读回 cleaned、业务表为空、另一个运行还在）、按会话范围登记并跑场景（表单里的范围不算）；
// 没有会话、会话没有调试标记、生产环境都走 notFound（Next 回 404），数据库没有写入。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));
// notFound、redirect 在 Next 里都是抛出去由框架接住的；这里换成可辨认的错误。
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  },
}));
let cookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "btdr_session" && cookie !== undefined ? { name, value: cookie } : undefined) }),
}));

const saved = { ...process.env };
Object.assign(process.env, { VERCEL_ENV: "preview", AUTH_ADAPTER: "mock", MOCK_SESSION_SECRET: "fixture-debug-actions-secret-".padEnd(40, "x") });
delete process.env.RUNNER_ENV;

const { cleanupAction, runScenarioAction } = await import("@/app/debug/actions");
const { readBack, registerRun, runScenario } = await import("./run");
const { mockSessionValue } = await import("@/lib/auth/session");
const { MOCK_USERS } = await import("@/lib/auth/identities");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(async () => {
  await tdb.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});
afterEach(() => {
  cookie = undefined;
  process.env.VERCEL_ENV = "preview";
});

const session = (scope: string, debug: boolean) => {
  cookie = mockSessionValue(MOCK_USERS.owner, scope, debug);
};
const totalRuns = async () => Number((await tdb.as("test_migrator", (q) => q.query<{ n: string }>("select count(*)::text as n from e2e_runs"))).rows[0]?.n);
const runs = async (scope: string) => (await tdb.as("test_migrator", (q) => q.query<{ status: string }>("select status from e2e_runs where scope = $1", [scope]))).rows;
const nonEmpty = (tables: Record<string, unknown[]>) => Object.entries(tables).filter(([, rows]) => rows.length > 0).map(([t]) => t);
const seeded = async (scope: string) => {
  await registerRun(scope);
  await runScenario({ scope, scenario: "disclosure-6k" });
  expect(nonEmpty((await readBack(scope)).tables)).toEqual(["disclosure_documents", "disclosures"]);
};
type Denial = readonly [label: string, setup: (scope: string) => void];
const DENIALS: Denial[] = [
  ["没有会话", () => undefined],
  ["会话没有调试标记（口令留空或填错）", (s) => session(s, false)],
  [
    "生产环境（会话带调试标记）",
    (s) => {
      session(s, true);
      process.env.VERCEL_ENV = "production";
    },
  ],
];
const denials = DENIALS.map(([label, setup], i) => [label, setup, i] as const);
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

describe("S-84 /debug 的清理动作（G2-g7-01）", () => {
  it("G2-g7-01 有调试标记的会话：按会话范围清理，读回 cleaned、业务表为空，另一个运行还在；重定向带 note=cleaned", async () => {
    const mine = "e2e-debug-action-clean";
    const other = "e2e-debug-action-other";
    await seeded(mine);
    await seeded(other);
    session(mine, true);
    await expect(cleanupAction()).rejects.toThrow("NEXT_REDIRECT /debug?note=cleaned");
    const back = await readBack(mine);
    expect(back.status).toBe("cleaned");
    expect(nonEmpty(back.tables)).toEqual([]);
    const kept = await readBack(other);
    expect(kept.status).toBe("active");
    expect(nonEmpty(kept.tables)).toEqual(["disclosure_documents", "disclosures"]);
  });
  it.each(denials)("G2-g7-01 %s：404，运行和数据原样", async (_label, setup, i) => {
    const scope = `e2e-debug-action-deny-${i}`;
    await seeded(scope);
    setup(scope);
    await expect(cleanupAction()).rejects.toThrow("NEXT_NOT_FOUND");
    process.env.VERCEL_ENV = "preview";
    const back = await readBack(scope);
    expect(back.status).toBe("active");
    expect(nonEmpty(back.tables)).toEqual(["disclosure_documents", "disclosures"]);
  });
});

describe("S-84 /debug 的运行动作（G2-g7-01 举一反三）", () => {
  it("G2-g7-01 有调试标记的会话：按会话范围登记并灌种，表单里另写的范围不算；重定向带 note=ran", async () => {
    const mine = "e2e-debug-action-run";
    const forged = "e2e-debug-action-forged";
    session(mine, true);
    await expect(runScenarioAction(form({ scenario: "disclosure-6k", scope: forged }))).rejects.toThrow("NEXT_REDIRECT /debug?note=ran");
    expect(await runs(mine)).toEqual([{ status: "active" }]);
    expect(nonEmpty((await readBack(mine)).tables)).toEqual(["disclosure_documents", "disclosures"]);
    expect(await runs(forged)).toEqual([]);
  });
  it("G2-g7-01 场景被拒时 note 只写 DebugRequestError 的简因", async () => {
    session("e2e-debug-action-bad", true);
    await expect(runScenarioAction(form({ scenario: "no-such-scenario" }))).rejects.toThrow(/^NEXT_REDIRECT \/debug\?note=(?!run-failed)/);
  });
  it.each(denials)("G2-g7-01 %s：404，不登记运行、不写数据", async (_label, setup, i) => {
    const scope = `e2e-debug-action-run-deny-${i}`;
    const before = await totalRuns();
    setup(scope);
    await expect(runScenarioAction(form({ scenario: "disclosure-6k", scope }))).rejects.toThrow("NEXT_NOT_FOUND");
    expect(await runs(scope)).toEqual([]);
    expect(await totalRuns()).toBe(before);
  });
});
