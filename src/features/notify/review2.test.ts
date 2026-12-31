import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMockMailer, type MailMessage } from "@/lib/adapters/mailer";
import type { Queryable } from "@/lib/db/types";
import { enqueueAt } from "@/lib/notify/outbox";
import type { JobContext } from "@/lib/runner/types";
import type { TestDb } from "@/lib/testing/pglite";

// 第 2 轮审查（PR #62）F1–F3 的回归：PGlite + Mock 适配器。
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
type LogStep = { step: string; mail: Array<{ events?: string[] }>; requests: Array<{ adapter: string; key: string }> };
const asWorker = <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn);

let counter = 0;
async function newRun(label: string) {
  const { readBack, registerRun } = await import("@/lib/debug/run");
  const { runScenarioRequest } = await import("@/lib/debug/restart-isolation");
  const { freshModuleIsolation } = await import("@/lib/testing/restart");
  counter += 1;
  const scope = `e2e-notify-r2-${label}-${counter}`;
  await registerRun(scope);
  const read = () => readBack(scope);
  return {
    scope,
    scenario: (name: string, opts: { step?: string; variant?: string } = {}) => runScenarioRequest({ scope, scenario: name, ...opts }, { isolated: freshModuleIsolation }),
    rows: async (t: string) => ((await read()).tables[t] ?? []) as Row[],
    mailsIn: async (step: string) => ((await read()).mockLog as LogStep[]).filter((s) => s.step.endsWith(`:${step}`)).flatMap((s) => s.mail),
  };
}

/** 直接调 notify.deliver：Mock 发信把整封邮件（含正文）记进 sent。 */
async function deliverDirect(scope: string, now: Date, sent: MailMessage[]) {
  const { runDeliver } = await import("./deliver");
  const ctx = {
    scope, cycleId: `r2:${now.toISOString()}`, now, clock: { now: () => now }, scenario: null,
    adapters: { mailer: createMockMailer([{ outcome: "sent", detail: "250 synthetic accepted" }], sent) },
    db: <T,>(fn: (db: Queryable) => Promise<T>) => asWorker(fn),
    fault: () => undefined,
  } as unknown as JobContext;
  return runDeliver(ctx);
}

const payout = (id: string, created: string) => ({
  id, version: 1, payout_address: "0x00000000000000000000000000000000000000c3", chain_id: 8453, usdc_contract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  amount: "619.00", status: "pending", kind: "redemption", created_at: created,
});

async function insertPayout(scope: string, p: ReturnType<typeof payout>) {
  await asWorker((db) => db.query(
    "insert into payouts (scope, produced_by, id, version, payout_address, chain_id, usdc_contract, amount, status, kind, created_at) values ($1, 'fixture', $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    [scope, p.id, p.version, p.payout_address, p.chain_id, p.usdc_contract, p.amount, p.status, p.kind, p.created_at],
  ));
}

describe("notify 第 2 轮审查回归", () => {
  beforeAll(async () => {
    const { createTestDb } = await import("@/lib/testing/pglite");
    tdb = await createTestDb("test");
  }, 120_000);
  afterAll(() => tdb?.close());

  it("F1 失败轮次的 fail 心跳被收下也记 failed，发布门禁不变绿；之后健康的一轮才变绿", async () => {
    const { heartbeatSince } = await import("@/runner/evidence");
    const run = await newRun("hb");
    const since = new Date("2000-01-01T00:00:00Z");
    await run.scenario("notify-heartbeat", { variant: "failed" });
    const beat = (await run.rows("job_runs")).filter((j) => j.job === "notify.heartbeat");
    expect(beat.map((j) => j.status)).toEqual(["failed"]);
    expect((beat[0]?.details as Row).beat).toBe("fail");
    expect((beat[0]?.details as Row).delivered).toBe(true);
    expect(await asWorker((db) => heartbeatSince(db, run.scope, since))).toBe(false);
    await run.scenario("notify-heartbeat");
    expect(await asWorker((db) => heartbeatSince(db, run.scope, since))).toBe(true);
  }, 60_000);

  it("F2 付款提醒首发失败后付款单已付：不再重发，通知和投递记录保留", async () => {
    const run = await newRun("paid");
    await run.scenario("notify-waiting-owner", { step: "night" });
    const reminder = (await run.rows("notifications")).find((x) => x.template === "reminder");
    expect(reminder).toMatchObject({ status: "failed" });
    await asWorker((db) => db.query("update payouts set status = 'paid' where scope = $1 and amount = '619.00'", [run.scope]));
    await run.scenario("notify-waiting-owner", { step: "next-day" });
    expect(await run.mailsIn("next-day")).toEqual([]);
    const after = (await run.rows("notifications")).find((x) => x.id === reminder?.id);
    expect(after).toMatchObject({ status: "refused", status_reason: "owner-item-no-longer-pending" });
    expect((await run.rows("delivery_attempts")).filter((a) => a.notification_id === reminder?.id).map((a) => a.outcome)).toEqual(["failed"]);
  }, 60_000);

  it("F2 已排队的汇总发送前复核：结清的付款提醒从正文和事件里去掉；没有剩余项就不发", async () => {
    const scope = "e2e-notify-r2-digest-stale";
    const now = new Date("2027-01-06T02:30:00Z");
    const id = "00000000-0000-4000-8000-0000000000d1";
    await insertPayout(scope, payout(id, "2027-01-01T00:00:00Z"));
    const reminderKey = `reminder:payout:${id}:48h`;
    await asWorker(async (db) => {
      await enqueueAt(db, { scope, eventKey: reminderKey, level: "immediate", template: "reminder", params: { kind: "payout", item: id, summary: "付款单 619.00 USDC 等你处理" }, producedBy: "notify.reminders" }, "2027-01-05T15:00:00Z");
      await enqueueAt(db, { scope, eventKey: "other-1", level: "digest", template: "chain-closed", params: { summary: "synthetic chain-closed" }, producedBy: "fixture" }, "2027-01-05T15:00:00Z");
      await db.query("update notifications set status = 'merged' where scope = $1", [scope]);
      await enqueueAt(db, { scope, eventKey: "daily-digest:2027-01-05:1", level: "immediate", template: "daily-digest", params: { day: "2027-01-05", count: 2, events: [reminderKey, "other-1"], lines: ["a", "b"] }, producedBy: "notify.digest" }, now);
      await db.query("update payouts set status = 'paid' where scope = $1", [scope]);
    });
    const sent: MailMessage[] = [];
    await deliverDirect(scope, now, sent);
    expect(sent.map((m) => m.events)).toEqual([["other-1"]]);
    expect(sent[0]?.text).not.toContain("619.00");
    const rows = await asWorker((db) => db.query<Row>("select event_key, status, status_reason from notifications where scope = $1 order by event_key", [scope]));
    expect(rows.rows.find((r) => r.event_key === reminderKey)).toMatchObject({ status: "refused", status_reason: "owner-item-no-longer-pending" });

    // 只剩已结清的提醒：汇总不发，记原因。
    const scope2 = "e2e-notify-r2-digest-empty";
    const id2 = "00000000-0000-4000-8000-0000000000d2";
    await insertPayout(scope2, payout(id2, "2027-01-01T00:00:00Z"));
    const key2 = `reminder:payout:${id2}:48h`;
    await asWorker(async (db) => {
      await enqueueAt(db, { scope: scope2, eventKey: key2, level: "immediate", template: "reminder", params: { kind: "payout", item: id2, summary: "付款单等你处理" }, producedBy: "notify.reminders" }, "2027-01-05T15:00:00Z");
      await db.query("update notifications set status = 'merged' where scope = $1", [scope2]);
      await enqueueAt(db, { scope: scope2, eventKey: "daily-digest:2027-01-05:1", level: "immediate", template: "daily-digest", params: { day: "2027-01-05", count: 1, events: [key2], lines: ["a"] }, producedBy: "notify.digest" }, now);
      await db.query("update payouts set status = 'paid' where scope = $1", [scope2]);
    });
    const sent2: MailMessage[] = [];
    await deliverDirect(scope2, now, sent2);
    expect(sent2).toEqual([]);
    const digest = await asWorker((db) => db.query<Row>("select status, status_reason from notifications where scope = $1 and template = 'daily-digest'", [scope2]));
    expect(digest.rows[0]).toMatchObject({ status: "refused", status_reason: "digest-empty" });
  }, 60_000);

  it("F3 月报超过每日上限并进汇总后，汇总正文仍有账本股数和 App 核对提示", async () => {
    const scope = "e2e-notify-r2-monthly-cap";
    const day = new Date("2027-02-01T15:00:00Z");
    // 同一美东日已经发出 20 封。
    await asWorker(async (db) => {
      for (let i = 0; i < 20; i += 1) {
        await enqueueAt(db, { scope, eventKey: `sent-${i}`, level: "immediate", template: "tier-ready", params: { summary: "x" }, producedBy: "fixture" }, day);
      }
      await db.query("update notifications set status = 'sent', attempts = 1 where scope = $1", [scope]);
      await db.query(
        "insert into delivery_attempts (scope, produced_by, notification_id, channel, attempt, outcome, at) select scope, 'notify.deliver', id, 'mail', 1, 'sent', $2 from notifications where scope = $1",
        [scope, day.toISOString()],
      );
      await enqueueAt(db, {
        scope, eventKey: "monthly-report:2027-01", level: "immediate", template: "monthly-report",
        params: { month: "2027-01", summary: "2027-01 月报", sharesToVerify: "32", sharesNote: "请与 App 里的股数核对", conditions: ["scout-1/phase1-delivered: unmet — synthetic"] },
        producedBy: "notify.monthly",
      }, day);
    });
    const daySent: MailMessage[] = [];
    await deliverDirect(scope, day, daySent);
    expect(daySent).toEqual([]);
    const { runDigest } = await import("./digest");
    const night = new Date("2027-02-02T02:30:00Z");
    await runDigest({ scope, now: night, db: (fn: (db: Queryable) => Promise<unknown>) => asWorker(fn) } as unknown as JobContext);
    const sent: MailMessage[] = [];
    await deliverDirect(scope, night, sent);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.events).toEqual(["monthly-report:2027-01"]);
    expect(sent[0]?.text).toContain("sharesToVerify: 32");
    expect(sent[0]?.text).toContain("请与 App 里的股数核对");
    expect(sent[0]?.text).toContain("phase1-delivered");
    expect(sent[0]?.text).not.toContain("monthly-report:2027-01");
    const report = await asWorker((db) => db.query<Row>("select status from notifications where scope = $1 and event_key = 'monthly-report:2027-01'", [scope]));
    expect(report.rows[0]).toMatchObject({ status: "merged" });
  }, 60_000);
});
