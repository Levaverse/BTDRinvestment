import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { edgarFailure, edgarSample, jobsSample, noEgress, stateSample } from "./samples";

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
    // 全部样板都跑过（第四次审查 F30）：账本、状态、EDGAR 失败、漏跑、表读写、网页角色也在，跑成了记进 ran，抛错记进 errors。
    const touched = [...(r.details?.ran as string[]), ...Object.keys(r.details?.errors as object)];
    for (const name of ["edgarFailure", "ledgerSample", "stateSample", "jobsSample", "tablesRoundtrip", "webRoleProbe"]) expect(touched, name).toContain(name);
  });
});

describe("stateSample（W-03、W-22，第四次审查 F20、F29）", () => {
  // 和锁定场景 state.json 一样：时钟 16:00，两条恢复指令都在 15:50 提交，核验过的那条 15:55 核验。
  const clock = new Date("2027-01-05T16:00:00Z");
  const seed = async (s: string) =>
    db.as("test_migrator", async (q) => {
      const ins = (verified: boolean) =>
        q.query<{ id: string }>(
          "insert into commands (scope, produced_by, kind, submitted_at, verify_status, verified_at) values ($1, 'fixture', 'resume', $2, $3, $4) returning id",
          [s, "2027-01-05T15:50:00Z", verified ? "verified" : "pending", verified ? "2027-01-05T15:55:00Z" : null],
        );
      return { pending: (await ins(false)).rows[0]?.id ?? "", ok: (await ins(true)).rows[0]?.id ?? "" };
    });
  it("details 与锁定用例 foundation:state-transitions 一致；两段自检通过且不留残留", async () => {
    const s = "e2e-state-sample";
    const ids = await seed(s);
    const ctx = { ...ctxFor(s, { real: false }), now: clock, scenario: { name: "state", step: "main", data: { pendingResume: ids.pending, verifiedResume: ids.ok } } } as unknown as JobContext;
    const r = await stateSample(ctx);
    expect(r).toEqual({ status: "ok", details: { afterBuy: "buy", afterAll: "all", autoResume: "auto-cannot-resume", unverifiedResume: "resume-needs-verified-command", verifiedResume: "none" } });
    const rows = await db.as("test_migrator", async (q) => ({
      commands: (await q.query<{ id: string; kind: string; exec_status: string }>("select id, kind, exec_status from commands where scope = $1", [s])).rows,
      events: (await q.query<{ kind: string }>("select kind from state_events where scope = $1", [s])).rows.map((e) => e.kind).sort(),
    }));
    // 自检插入的过期恢复指令和暂停指令都在保存点里回滚了：只剩场景预置的两条。
    expect(rows.commands.map((c) => [c.id, c.exec_status]).sort()).toEqual([[ids.ok, "done"], [ids.pending, "pending"]].sort());
    expect(rows.events).toEqual(["pause", "pause", "resume"]);
  });
  it("没有场景给的指令编号（例如在 no-egress 里跑）：不抛错，恢复按找不到指令拒绝", async () => {
    const ctx = { ...ctxFor("e2e-state-bare", { real: false }), now: clock, scenario: { name: "x", step: "main", data: {} } } as unknown as JobContext;
    const r = await stateSample(ctx);
    expect(r.details).toMatchObject({ afterAll: "all", verifiedResume: "resume-needs-verified-command" });
  });
});
