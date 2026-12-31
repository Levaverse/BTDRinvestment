import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import { computeIndicators, monthEndOf, weekEndOf, type DailyClose } from "./indicators";

// 第 1 轮审查 F2：信号只认日历上相邻的周期、实际最后一个交易日的收盘。
const fridays = (from: string, n: number, close: string): DailyClose[] =>
  // 每周取那周按交易日历实际的最后一个交易日（2026-12-25、2027-01-01 休市，那两周落在周四）。
  Array.from({ length: n }, (_, i) => ({ date: weekEndOf(DateTime.fromISO(from, { zone: "utc" }).plus({ weeks: i }).toISODate() as string) as string, close }));
const done = { weekComplete: true, monthComplete: true };

describe("周线信号", () => {
  const base = fridays("2026-10-16", 13, "2"); // 最后一周是 2027-01-08
  it("对照：突破周与确认周相邻、都用周五收盘，确认", () => {
    const r = computeIndicators([...base, { date: "2027-01-15", close: "3" }, { date: "2027-01-22", close: "3" }], done);
    expect(r).toMatchObject({ weeklySignal: true, breakout: "2" });
  });
  it("中间缺了整整一周（审查复现）：不确认", () => {
    expect(computeIndicators([...base, { date: "2027-01-15", close: "3" }, { date: "2027-01-29", close: "3" }], done).weeklySignal).toBe(false);
  });
  it("突破周只有周三的收盘、缺实际周末收盘：不确认", () => {
    expect(computeIndicators([...base, { date: "2027-01-13", close: "3" }, { date: "2027-01-22", close: "3" }], done).weeklySignal).toBe(false);
  });
  it("确认周缺实际周末收盘：不确认", () => {
    expect(computeIndicators([...base, { date: "2027-01-15", close: "3" }, { date: "2027-01-21", close: "3" }], done).weeklySignal).toBe(false);
  });
  it("假日缩短的一周（2026-04-03 耶稣受难日）按周四收盘算，照常确认", () => {
    expect(weekEndOf("2026-04-01")).toBe("2026-04-02");
    const r = computeIndicators([...fridays("2026-01-02", 13, "2"), { date: "2026-04-02", close: "3" }, { date: "2026-04-10", close: "3" }], done);
    expect(r.weeklySignal).toBe(true);
  });
  it("周中读数：上一周不是紧挨本周的那个日历周就不确认", () => {
    const closes = [...base, { date: "2027-01-15", close: "3" }, { date: "2027-01-22", close: "3" }, { date: "2027-02-03", close: "3" }];
    expect(computeIndicators(closes, { weekComplete: false, monthComplete: false }).weeklySignal).toBe(false);
    const ok = [...base, { date: "2027-01-15", close: "3" }, { date: "2027-01-22", close: "3" }, { date: "2027-01-27", close: "3" }];
    expect(computeIndicators(ok, { weekComplete: false, monthComplete: false }).weeklySignal).toBe(true);
  });
});

describe("月线信号", () => {
  const months = Array.from({ length: 10 }, (_, i) => DateTime.fromISO("2026-03-01", { zone: "utc" }).plus({ months: i }).toISODate() as string);
  const base = months.map((m) => ({ date: monthEndOf(m) as string, close: "2" }));
  it("对照：月末收盘高于 10 个月均线，确认，突破点是均线", () => {
    expect(monthEndOf("2027-01-05")).toBe("2027-01-29");
    const r = computeIndicators([...base.slice(1), { date: "2027-01-29", close: "3" }], done);
    expect(r).toMatchObject({ monthlySignal: true, ma10m: "2.1" });
  });
  it("缺实际月末那天的收盘：不确认", () => {
    expect(computeIndicators([...base.slice(1), { date: "2027-01-28", close: "3" }], done).monthlySignal).toBe(false);
  });
});

// 第 2 轮审查 F1：信号用到的整段历史都要连续，缺口不能被更早的数据补位。
describe("信号用到的整段历史", () => {
  const confirm = [{ date: "2027-01-15", close: "3" }, { date: "2027-01-22", close: "3" }];
  it("突破基线里缺了一周（审查复现：14 个周末收盘去掉 2027-01-08）：不确认", () => {
    const base = fridays("2026-10-09", 14, "2").filter((c) => c.date !== "2027-01-08");
    expect(computeIndicators([...base, ...confirm], done).weeklySignal).toBe(false);
    expect(computeIndicators([...fridays("2026-10-09", 14, "2"), ...confirm], done)).toMatchObject({ weeklySignal: true, breakout: "2" });
  });
  it("基线里有一周只有较早一天的收盘（缺实际周末收盘）：不确认", () => {
    const base = fridays("2026-10-09", 14, "2").map((c) => (c.date === "2026-11-13" ? { date: "2026-11-11", close: "2" } : c));
    expect(computeIndicators([...base, ...confirm], done).weeklySignal).toBe(false);
  });
  it("月线：10 个月里缺了 12 月（审查复现）：不确认；完整对照确认", () => {
    const months = Array.from({ length: 10 }, (_, i) => monthEndOf(DateTime.fromISO("2026-03-01", { zone: "utc" }).plus({ months: i }).toISODate() as string) as string);
    const full = [...months.map((date) => ({ date, close: "2" })), { date: "2027-01-29", close: "3" }];
    expect(computeIndicators(full, done).monthlySignal).toBe(true);
    expect(computeIndicators(full.filter((c) => !c.date.startsWith("2026-12")), done).monthlySignal).toBe(false);
  });
});

// 第 3 轮审查 F3：信号用到的期末收盘有一个没过两源核对，那个信号不确认，另一个信号照常。
describe("两源核对", () => {
  it("月线基线里 2026-12-31 没过核对：月线不确认；周线只看自己用到的期末收盘", () => {
    const months = Array.from({ length: 10 }, (_, i) => monthEndOf(DateTime.fromISO("2026-03-01", { zone: "utc" }).plus({ months: i }).toISODate() as string) as string);
    const full = [...months.map((date) => ({ date, close: "2" })), { date: "2027-01-29", close: "3" }];
    expect(computeIndicators(full, { ...done, verified: () => true }).monthlySignal).toBe(true);
    expect(computeIndicators(full, { ...done, verified: (d) => d !== "2026-12-31" }).monthlySignal).toBe(false);
    const weeks = [...fridays("2026-10-09", 14, "2"), { date: "2027-01-15", close: "3" }, { date: "2027-01-22", close: "3" }];
    expect(computeIndicators(weeks, { ...done, verified: (d) => d !== "2026-10-30" })).toMatchObject({ weeklySignal: false, breakout: null });
    // 2026-10-09 那周在突破基线（15 个相邻周）之外，它没过核对不影响周线。
    expect(computeIndicators(weeks, { ...done, verified: (d) => d !== "2026-10-09" }).weeklySignal).toBe(true);
  });
});
