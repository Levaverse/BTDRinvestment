import { describe, expect, it } from "vitest";
import { compose, eventsOf } from "./compose";
import { withinBudget } from "./deliver";
import { digestDue } from "./digest";
import { reminderSlot, runReminders } from "./reminders";
import type { JobContext } from "@/lib/runner/types";
import { easternDayBounds, previousEasternMonth } from "./shared";

describe("notify 的口径", () => {
  const created = "2027-01-05T14:00:00.000Z";
  const at = (iso: string) => new Date(iso);

  it("卖出建议：前 7 天每天一个时点，之后每周一个；错过的只补最近的", () => {
    const c = { createdAt: created, remindAfter: null, paused: false };
    expect(reminderSlot(c, at("2027-01-06T13:59:00Z"))).toBeNull();
    expect(reminderSlot(c, at("2027-01-06T14:00:00Z"))).toBe("1");
    expect(reminderSlot(c, at("2027-01-12T14:00:00Z"))).toBe("7");
    expect(reminderSlot(c, at("2027-01-13T14:00:00Z"))).toBe("7");
    expect(reminderSlot(c, at("2027-01-19T14:00:00Z"))).toBe("14");
    expect(reminderSlot(c, at("2027-01-25T14:00:00Z"))).toBe("14");
  });

  it("稍后：暂缓期内不提醒，期满起按周提醒", () => {
    const after = "2027-01-12T14:00:00.000Z";
    expect(reminderSlot({ createdAt: created, remindAfter: after, paused: true }, at("2027-01-11T14:00:00Z"))).toBeNull();
    const c = { createdAt: created, remindAfter: after, paused: false };
    const t = Date.parse(after);
    expect(reminderSlot(c, at("2027-01-12T14:00:00Z"))).toBe(`later${t}-0`);
    expect(reminderSlot(c, at("2027-01-18T14:00:00Z"))).toBe(`later${t}-0`);
    expect(reminderSlot(c, at("2027-01-19T14:00:00Z"))).toBe(`later${t}-7`);
  });

  it("每日上限：其余类到 20 封为止；例外类再发 20 封；汇总照发", () => {
    expect(withinBudget("chain-closed", 19)).toBe(true);
    expect(withinBudget("chain-closed", 20)).toBe(false);
    for (const t of ["trade-fill", "auto-pause", "redemption", "payout-result", "payable-ready", "follow-deposit-confirmed"]) {
      expect(withinBudget(t, 39), t).toBe(true);
      expect(withinBudget(t, 40), t).toBe(false);
    }
    expect(withinBudget("daily-digest", 100)).toBe(true);
  });

  it("美东 21:30 起汇总；日界与上个月按美东", () => {
    expect(digestDue(at("2027-01-06T02:29:00Z"))).toBe(false);
    expect(digestDue(at("2027-01-06T02:30:00Z"))).toBe(true);
    expect(digestDue(at("2027-01-06T05:00:00Z"))).toBe(false);
    expect(easternDayBounds(at("2027-01-06T02:30:00Z")).date).toBe("2027-01-05");
    expect(previousEasternMonth(at("2027-02-01T04:00:00Z"))).toBe("2026-12");
    expect(previousEasternMonth(at("2027-02-01T14:00:00Z"))).toBe("2027-01");
  });

  it("到账邮件只写金额、链和交易编号，带别的参数也不进正文（plan 2.9）", () => {
    const address = "0x" + "a".repeat(40);
    const tx = "0x" + "b".repeat(64);
    const { text } = compose({ template: "follow-deposit-confirmed", params: { amount: "42.00", chainId: 8453, txHash: tx, address, payoutAddress: address, summary: `to ${address}` } }, { possibleDuplicate: false });
    expect(text).toContain("42.00");
    expect(text).toContain("8453");
    expect(text).toContain(tx);
    expect(text).not.toContain(address);
  });

  it("汇总邮件的事件键只给 MailMessage.events，正文只写日期、件数和摘要", () => {
    const n = { template: "daily-digest", event_key: "daily-digest:2027-01-05:1", params: { day: "2027-01-05", count: 1, events: ["sample:internal-event"], lines: ["通知摘要"] } };
    const { text } = compose(n, { possibleDuplicate: false });
    expect(text).not.toContain("sample:internal-event");
    expect(text).toContain("通知摘要");
    expect(text).toContain("2027-01-05");
    expect(eventsOf(n)).toEqual(["sample:internal-event"]);
  });

  it("少付的原单已核销，不按原金额催付；其余待处理的付款单满 48 小时照提醒", async () => {
    const base = { version: 1, kind: "redemption", payout_address: "0x" + "0".repeat(40), usdc_contract: "0x" + "1".repeat(40), chain_id: 8453, created_at: "2027-01-01T00:00:00Z" };
    const short = { ...base, id: "00000000-0000-4000-8000-000000000001", amount: "619.00", status: "mismatch", mismatch_reason: "short", tx_hash: "0x" + "2".repeat(64) };
    const topup = { ...base, id: "00000000-0000-4000-8000-000000000002", kind: "topup", amount: "0.01", status: "pending", mismatch_reason: null, tx_hash: null };
    const written: unknown[][] = [];
    const db = { query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("from payouts")) return { rows: [short, topup], rowCount: 2 };
      if (sql.startsWith("insert into notifications")) written.push(params);
      return { rows: [], rowCount: 1 };
    } };
    const ctx = { scope: "e2e-audit", now: new Date("2027-01-04T00:00:00Z"), db: <T,>(fn: (q: typeof db) => Promise<T>) => fn(db) } as unknown as JobContext;
    const run = await runReminders(ctx);
    expect(run.details?.ownerReminders).toBe(1);
    const keys = written.map((p) => String(p[2]));
    expect(keys.some((k) => k.includes(short.id))).toBe(false);
    expect(keys).toContain(`reminder:payout:${topup.id}:48h`);
  });
});
