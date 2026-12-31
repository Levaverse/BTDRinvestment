import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import type { TestDb } from "@/lib/testing/pglite";

// notify 的锁定场景（e2e/fixtures/scenarios/notify-*.json）经调试入口同一个请求路径在 PGlite 上跑一遍，
// 按 e2e/acceptance/notify.spec.ts 的断言核对（全量浏览器验收由 CI 跑）。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));

type Row = Record<string, unknown>;
type Mail = { to: string; subject: string; events?: string[] };
type LogStep = { step: string; mail: Mail[]; requests: Array<{ adapter: string; key: string }> };

let counter = 0;
async function newRun(label: string) {
  const { readBack, registerRun } = await import("@/lib/debug/run");
  const { runScenarioRequest } = await import("@/lib/debug/restart-isolation");
  const { freshModuleIsolation } = await import("@/lib/testing/restart");
  counter += 1;
  const scope = `e2e-notify-${label}-${counter}`;
  await registerRun(scope);
  const read = () => readBack(scope);
  return {
    scenario: (name: string, opts: { step?: string; variant?: string } = {}) => runScenarioRequest({ scope, scenario: name, ...opts }, { isolated: freshModuleIsolation }),
    rows: async (t: string) => ((await read()).tables[t] ?? []) as Row[],
    log: async () => (await read()).mockLog as LogStep[],
    mails: async () => ((await read()).mockLog as LogStep[]).flatMap((s) => s.mail),
    mailsIn: async (step: string) => ((await read()).mockLog as LogStep[]).filter((s) => s.step.endsWith(`:${step}`)).flatMap((s) => s.mail),
    beatsIn: async (step: string) => ((await read()).mockLog as LogStep[]).filter((s) => s.step.endsWith(`:${step}`)).flatMap((s) => s.requests).filter((q) => q.adapter === "heartbeat" && q.key === "GET heartbeat ok"),
    job: async (job: string) => ((await read()).tables.job_runs ?? []).filter((j) => j.job === job) as Row[],
  };
}

describe("notify 锁定场景（PGlite）", () => {
  beforeAll(async () => {
    const { createTestDb } = await import("@/lib/testing/pglite");
    tdb = await createTestDb("test");
  }, 120_000);
  afterAll(() => tdb?.close());

  it("notify:once 只发一次；发送后、记录前中断两次，总共两封，第二封注明可能重复", async () => {
    const run = await newRun("once");
    await run.scenario("notify-once");
    expect(await run.mails()).toHaveLength(1);
    expect((await run.rows("notifications"))[0]).toMatchObject({ status: "sent" });
    expect((await run.rows("delivery_attempts")).filter((a) => a.produced_by === "notify.deliver" && a.outcome === "sent")).toHaveLength(1);
    const crashed = await newRun("once-crash");
    await crashed.scenario("notify-once", { variant: "crash-after-send" });
    const sent = await crashed.mails();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.subject).toContain("可能重复");
    expect(sent[0]?.subject).not.toContain("可能重复");
    expect((await crashed.rows("notifications"))[0]).toMatchObject({ status: "given_up" });
  }, 60_000);

  it("notify:merge-day 一般事项合成一封；成交、到账单独发；外人收件被拒", async () => {
    const run = await newRun("merge");
    await run.scenario("notify-merge-day", { step: "daytime" });
    const day = await run.mailsIn("daytime");
    expect(day).toHaveLength(2);
    expect(day.filter((m) => m.to === "follower_a@example.com").map((m) => m.events)).toEqual([["follower-1"]]);
    await run.scenario("notify-merge-day", { step: "digest" });
    const night = await run.mailsIn("digest");
    expect(night).toHaveLength(1);
    expect(night[0]?.to).not.toBe("follower_a@example.com");
    expect([...(night[0]?.events ?? [])].sort()).toEqual(["digest-1", "digest-2"]);
    const notes = await run.rows("notifications");
    expect(notes.find((x) => x.event_key === "bad-1")).toMatchObject({ status: "refused", status_reason: "recipient-not-allowed" });
    expect(notes.filter((x) => ["digest-1", "digest-2"].includes(String(x.event_key))).map((x) => x.status)).toEqual(["merged", "merged"]);
    expect(notes.filter((x) => x.recipient === "follower_a@example.com").map((x) => x.status)).toEqual(["sent"]);
  }, 60_000);

  it("notify:daily-budget 前 20 封照发，例外类照发，其余并进 21:30 汇总", async () => {
    const run = await newRun("budget");
    await run.scenario("notify-daily-budget", { step: "daytime" });
    expect(await run.mailsIn("daytime")).toHaveLength(24);
    const notes = await run.rows("notifications");
    for (const k of ["fill-c", "pause-a", "redeem-a", "payout-a"]) expect(notes.find((x) => x.event_key === k), k).toMatchObject({ status: "sent" });
    for (const k of ["other-a", "other-b"]) expect(notes.find((x) => x.event_key === k)?.status, k).not.toBe("sent");
    await run.scenario("notify-daily-budget", { step: "digest" });
    const digest = await run.mailsIn("digest");
    expect(digest).toHaveLength(1);
    expect([...(digest[0]?.events ?? [])].sort()).toEqual(["other-a", "other-b"]);
    const merged = (await run.rows("notifications")).filter((x) => ["other-a", "other-b"].includes(String(x.event_key)));
    expect(merged.map((x) => x.status)).toEqual(["merged", "merged"]);
  }, 60_000);

  it("notify:reminders 前 7 天每天、之后每周；稍后停 7 天；拒绝不提醒", async () => {
    const run = await newRun("rem");
    const count = async (r: Awaited<ReturnType<typeof newRun>>) => (await r.rows("notifications")).filter((x) => x.template === "reminder" && x.produced_by === "notify.reminders").length;
    const days = ["01-06", "01-07", "01-08", "01-09", "01-10", "01-11", "01-12"];
    for (const [i, d] of days.entries()) {
      await run.scenario("notify-reminders", { step: `d${d}` });
      expect(await count(run), d).toBe(i + 1);
    }
    for (const d of ["01-13", "01-14", "01-15", "01-16", "01-17", "01-18"]) await run.scenario("notify-reminders", { step: `d${d}` });
    expect(await count(run)).toBe(7);
    await run.scenario("notify-reminders", { step: "d01-19" });
    expect(await count(run)).toBe(8);
    await run.scenario("notify-reminders", { step: "d01-26" });
    expect(await count(run)).toBe(9);
    const later = await newRun("rem-later");
    for (const d of ["01-06", "01-09", "01-11"]) await later.scenario("notify-reminders-later", { step: `d${d}` });
    expect(await count(later)).toBe(0);
    for (const d of ["01-12", "01-13"]) await later.scenario("notify-reminders-later", { step: `d${d}` });
    expect(await count(later)).toBe(1);
    const rejected = await newRun("rem-rejected");
    await rejected.scenario("notify-reminders-rejected");
    expect(await count(rejected)).toBe(0);
  }, 120_000);

  it("notify:quiet-month 只有一封月报，写明每个条件为什么不满足", async () => {
    const run = await newRun("quiet");
    await run.scenario("notify-quiet-month");
    const reports = (await run.rows("notifications")).filter((x) => x.template === "monthly-report");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ produced_by: "notify.monthly", event_key: "monthly-report:2027-01" });
    const sent = [...(await run.mailsIn("monthly")), ...(await run.mailsIn("again"))];
    expect(sent.map((m) => m.events)).toEqual([[reports[0]?.event_key]]);
    const conditions = ((reports[0]?.params as Row).conditions ?? []) as string[];
    for (const key of ["phase1-delivered", "financing-rate", "rent-collected", "current-ratio", "share-growth", "trend-confirmed"]) expect(conditions.join("\n")).toContain(key);
    expect(conditions.length).toBeGreaterThanOrEqual(12);
    expect(conditions.every((c) => c.includes(":") && c.split(":")[1]?.trim() !== "")).toBe(true);
    expect((reports[0]?.params as Row).sharesToVerify).toBeUndefined();
  }, 60_000);

  it("notify:monthly-shares 有持仓、按 fills 时月报写出账本股数", async () => {
    const run = await newRun("shares");
    await run.scenario("notify-monthly-shares");
    const report = (await run.rows("notifications")).find((x) => x.template === "monthly-report");
    expect(report?.produced_by).toBe("notify.monthly");
    expect((report?.params as Row).sharesToVerify).toBe("32");
  }, 60_000);

  it("notify:heartbeat 有任务漏跑或失败不发成功心跳", async () => {
    const run = await newRun("hb");
    await run.scenario("notify-heartbeat");
    expect(await run.beatsIn("healthy")).toHaveLength(1);
    for (const variant of ["failed", "missed"]) {
      const r = await newRun(`hb-${variant}`);
      await r.scenario("notify-heartbeat", { variant });
      expect(await r.beatsIn(variant), variant).toEqual([]);
    }
  }, 60_000);

  it("notify:heartbeat-body 正文不是 OK：心跳失败，写一条状态级通知", async () => {
    const run = await newRun("hb-body");
    await run.scenario("notify-heartbeat-body");
    expect((await run.job("notify.heartbeat")).map((j) => j.status)).toEqual(["failed"]);
    const flagged = (await run.rows("notifications")).filter((x) => x.template === "heartbeat-failed" && x.produced_by === "notify.heartbeat");
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({ level: "status" });
    expect((await run.log()).flatMap((x) => x.requests).some((q) => q.adapter === "heartbeat")).toBe(true);
  }, 60_000);

  it("notify:waiting-owner 48 小时只再提醒一次；送达失败与处理已超期分别记着", async () => {
    const run = await newRun("wait");
    const flags = async () => (await run.rows("notifications")).filter((x) => (x.template === "reminder" || x.template === "overdue-issue") && x.produced_by === "notify.reminders");
    const attemptsOf = async (id: unknown) => (await run.rows("delivery_attempts")).filter((a) => a.notification_id === id && a.outcome !== "started").map((a) => String(a.outcome));
    await run.scenario("notify-waiting-owner", { step: "first" });
    expect(await flags()).toEqual([]);
    expect(await run.mailsIn("first")).toEqual([]);
    await run.scenario("notify-waiting-owner", { step: "night" });
    const night = (await flags()).filter((x) => x.template === "reminder");
    expect(night).toHaveLength(1);
    expect(night[0]).toMatchObject({ status: "failed" });
    expect(await attemptsOf(night[0]?.id)).toEqual(["failed"]);
    await run.scenario("notify-waiting-owner", { step: "next-day" });
    const notes = await flags();
    const reminders = notes.filter((x) => x.template === "reminder");
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toMatchObject({ status: "given_up" });
    expect(await attemptsOf(reminders[0]?.id)).toEqual(["failed", "failed"]);
    for (const step of ["night", "next-day"]) expect((await run.mailsIn(step)).map((m) => m.events), step).toEqual([[reminders[0]?.event_key]]);
    const overdue = notes.filter((x) => x.template === "overdue-issue");
    expect(overdue).toHaveLength(1);
    expect(overdue[0]).toMatchObject({ level: "status" });
  }, 60_000);

  it("notify:fallback 跨事件连续明确失败 3 次停发成功心跳；结果不明不算；重启后计数不丢；成功后恢复", async () => {
    const run = await newRun("fallback");
    const attemptsBy = async () => {
      const keyOf = new Map((await run.rows("notifications")).map((x) => [String(x.id), String(x.event_key)]));
      const out: Record<string, string[]> = {};
      const rows = (await run.rows("delivery_attempts")).filter((a) => a.produced_by === "notify.deliver" && a.outcome !== "started");
      for (const a of rows.sort((x, y) => Number(x.attempt) - Number(y.attempt))) (out[keyOf.get(String(a.notification_id)) ?? "?"] ??= []).push(String(a.outcome));
      return out;
    };
    await run.scenario("notify-fallback", { step: "s1" });
    expect(await run.beatsIn("s1")).toHaveLength(1);
    expect(await attemptsBy()).toEqual({ e1: ["failed"], e2: ["unknown"], e3: ["failed"] });
    await run.scenario("notify-fallback", { step: "s2" });
    expect(await run.beatsIn("s2")).toEqual([]);
    const notes = await run.rows("notifications");
    expect(notes.filter((x) => x.status === "failed").map((x) => x.event_key).sort()).toEqual(["e4"]);
    expect(notes.filter((x) => x.status === "given_up").map((x) => x.event_key).sort()).toEqual(["e1", "e2", "e3"]);
    expect((await run.mailsIn("s2")).filter((m) => m.subject.includes("可能重复")).map((m) => m.events)).toEqual([["e2"]]);
    const restarted = await run.scenario("notify-fallback", { step: "restart" });
    expect(restarted.isolation?.[0]?.instance.calls).toBe(1);
    expect(await run.beatsIn("restart")).toEqual([]);
    await run.scenario("notify-fallback", { step: "s4" });
    expect(await attemptsBy()).toEqual({ e1: ["failed", "failed"], e2: ["unknown", "failed"], e3: ["failed", "failed"], e4: ["failed", "sent"], e5: ["sent"] });
    await run.scenario("notify-fallback", { step: "s5" });
    expect(await run.beatsIn("s5")).toHaveLength(1);
  }, 120_000);
});
