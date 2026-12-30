import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { statusIssues } from "./outbox";
import { MOCK_OWNER_ADDRESS, resolveRecipient } from "./recipient";

// E1b 返修（l1）：G-g3-01（状态页读异常）、G-g5-03（收件人解析）。
describe("通知：状态页异常与收件人解析（E1b l1）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  it("G-g3-01 statusIssues：心跳送达失败的状态级通知仍待投递也列出；超期与送达失败分别列；别的运行不混进来；一般通知不列", async () => {
    const s = "e2e-l1-issues";
    await db.as("test_worker", async (q) => {
      await q.query(
        `insert into notifications (scope, produced_by, event_key, level, template, params, status, status_reason) values
          ($1, 'fixture', 'heartbeat-failed:console-status', 'status', 'heartbeat-failed', '{"reason":"body:OK (not found)"}', 'pending', null),
          ($1, 'fixture', 'overdue:payout-1', 'immediate', 'overdue-issue', '{}', 'failed', 'smtp 535'),
          ($1, 'fixture', 'fill-1', 'immediate', 'trade-fill', '{}', 'sent', null),
          ($1, 'fixture', 'bad-1', 'immediate', 'generic', '{}', 'refused', 'recipient-not-allowed'),
          ($2, 'fixture', 'heartbeat-failed:other', 'status', 'heartbeat-failed', '{}', 'pending', null)`,
        [s, "e2e-l1-issues-other"],
      );
    });
    const issues = await db.as("test_web", (q) => statusIssues(q, s));
    expect(issues.map((i) => [i.eventKey, i.kind]).sort()).toEqual([
      ["bad-1", "refused"],
      ["heartbeat-failed:console-status", "delivery-failed"],
      ["overdue:payout-1", "delivery-failed"],
      ["overdue:payout-1", "overdue"],
    ]);
    expect(issues.find((i) => i.eventKey === "heartbeat-failed:console-status")).toMatchObject({ status: "pending", level: "status", template: "heartbeat-failed" });
    expect(JSON.stringify(issues)).not.toContain("OK (not found)");
    expect(await db.as("test_web", (q) => statusIssues(q, "e2e-l1-issues-base"))).toEqual([]);
  });

  it("G-g5-03 resolveRecipient：Mock 下 owner 解析成固定的合成收件人、不读 NOTIFY_TO；真实发信用 NOTIFY_TO，缺了记明确失败的原因；只有到账模板接受跟投人邮箱", () => {
    const mock = { ADAPTER_MODE: "mock", NOTIFY_TO: "real-owner@example.com" };
    expect(resolveRecipient({ template: "trade-fill", recipient: "owner" }, mock)).toEqual({ ok: true, to: MOCK_OWNER_ADDRESS, owner: true });
    expect(resolveRecipient({ template: "trade-fill", recipient: "owner" }, {})).toEqual({ ok: true, to: MOCK_OWNER_ADDRESS, owner: true });
    const real = { ADAPTER_MODE: "real", RUNNER_ENV: "production" };
    expect(resolveRecipient({ template: "trade-fill", recipient: "owner" }, { ...real, NOTIFY_TO: "real-owner@example.com" })).toEqual({ ok: true, to: "real-owner@example.com", owner: true });
    expect(resolveRecipient({ template: "trade-fill", recipient: "owner" }, real)).toEqual({ ok: false, reason: "owner-address-missing" });
    expect(resolveRecipient({ template: "follow-deposit-confirmed", recipient: "follower_a@example.com" }, mock)).toEqual({ ok: true, to: "follower_a@example.com", owner: false });
    expect(resolveRecipient({ template: "generic", recipient: "stranger@example.com" }, mock)).toEqual({ ok: false, reason: "recipient-not-allowed" });
    expect(resolveRecipient({ template: "follow-deposit-confirmed", recipient: "not-an-email" }, mock)).toEqual({ ok: false, reason: "recipient-invalid" });
  });
});
