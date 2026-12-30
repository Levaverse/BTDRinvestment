import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";

// plan 3.3"另有单元测试：生产环境下……Mock 登录仍是 404"（a4 审计 F15）：直接调用登录页的 Mock 登录动作。
// 另核对点名的运行已清理时不登记账号、不发会话（a4 审计 F10）。数据库换成按语句回答的替身。
const cookieSets: string[] = [];
const sql: string[] = [];
let runStatus: string | null = null;
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: (name: string) => cookieSets.push(name), delete: () => undefined, get: () => undefined }) }));
vi.mock("@/lib/db/server", () => ({
  withWebTransaction: async <T,>(fn: (db: Queryable) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) => {
    const db: Queryable = {
      query: async <R,>(text: string) => {
        sql.push(text.trim().split(/\s+/).slice(0, 2).join(" "));
        if (text.includes("from e2e_runs")) return { rows: (runStatus ? [{ status: runStatus }] : []) as R[], rowCount: runStatus ? 1 : 0 };
        // R1-F20：登记前核对事务隔离级别；计数与新增合成一条带条件的插入，名额没满时返回插入的那一行。
        if (text.includes("transaction_isolation")) return { rows: [{ level: "read committed" }] as R[], rowCount: 1 };
        if (text.startsWith("insert into privy_accounts")) return { rows: [{ inserted: 1 }] as R[], rowCount: 1 };
        if (text.includes("count(*)")) return { rows: [{ n: "0" }] as R[], rowCount: 1 };
        return { rows: [] as R[], rowCount: 0 };
      },
    };
    if (opts.prepare) await opts.prepare(db);
    return fn(db);
  },
}));

const { mockLogin } = await import("./actions");
const TOKEN = "d".repeat(32);
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const saved = { ...process.env };
beforeEach(() => {
  cookieSets.length = 0;
  sql.length = 0;
  runStatus = null;
  process.env.DEBUG_TOKEN = TOKEN;
  process.env.MOCK_SESSION_SECRET = "m".repeat(32);
  process.env.AUTH_ADAPTER = "mock";
});
afterEach(() => {
  for (const k of ["VERCEL_ENV", "RUNNER_ENV", "DEBUG_TOKEN", "MOCK_SESSION_SECRET", "AUTH_ADAPTER"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("Mock 登录（mockLogin）", () => {
  it("a4-F15 生产环境：调试口令正确、Mock 变量都设了也是 404，不写 Cookie、不碰数据库", async () => {
    process.env.VERCEL_ENV = "production";
    await expect(mockLogin(form({ identity: "owner", debugToken: TOKEN, run: "e2e-probe-1" }))).rejects.toThrow("NEXT_NOT_FOUND");
    expect(cookieSets).toEqual([]);
    expect(sql).toEqual([]);
  });
  it("预览照常登录（对照）", async () => {
    process.env.VERCEL_ENV = "preview";
    await expect(mockLogin(form({ identity: "owner", debugToken: TOKEN, run: "e2e-probe-1" }))).rejects.toThrow("NEXT_REDIRECT /");
    expect(cookieSets).toEqual(["btdr_session"]);
  });
  it("a4-F10 点名的运行已清理：404，不登记账号、不发会话", async () => {
    process.env.VERCEL_ENV = "preview";
    for (const status of ["cleaning", "cleaned"]) {
      runStatus = status;
      sql.length = 0;
      await expect(mockLogin(form({ identity: "owner", run: "e2e-probe-1" }))).rejects.toThrow("NEXT_NOT_FOUND");
      expect(cookieSets).toEqual([]);
      expect(sql.filter((s) => s.startsWith("insert"))).toEqual([]);
    }
  });
});
