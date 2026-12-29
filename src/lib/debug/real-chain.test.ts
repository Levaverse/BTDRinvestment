import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { realChainLookup, realChainRecords, realChainScope } from "./real-chain";

// a4 审计 F14：manual-test 的 /debug 读回要绑定这次真实运行和它的范围，不混读共享库里 Mock 跑出来的记录。
let db: TestDb;
async function record(scope: string, runId: string, kind: "external" | "failure", edgar: "real" | "mock") {
  const job = kind === "external" ? "foundation.edgar-sample" : "foundation.edgar-failure";
  await db.as("test_migrator", async (q) => {
    await q.query("insert into real_chain_records (scope, produced_by, run_id, kind, external_ref, status, reason) values ($1, $2, $3, $4, $5, $6, $7)", [
      scope, job, runId, kind, kind === "external" ? `acc-${runId}` : null, kind === "external" ? "ok" : "failed", kind === "external" ? null : "not-found",
    ]);
    await q.query("insert into job_runs (scope, produced_by, cycle_id, job, status, details) values ($1, 'foundation.run-cycle', $2, $3, 'ok', $4::jsonb)", [scope, `c-${runId}`, job, JSON.stringify({ edgar })]);
  });
}
beforeAll(async () => {
  db = await createTestDb("test");
  await record(realChainScope("rc-1"), "rc-1", "external", "real");
  await record(realChainScope("rc-1-f"), "rc-1-f", "failure", "real");
  // 同一个运行编号，别的范围（例如自动测试用 Mock 跑出来的）：不能当成这次真实运行的证据。
  await record("e2e-other-run", "rc-1", "external", "mock");
  await record(realChainScope("rc-2"), "rc-2", "external", "mock");
}, 120_000);
afterAll(() => db.close());

describe("realChainRecords", () => {
  it("a4-F14 按运行编号读：只读这次运行范围里的真实记录（含故意失败那一条）", async () => {
    const rows = await db.as("test_worker", (q) => realChainRecords(q, "rc-1"), { viewer: "system" });
    expect(rows.map((r) => [r.run_id, r.kind, r.external_ref])).toEqual([["rc-1", "external", "acc-rc-1"], ["rc-1-f", "failure", null]]);
  });
  it("a4-F14 Mock 跑出来的记录不显示；编号不合格式返回空", async () => {
    expect(await db.as("test_worker", (q) => realChainRecords(q, "rc-2"), { viewer: "system" })).toEqual([]);
    expect(await db.as("test_worker", (q) => realChainRecords(q, "bad id;"), { viewer: "system" })).toEqual([]);
    const recent = await db.as("test_worker", (q) => realChainRecords(q, null), { viewer: "system" });
    expect(recent.map((r) => r.run_id).sort()).toEqual(["rc-1", "rc-1-f"]);
  });
  it("范围写法与 real-chain 适配器一致", () => {
    expect(realChainScope("Run_42.a")).toBe("e2e-run-42-a");
  });
});

// 地基返修收尾（a4 "需要别的线配合"第 1 条）：/api/debug/real-chain 的 op=lookup 同样绑定范围、只认真实记录。
describe("realChainLookup", () => {
  const look = (id: string, kind: string) => db.as("test_worker", (q) => realChainLookup(q, id, kind), { viewer: "system" });
  it("这次运行范围里的真实记录：找到，条数只算这个范围", async () => {
    expect(await look("rc-1", "external")).toMatchObject({ found: true, count: 1, status: "ok", jobs: 1 });
    expect(await look("rc-1-f", "failure")).toMatchObject({ found: true, count: 1, status: "failed", reason: "not-found" });
  });
  it("同一个编号只在别的范围有（e2e-other-run 里 Mock 跑的那条不算进 rc-1）；本范围是 Mock 跑的；编号不合格式：都找不到", async () => {
    const none = { found: false, count: 0, status: null, reason: null, bytes: null };
    expect(await look("rc-1", "failure")).toEqual(none);
    expect(await look("rc-2", "external")).toEqual(none);
    expect(await look("bad id;", "external")).toEqual(none);
  });
});
