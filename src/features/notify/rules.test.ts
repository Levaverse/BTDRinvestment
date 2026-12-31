import { describe, expect, it } from "vitest";
import { withinBudget } from "./deliver";
import { digestDue } from "./digest";
import { reminderSlot } from "./reminders";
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
});
