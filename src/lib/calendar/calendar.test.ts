import { describe, expect, it } from "vitest";
import { addTradingDays, CalendarUnavailableError, easternDate, easternInstant, inOrderWindow, isTradingDay, orderWindow, tradingDay, tradingDaysBetween } from "./index";

describe("交易日历", () => {
  it("周末与休市不是交易日", () => {
    expect(isTradingDay("2027-01-02")).toBe(false);
    expect(isTradingDay("2026-12-25")).toBe(false);
    expect(isTradingDay("2027-03-26")).toBe(false);
    expect(isTradingDay("2027-01-04")).toBe(true);
  });
  it("半日市 13:00 收盘，下单时段只到 12:30", () => {
    expect(tradingDay("2026-11-27")).toMatchObject({ isTradingDay: true, halfDay: true, close: "13:00" });
    const w = orderWindow("2026-11-27");
    expect(w?.end.toISOString()).toBe("2026-11-27T17:30:00.000Z");
  });
  it("数交易日跳过周末与休市；第 10 个交易日", () => {
    expect(addTradingDays("2026-12-24", 1)).toBe("2026-12-28");
    expect(addTradingDays("2027-01-04", 9)).toBe("2027-01-15");
    expect(addTradingDays("2027-01-15", 1)).toBe("2027-01-19");
    expect(addTradingDays("2027-01-19", -1)).toBe("2027-01-15");
    expect(tradingDaysBetween("2027-01-04", "2027-01-15")).toBe(10);
  });
  it("夏令时切换前后，10:00 美东对应的 UTC 时刻不同", () => {
    expect(easternInstant("2027-03-12", "10:00").toISOString()).toBe("2027-03-12T15:00:00.000Z");
    expect(easternInstant("2027-03-15", "10:00").toISOString()).toBe("2027-03-15T14:00:00.000Z");
    expect(easternInstant("2027-11-08", "10:00").toISOString()).toBe("2027-11-08T15:00:00.000Z");
  });
  it("UTC 时刻落到美东的哪一天", () => {
    expect(easternDate("2027-01-05T03:00:00Z")).toBe("2027-01-04");
    expect(easternDate("2027-07-05T05:00:00Z")).toBe("2027-07-05");
  });
  it("时段两端都算在内，之外不能下单", () => {
    expect(inOrderWindow(new Date("2027-01-04T15:00:00Z"))).toBe(true);
    expect(inOrderWindow(new Date("2027-01-04T20:30:00Z"))).toBe(true);
    expect(inOrderWindow(new Date("2027-01-04T20:31:00Z"))).toBe(false);
    expect(inOrderWindow(new Date("2027-01-04T14:59:00Z"))).toBe(false);
    expect(inOrderWindow(new Date("2027-01-02T16:00:00Z"))).toBe(false);
  });
  it("日历取不到就抛错", () => {
    expect(() => tradingDay("2031-06-03")).toThrow(CalendarUnavailableError);
    expect(() => addTradingDays("2030-12-31", 1)).toThrow(CalendarUnavailableError);
    expect(addTradingDays("2029-12-31", 1)).toBe("2030-01-02");
  });
});
