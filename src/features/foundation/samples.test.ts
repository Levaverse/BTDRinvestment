import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdapters, type MockSpec } from "@/lib/adapters";
import { fixedClock } from "@/lib/adapters/clock";
import { deepMerge, loadScenario, mergeMocks, resolveValues } from "@/lib/debug/scenario";
import { insertRow } from "@/lib/debug/seed";
import type { JobContext, JobResult, JsonValue } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { edgarFailure, edgarSample, jobsSample, moneyFields, noEgress, privySample, proposalSample, receiveSample, showcaseSample, stateSample, tablesReject } from "./samples";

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
  // 第 10 轮审查 F2：plan"最小真实链路"的 failure 是"请求一个不存在的文件编号"；合格的证据只有上游答复"没有这个文件"（HTTP 404）。
  // 超时、被拦截、限速、服务端错误、空正文、长度不符都说明没拿到上游对这个编号的答复，不能当演练通过（旧实现一律记 ok 并写 failed 记录）。
  it.each(["timeout", "http-403", "http-429", "http-500", "http-503", "blocked-page", "empty-body", "length-mismatch"])("请求没得到文件不存在的答复（%s）：任务记失败，不写失败记录，这个编号以前的记录也删掉", async (reason) => {
    const s = `e2e-edgar-not-missing-${reason}`;
    await db.as("test_migrator", (q) => q.query("insert into real_chain_records (scope, produced_by, run_id, kind, status, reason, record_count) values ($1, 'fixture', 'run-1', 'failure', 'failed', 'http-404', 1)", [s]));
    const r = await edgarFailure(ctxFor(s, { real: true, document: async () => ({ ok: false, reason }) }));
    expect(r).toMatchObject({ status: "failed", reason: "not-a-missing-file-response", details: { recorded: "none", observed: reason, edgar: "real" } });
    expect(await records(s)).toEqual([]);
  });
  it("请求本身抛错（网络错误、没配联系邮箱）：这个编号以前的失败记录在请求前已删掉，不留旧证据（第 10 轮审查 F2 举一反三）", async () => {
    const s = "e2e-edgar-throws";
    await db.as("test_migrator", (q) => q.query("insert into real_chain_records (scope, produced_by, run_id, kind, status, reason, record_count) values ($1, 'fixture', 'run-1', 'failure', 'failed', 'http-404', 1)", [s]));
    await expect(edgarFailure(ctxFor(s, { real: true, document: async () => Promise.reject(new Error("fetch failed")) }))).rejects.toThrow("fetch failed");
    expect(await records(s)).toEqual([]);
  });
});

describe("edgarSample", () => {
  it("上游有两条，这次只写一条记录：record_count 为 1；details 写明 EDGAR 是 Mock 还是真实", async () => {
    const s = "e2e-edgar-count";
    const filings = [{ accession: "0001899123-27-000004", form: "6-K" }, { accession: "0001899123-27-000003", form: "6-K" }];
    const r = await edgarSample({ ...ctxFor(s, { real: false, submissions: async () => ({ ok: true, value: { filings } }) }), now: new Date("2027-01-05T16:00:00Z"), adapters: { edgar: { real: false, submissions: async () => ({ ok: true, value: { filings } }) }, inbox: { real: false, fetchSince: async () => ({ ok: true, messages: [] }) } } } as unknown as JobContext);
    expect(r).toMatchObject({ status: "ok", details: { edgar: "mock", filingsSeen: 2, latestAccession: "0001899123-27-000004" } });
    expect(await records(s)).toEqual([{ kind: "external", status: "ok", reason: null, record_count: 1, external_ref: "0001899123-27-000004" }]);
    const real = await edgarSample({ ...ctxFor("e2e-edgar-real", { real: true }), now: new Date("2027-01-05T16:00:00Z"), adapters: { edgar: { real: true, submissions: async () => ({ ok: true, value: { filings } }) }, inbox: { real: false, fetchSince: async () => ({ ok: true, messages: [] }) } } } as unknown as JobContext);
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
    for (const name of ["edgarFailure", "ledgerSample", "stateSample", "jobsSample", "tablesRoundtrip", "webRoleProbe", "tablesReject", "proposalSample", "showcaseSample", "privySample"]) expect(touched, name).toContain(name);
  });
});

describe("stateSample（W-03、W-22，第四次审查 F20、F29）", () => {
  // 和锁定场景 state.json 一样：时钟 16:00，两条恢复指令都在 15:50 提交，核验过的那条 15:55 核验。
  const clock = new Date("2027-01-05T16:00:00Z");
  // 恢复指令带锁定场景里预置的暂停快照（地基修订 5）：样板两次暂停之后的状态必须正好等于它，否则 verifiedResume 会是 pause-changed。
  const snapshot = loadScenario("state").seed.commands?.find((c) => c.id === "@resume-ok")?.payload;
  const seed = async (s: string) =>
    db.as("test_migrator", async (q) => {
      const ins = (verified: boolean) =>
        q.query<{ id: string }>(
          "insert into commands (scope, produced_by, kind, submitted_at, payload, verify_status, verified_at) values ($1, 'fixture', 'resume', $2, $3::jsonb, $4, $5) returning id",
          [s, "2027-01-05T15:50:00Z", JSON.stringify(snapshot ?? {}), verified ? "verified" : "pending", verified ? "2027-01-05T15:55:00Z" : null],
        );
      return { pending: (await ins(false)).rows[0]?.id ?? "", ok: (await ins(true)).rows[0]?.id ?? "" };
    });
  it("details 与锁定用例 foundation:state-transitions 一致；两段自检通过且不留残留", async () => {
    const s = "e2e-state-sample";
    const ids = await seed(s);
    const ctx = { ...ctxFor(s, { real: false }), now: clock, scenario: { name: "state", step: "main", data: { pendingResume: ids.pending, verifiedResume: ids.ok } } } as unknown as JobContext;
    const r = await stateSample(ctx);
    expect(r).toEqual({
      status: "ok",
      details: {
        afterBuy: "buy", afterAll: "all", autoResume: "auto-cannot-resume", unverifiedResume: "resume-needs-verified-command", verifiedResume: "none",
        // 地基返修收尾（a5 F7、W-22）：hasPendingPause 读到的值也进 details，和锁定用例 foundation:state-transitions 追加的期望一致。
        pendingPause: { pendingCommand: { hasPendingPause: true, effectivePause: "all" }, databaseUnreadable: { hasPendingPause: true, effectivePause: "all" } },
      },
    });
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

// ---- 地基返修收尾（a5 F7、F8）：样板真的调用接线承诺的入口，并按锁定场景的种子和 Mock 实跑 ----
// 和 runScenario 一样：灌场景与这一步的种子，按场景合并 Mock 与 data，用固定时钟建 Mock 适配器，任务以后台角色跑。
async function runSample(name: string, stepName: string, sample: (ctx: JobContext) => Promise<JobResult>, scope: string): Promise<JobResult> {
  const s = loadScenario(name);
  const step = s.steps.find((x) => x.name === stepName);
  if (!step) throw new Error(`${name} 没有步骤 ${stepName}`);
  const refs: Record<string, string> = {};
  const clockIso = step.clock ? resolveValues(step.clock, { scope, clock: s.clock, refs }) : s.clock;
  const baseData = resolveValues(s.data, { scope, clock: s.clock, refs });
  const vctx = { scope, clock: s.clock, refs, data: baseData };
  await db.as("test_migrator", async (q) => {
    for (const seed of [resolveValues(s.seed, vctx), resolveValues(step.seed ?? {}, vctx)]) for (const [table, rows] of Object.entries(seed)) for (const r of rows) await insertRow(q, table, scope, r);
  });
  const mocks = mergeMocks(resolveValues(s.mocks, vctx), resolveValues(step.mocks ?? {}, vctx)) as MockSpec;
  const data = deepMerge(baseData, resolveValues(step.data ?? {}, vctx)) as Record<string, JsonValue>;
  const clock = fixedClock(clockIso);
  const adapters = createAdapters({ mocks, clock, env: { ...process.env, ADAPTER_MODE: "mock" } });
  const ctx = { scope, now: clock.now(), clock, adapters, scenario: { name, step: stepName, data }, db: (fn: Parameters<TestDb["as"]>[1]) => db.as("test_worker", fn, { viewer: "system" }) } as unknown as JobContext;
  return sample(ctx);
}

describe("W-16 EDGAR 样板读正文、被拦截的网页与收信（a5 F7）", () => {
  it("正文读到；被拦截返回的网页、要 JSON 却来了网页都算读取失败；收信只算 24 小时内的一封", async () => {
    const r = await runSample("edgar-sample", "main", edgarSample, "e2e-w16-edgar");
    expect(r.status).toBe("ok");
    expect(r.details).toMatchObject({ latestAccession: "0001899123-27-000004", edgar: "mock", inbox: 1, documents: { main: "read", blockedPage: "blocked-page", lengthMismatch: "length-mismatch", htmlIndex: "html-instead-of-json" } });
  });
  it("真实 EDGAR 只许 2 个请求：不做额外读取，只记 skipped-real", async () => {
    const calls: string[] = [];
    const filings = [{ accession: "0001899123-27-000004", form: "6-K", primaryDocument: "synthetic6k.htm" }];
    const edgar = { real: true, submissions: async () => (calls.push("submissions"), { ok: true, value: { filings } }), document: async () => (calls.push("document"), { ok: false, reason: "x" }), filingIndex: async () => (calls.push("index"), { ok: false, reason: "x" }) };
    const ctx = { ...ctxFor("e2e-w16-real", { real: true }), now: new Date("2027-01-05T16:00:00Z"), scenario: { name: "edgar-sample", step: "main", data: { edgarChecks: { blockedPage: { accession: "a", name: "b" } } } }, adapters: { edgar, inbox: { real: false, fetchSince: async () => ({ ok: true, messages: [] }) } } } as unknown as JobContext;
    const r = await edgarSample(ctx);
    expect(r.details).toMatchObject({ documents: "skipped-real", inbox: 0 });
    expect(calls).toEqual(["submissions"]);
  });
});

describe("W-25 收款样板读充值记录（a5 F7）", () => {
  it("字段齐全的一条计入；缺网络的一条按待核实", async () => {
    const r = await runSample("receive-sample", "main", receiveSample, "e2e-w25-receive");
    expect(r.details?.deposits).toEqual([{ id: "dep_0001", verdict: "credit", reason: null }, { id: "dep_0009", verdict: "review", reason: "missing-network" }]);
    expect((r.details?.compliant as { enabled: number[] }).enabled).toEqual([8453, 42161]);
  });
});

describe("W-34 Privy 样板（a5 F7）", () => {
  it("过期令牌拒绝；签名钱包没建好、只开了短信验证各自拒绝并写明原因；合格的可以批准", async () => {
    const r = await runSample("privy-sample", "sample", privySample, "e2e-w34-privy");
    expect(r).toEqual({ status: "ok", details: { tokens: { valid: "ok", expired: "expired" }, lookups: { approvable: "approvable", noSignerWallet: "no-signer-wallet", smsOnly: "sms-only" } } });
  });
});

describe("W-21 卖出建议样板（a5 F7）", () => {
  it("股数超过持仓被拒且不写入；按持仓能建；同一理由再建被拒，未处理的只有一条", async () => {
    const r = await runSample("sell-create", "sample", proposalSample, "e2e-w21-proposal");
    expect(r).toEqual({ status: "ok", details: { overHoldings: "exceeds-position", writtenAfterReject: 0, created: "open", duplicate: "duplicate-reason", openForReason: 1 } });
  });
  it("没有持仓的范围（no-egress 里）：不抛错，三次都按超过持仓拒绝", async () => {
    const r = await proposalSample({ ...ctxFor("e2e-w21-empty", { real: false }), now: new Date("2027-01-06T01:30:00Z"), scenario: { name: "x", step: "main", data: {} } } as unknown as JobContext);
    expect(r.details).toMatchObject({ overHoldings: "exceeds-position", created: "exceeds-position", openForReason: 0 });
  });
});

describe("W-32 展示投影样板（a5 F7）", () => {
  it("返回最新决策和条件，字段里没有金额、股数、地址；视图里也没有这些列；预置依据里的数字和地址不带出去", async () => {
    const r = await runSample("showcase", "sample", showcaseSample, "e2e-w32-showcase");
    expect(r.details).toMatchObject({ latest: { decisionDate: "2027-01-04", conclusion: "no-buy", ruleVersion: "rules.v1" }, conditions: 1, forbiddenFields: [], forbiddenColumns: [] });
    expect(JSON.stringify(r.details)).not.toContain("1,210.0");
    expect(JSON.stringify(r.details)).not.toContain("0x00000000000000000000000000000000000000b0");
  });
  it("判定口径真能抓到金额、股数、地址（对照）", () => {
    expect(moneyFields({ latest: { conclusion: "buy" }, conditions: [{ tier: "scout-1", amount: "1" }], owner: { signerAddress: "0x1", shares: "3" } }).forbidden).toEqual(["conditions.[].amount", "owner.shares", "owner.signerAddress"]);
    expect(moneyFields({ latest: { conclusion: "buy" }, conditions: [{ tier: "scout-1", key: "k", state: "met" }] }).forbidden).toEqual([]);
  });
});

describe("S-05 起的拒绝路径：tablesReject（a5 F8）", () => {
  it("每张地基表：范围不合规、写不存在的列都被数据库拒绝，没写进任何一行", async () => {
    const r = await runSample("tables-roundtrip", "main", tablesReject, "e2e-s05-reject");
    const rejections = r.details?.rejections as Record<string, string>;
    expect(Object.keys(rejections)).toHaveLength(38);
    expect(Object.entries(rejections).filter(([, v]) => v !== "rejected")).toEqual([]);
    expect(r.status).toBe("ok");
  });
  it("数据库竟然接受了不合契约的写入：记 accepted，任务失败（对照）", async () => {
    const lenient = { query: async () => ({ rows: [], rowCount: 1 }) };
    const ctx = { scope: "e2e-s05-lenient", scenario: { name: "x", step: "main", data: { rows: { disclosures: { id: "@x" } } } }, db: async (fn: (q: unknown) => Promise<unknown>) => fn(lenient) } as unknown as JobContext;
    // insertRow 先查列：假库没有列信息，范围那次在 insertRow 里就被拒；不存在的列那次假库照单全收。
    const r = await tablesReject(ctx);
    expect(r.status).toBe("failed");
    expect((r.details?.rejections as Record<string, string>).disclosures).toMatch(/^accepted:/);
  });
});

describe("no-egress 场景里，地基返修收尾改过和新增的样板都跑得通（foundation:no-egress 要求 errors 为空）", () => {
  it.each([
    ["edgarSample", edgarSample], ["receiveSample", receiveSample], ["privySample", privySample], ["tablesReject", tablesReject], ["proposalSample", proposalSample], ["showcaseSample", showcaseSample],
  ] as const)("%s", async (name, sample) => {
    const r = await runSample("no-egress", "main", sample, `e2e-noegress-${name.toLowerCase()}`);
    expect(r.status).toBe("ok");
  });
});

describe("tablesRoundtrip 失败时整笔回滚（E1b G-g7-04）", () => {
  // e2e_runs 的往返在派生范围 <运行>-rt 里做；常规清理按原范围跑、跳过 e2e_runs，收不回这条登记。
  // 读回不符、produced_by 不对、删不掉时，这一张表的写入要随事务回滚，再把失败结果记下来；之后用合格的合成行复跑照常成功。
  const rowsIn = (table: string, scope: string) => db.as("test_migrator", async (q) => (await q.query<{ id: string }>(`select id from ${table} where scope = $1`, [scope])).rows);
  const ctxWith = (scope: string, rows: Record<string, Record<string, JsonValue>>) =>
    ({ ...ctxFor(scope, { real: false }), scenario: { name: "tables-roundtrip", step: "main", data: { rows } } }) as unknown as JobContext;
  it("G-g7-04 e2e_runs 读回不符：任务失败、写明哪一列，派生范围没有残留登记；复跑合格的行成功", async () => {
    const { tablesRoundtrip } = await import("./samples");
    const s = "e2e-g7-04-rt";
    // created_at 写成不是 ISO 的时刻：数据库照收，读回是完整的 ISO 时刻，比对判为不符。
    const bad = await tablesRoundtrip(ctxWith(s, { e2e_runs: { id: "00000000-0000-4000-8000-0000000007a4", status: "active", created_at: "2027-01-05 16:00:00+00" } }));
    expect(bad).toMatchObject({ status: "failed", reason: "roundtrip-mismatch", details: { e2e_runs: "mismatch:created_at" } });
    expect(await rowsIn("e2e_runs", `${s}-rt`)).toEqual([]);
    const good = await tablesRoundtrip(ctxWith(s, { e2e_runs: { id: "00000000-0000-4000-8000-0000000007a5", status: "active" } }));
    expect(good).toMatchObject({ status: "ok", details: { e2e_runs: "ok" } });
    expect(await rowsIn("e2e_runs", `${s}-rt`)).toEqual([]);
  });
  it("G-g7-04 举一反三：别的表读回不符也不留行（原来留在本运行范围里，靠清理收）", async () => {
    const { tablesRoundtrip } = await import("./samples");
    const s = "e2e-g7-04-other";
    const bad = await tablesRoundtrip(ctxWith(s, { scan_receipts: { id: "00000000-0000-4000-8000-0000000007a6", scanned_at: "2027-01-05 16:00:00+00", complete: true } }));
    expect(bad).toMatchObject({ status: "failed", details: { scan_receipts: "mismatch:scanned_at" } });
    expect(await rowsIn("scan_receipts", s)).toEqual([]);
  });
});
