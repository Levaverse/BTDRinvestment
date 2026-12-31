import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { computeIndicators, decimalText, mismatchPct, periodCloses, weekOf, type DayClose } from "./indicators";

const P = { weeklyHighWeeks: 13, weeklyMaWeeks: 10, monthlyMaMonths: 10 };
/** 从 2026-01-05（周一）起每周五一个收盘。 */
const fridays = (closes: number[]): DayClose[] =>
  closes.map((c, i) => ({ date: new Date(Date.parse("2026-01-09T00:00:00Z") + i * 7 * 86_400_000).toISOString().slice(0, 10), close: new Decimal(c) }));

describe("indicators", () => {
  it("weekOf 按周一归周", () => {
    expect(weekOf("2027-01-15")).toBe("2027-01-11");
    expect(weekOf("2027-01-11")).toBe("2027-01-11");
    expect(weekOf("2027-01-17")).toBe("2027-01-11");
  });
  it("periodCloses 取每周最后一个收盘", () => {
    const days = [
      { date: "2027-01-11", close: new Decimal(1) },
      { date: "2027-01-15", close: new Decimal(2) },
      { date: "2027-01-19", close: new Decimal(3) },
    ];
    expect(periodCloses(days, weekOf).map(String)).toEqual(["2", "3"]);
  });
  it("periodCloses 按交易日历认周期的收盘日，那天缺数为 null，不拿前一天顶替", () => {
    const days = [
      { date: "2027-01-11", close: new Decimal(1) },
      { date: "2027-01-14", close: new Decimal(2) },
      { date: "2027-01-19", close: new Decimal(3) },
    ];
    const cal = ["2027-01-11", "2027-01-12", "2027-01-13", "2027-01-14", "2027-01-15", "2027-01-19"];
    expect(periodCloses(days, weekOf, cal).map((c) => (c === null ? null : String(c)))).toEqual([null, "3"]);
  });
  it("13 周高点不含本周，10 周均线含本周", () => {
    const closes = Array.from({ length: 20 }, (_, i) => 2 + i * 0.01);
    closes[19] = 5;
    const r = computeIndicators(fridays(closes), P, { weekComplete: true, monthComplete: false });
    expect(r.high13w?.toNumber()).toBeCloseTo(2.18, 9);
    expect(r.ma10w?.toNumber()).toBeCloseTo((closes.slice(10).reduce((a, b) => a + b, 0)) / 10, 9);
  });
  it("周线信号：突破的那周本身不确认，下一周收在 10 周均线上方才确认；突破点是 13 周高点", () => {
    const base = Array.from({ length: 15 }, () => 3);
    const breakout = computeIndicators(fridays([...base, 3.6]), P, { weekComplete: true, monthComplete: false });
    expect(breakout.weeklySignal).toBe(false);
    const confirmed = computeIndicators(fridays([...base, 3.6, 3.2]), P, { weekComplete: true, monthComplete: false });
    expect(confirmed).toMatchObject({ weeklySignal: true });
    expect(confirmed.breakout?.toNumber()).toBe(3);
    const fell = computeIndicators(fridays([...base, 3.6, 3.05]), P, { weekComplete: true, monthComplete: false });
    expect(fell.weeklySignal).toBe(false);
    // 第二周还没收完：不确认
    expect(computeIndicators(fridays([...base, 3.6, 3.2]), P, { weekComplete: false, monthComplete: false }).weeklySignal).toBe(false);
  });
  it("历史不够：指标为空、信号为假", () => {
    const r = computeIndicators(fridays([3, 3, 3]), P, { weekComplete: true, monthComplete: true });
    expect(r).toMatchObject({ high13w: null, ma10w: null, ma10m: null, weeklySignal: false, monthlySignal: false, breakout: null });
  });
  it("两源相差按主源算百分比；十进制写法", () => {
    expect(mismatchPct(new Decimal("3.00"), new Decimal("3.01")).toFixed(4)).toBe("0.3333");
    expect(decimalText(new Decimal("2.3570000001"))).toBe("2.357");
    expect(decimalText(null)).toBeNull();
  });
});
