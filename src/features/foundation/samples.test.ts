import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { edgarFailure, edgarSample } from "./samples";

// EDGAR 样板（审查返修 R2-F8、R2-F9、R1-F8）：只在 PGlite 上跑，EDGAR 用桩。
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());

type Edgar = { real: boolean; submissions?: () => Promise<unknown>; document?: () => Promise<unknown> };
const ctxFor = (scope: string, edgar: Edgar) =>
  ({ scope, scenario: { name: "x", step: "main", data: { runId: "run-1" } }, adapters: { edgar }, db: (fn: Parameters<TestDb["as"]>[1]) => db.as("test_worker", fn, { viewer: "system" }) }) as unknown as JobContext;
const records = (scope: string) => db.as("test_migrator", async (q) => (await q.query<Record<string, unknown>>("select kind, status, reason, record_count, external_ref from real_chain_records where scope = $1", [scope])).rows);

describe("edgarFailure", () => {
  it("请求竟然成功：任务记失败，不写合格的失败记录（旧实现记成功并写 failed 记录）", async () => {
    const s = "e2e-edgar-unexpected";
    const r = await edgarFailure(ctxFor(s, { real: false, document: async () => ({ ok: true, value: { text: "x" } }) }));
    expect(r).toMatchObject({ status: "failed", reason: "unexpected-success" });
    expect(await records(s)).toEqual([]);
  });
  it("请求失败：记失败和简短原因", async () => {
    const s = "e2e-edgar-failed";
    const r = await edgarFailure(ctxFor(s, { real: false, document: async () => ({ ok: false, reason: "http-404" }) }));
    expect(r.status).toBe("ok");
    expect(await records(s)).toEqual([{ kind: "failure", status: "failed", reason: "http-404", record_count: 1, external_ref: null }]);
  });
});

describe("edgarSample", () => {
  it("上游有两条，这次只写一条记录：record_count 为 1；details 写明 EDGAR 是 Mock 还是真实", async () => {
    const s = "e2e-edgar-count";
    const filings = [{ accession: "0001899123-27-000004", form: "6-K" }, { accession: "0001899123-27-000003", form: "6-K" }];
    const r = await edgarSample(ctxFor(s, { real: false, submissions: async () => ({ ok: true, value: { filings } }) }));
    expect(r).toMatchObject({ status: "ok", details: { edgar: "mock", filingsSeen: 2, latestAccession: "0001899123-27-000004" } });
    expect(await records(s)).toEqual([{ kind: "external", status: "ok", reason: null, record_count: 1, external_ref: "0001899123-27-000004" }]);
    const real = await edgarSample(ctxFor("e2e-edgar-real", { real: true, submissions: async () => ({ ok: true, value: { filings } }) }));
    expect(real.details).toMatchObject({ edgar: "real" });
  });
});
