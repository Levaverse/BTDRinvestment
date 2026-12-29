import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { edgarFailure, edgarSample, jobsSample, noEgress } from "./samples";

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

describe("jobsSample（W-19，审查返修 R1-F17/R2-F19）", () => {
  it("应跑停在 pending 的、连记录都没有的都判为漏跑，这一轮不健康", async () => {
    const s = "e2e-jobs-missed";
    const cycleId = "jobs-missed:main:2027-01-05T15:00:00.000Z:1";
    await db.as("test_migrator", (q) => q.query("insert into job_runs (scope, produced_by, cycle_id, job, expected, status) values ($1, 'fixture', $2, 'prices.daily', true, 'pending'), ($1, 'fixture', $2, 'foundation.jobs-sample', true, 'pending')", [s, cycleId]));
    const ctx = { ...ctxFor(s, { real: false }), cycleId, scenario: { name: "jobs-missed", step: "main", data: { cycleId, expected: ["prices.daily", "rules.decide"] } } } as unknown as JobContext;
    const r = await jobsSample(ctx);
    expect(r).toEqual({ status: "ok", details: { cycleId, runs: [{ job: "prices.daily", status: "missed", reason: null }, { job: "rules.decide", status: "missed", reason: "no-record" }], healthy: false } });
  });
});

describe("noEgress（W-18，第三次审查 F13）", () => {
  it("邮件和心跳两个渠道都走一遍；样板抛错记进 errors、不算 ran、任务记失败", async () => {
    const sent: string[] = [];
    const outcomes = ["sent", "failed", "unknown"] as const;
    const pings: string[] = [];
    const adapters = {
      mailer: { real: false, send: async (m: { subject: string }) => ({ outcome: outcomes[sent.push(m.subject) - 1] ?? "sent", detail: "x" }) },
      heartbeat: { real: false, ping: async (kind: string) => (pings.push(kind), { delivered: kind === "ok", reason: null }) },
      llm: { extract: async () => ({ ok: false, reason: "format" }) },
    };
    const ctx = { scope: "e2e-no-egress", now: new Date("2027-01-05T16:00:00Z"), adapters, scenario: { name: "x", step: "main", data: {} }, db: async () => { throw new Error("mock failure"); } } as unknown as JobContext;
    const r = await noEgress(ctx);
    expect(sent).toHaveLength(3);
    expect(pings).toEqual(["ok", "fail"]);
    expect(r.status).toBe("failed");
    expect(r.details).toMatchObject({ mailer: ["sent", "failed", "unknown"], heartbeat: { ok: true, fail: false } });
    expect(r.details?.ran).toEqual(expect.arrayContaining(["mailer", "heartbeat", "codex-mock"]));
    expect(r.details?.ran).not.toContain("selfCheck");
    expect(Object.keys(r.details?.errors as object)).toContain("selfCheck");
  });
});
