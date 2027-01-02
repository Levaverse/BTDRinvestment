import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// W-36 的拒绝次序（docs/wiring.md"网页写入的运行门禁"：身份之后、格式与业务判断之前；docs/decisions/console.md C14 F4）。
const h = vi.hoisted(() => ({ db: null as TestDb | null, scope: "", guard: "owner" as "owner" | 401 | 403 }));
vi.mock("@/lib/db/server", () => ({
  withWebTransaction: async <T,>(fn: (db: Queryable, ctx: unknown) => Promise<T>, options: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    h.db!.as("test_web", async (q) => {
      await options.prepare?.(q);
      return fn(q, {});
    }),
}));
vi.mock("@/lib/auth/session", async (original) => ({
  ...(await original<typeof import("@/lib/auth/session")>()),
  requireOwner: async () =>
    h.guard === "owner" ? { ok: true, value: { viewer: { userId: "mock-owner", scope: h.scope, via: "mock", debug: false }, role: "owner", follower: null } } : { ok: false, status: h.guard },
}));
const { POST } = await import("@/app/api/commands/route");

const JSON_TYPE = "application/json";
const post = async (body: string, type = JSON_TYPE) => {
  const res = await POST(new Request("http://localhost/api/commands", { method: "POST", headers: { "content-type": type }, body }));
  return [res.status, ((await res.json()) as { reason?: string }).reason];
};
const MALFORMED: Array<[string, string, string, number]> = [
  ["不是 JSON", "{", JSON_TYPE, 400],
  ["类型不对", "kind=pause", "text/plain", 400],
  ["缺动态码", JSON.stringify({ kind: "resume", target: null, payload: {} }), JSON_TYPE, 400],
  ["太大", "x".repeat(9000), JSON_TYPE, 413],
];
const PAUSE = JSON.stringify({ kind: "pause", target: null, payload: {} });

describe("POST /api/commands 的拒绝次序", () => {
  const written = (scope: string) => h.db!.as("test_worker", async (q) => (await q.query("select 1 from commands where scope = $1", [scope])).rows.length);
  beforeAll(async () => {
    h.db = await createTestDb("test");
    await h.db.as("test_worker", async (q) => {
      for (const s of ["active", "cleaning", "cleaned"]) await q.query("insert into e2e_runs (scope, produced_by, status) values ($1, 'foundation.debug', $2)", [`e2e-console-route-${s}`, s]);
    });
  }, 120_000);
  afterAll(() => h.db?.close());

  it("运行已关闭：正文对不对都是 409 run-not-active，什么都不写", async () => {
    h.guard = "owner";
    for (const s of ["cleaning", "cleaned"]) {
      h.scope = `e2e-console-route-${s}`;
      for (const [name, body, type] of [...MALFORMED, ["合法", PAUSE, JSON_TYPE] as const]) expect(await post(body, type), `${s} ${name}`).toEqual([409, "run-not-active"]);
      expect(await written(h.scope)).toBe(0);
    }
  });

  it("运行还开着：格式错的照旧 400、413，合法的 202；身份不对的先拒", async () => {
    h.scope = "e2e-console-route-active";
    for (const [name, body, type, status] of MALFORMED) expect((await post(body, type))[0], name).toBe(status);
    for (const denied of [401, 403] as const) {
      h.guard = denied;
      expect((await post("{"))[0]).toBe(denied);
    }
    h.guard = "owner";
    expect(await written(h.scope)).toBe(0);
    expect((await post(PAUSE))[0]).toBe(202);
    expect(await written(h.scope)).toBe(1);
  });
});
