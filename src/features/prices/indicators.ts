import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { isTradingDay } from "@/lib/calendar";

// 指标与信号（plan 2.x"周线信号、月线信号、趋势确认"，4.1）。纯函数：输入是某一源按交易日排好的复权收盘价（截止读数日，含读数日）。
//   - 周收盘：一周里最后一个有数的交易日的收盘；本周还没走完时取到读数日为止。月收盘同理。
//   - 13 周高点：此前 13 周（不含本周）周收盘的最高。
//   - 10 周均线：含本周的最近 10 个周收盘的平均；10 个月均线：含本月的最近 10 个月收盘的平均。
//   - 周线信号：周收盘高于此前 13 周最高收盘，且下一周收盘仍在 10 周均线之上，第二周确认；突破点是被突破的那个 13 周高点。
//     按"最近走完的一周"判断：读数日是本周最后一个交易日时就是本周，否则是上一周（周中不拿没走完的一周去确认）。
//   - 月线信号：月末收盘高于 10 个月均线，突破点是当时的均线；同样按最近走完的一个月判断。
//   - 两个都有时突破点取较低的；都没有时为空。
//   - 信号只认日历上相邻的周期、实际最后一个交易日的收盘（第 1 轮审查 F2）：突破周与确认周必须是相邻的两个日历周，
//     最近走完的一周必须就是本周或上一个日历周；每一周都要有那周按交易日历最后一个交易日的收盘（假日缩短的周按实际最后一天）。
//     月线同样要求那个月实际最后一个交易日的收盘，且是本月或上一个日历月。日历核不了、缺这天的收盘，信号都不确认。
export type DailyClose = { date: string; close: string };
export type Period = { key: string; close: Decimal; last: string };
export type Indicators = {
  high13w: string | null;
  ma10w: string | null;
  ma10m: string | null;
  weeklySignal: boolean;
  monthlySignal: boolean;
  breakout: string | null;
};

const PLACES = 6;
const out = (d: Decimal | null): string | null => (d === null ? null : d.toDecimalPlaces(PLACES).toFixed());

export const weekKey = (date: string): string => {
  const d = DateTime.fromISO(date, { zone: "utc" });
  return `${d.weekYear}-W${String(d.weekNumber).padStart(2, "0")}`;
};
export const monthKey = (date: string): string => date.slice(0, 7);

/** 按周或按月分组，每组取最后一天的收盘；输入要按日期升序。 */
export function periods(closes: DailyClose[], keyOf: (date: string) => string): Period[] {
  const result: Period[] = [];
  for (const c of closes) {
    const key = keyOf(c.date);
    const last = result[result.length - 1];
    if (last && last.key === key) {
      last.close = new Decimal(c.close);
      last.last = c.date;
    } else result.push({ key, close: new Decimal(c.close), last: c.date });
  }
  return result;
}

/** 一段日期（含两端）里按交易日历的最后一个交易日；日历核不了返回 null。 */
function lastTradingDayIn(from: DateTime, to: DateTime): string | null {
  try {
    for (let d = to; d >= from; d = d.minus({ days: 1 })) {
      const iso = d.toISODate();
      if (iso && isTradingDay(iso)) return iso;
    }
    return null;
  } catch {
    return null;
  }
}
const utc = (date: string) => DateTime.fromISO(date, { zone: "utc" });
export const weekEndOf = (date: string): string | null => lastTradingDayIn(utc(date).startOf("week"), utc(date).endOf("week").startOf("day"));
export const monthEndOf = (date: string): string | null => lastTradingDayIn(utc(date).startOf("month"), utc(date).endOf("month").startOf("day"));
/** b 所在的日历周（月）正好是 a 所在的下一周（月）。 */
const nextWeek = (a: Period, b: Period) => +utc(a.last).startOf("week").plus({ weeks: 1 }) === +utc(b.last).startOf("week");
const nextMonth = (a: Period, b: Period) => +utc(a.last).startOf("month").plus({ months: 1 }) === +utc(b.last).startOf("month");
const endsWeek = (p: Period | undefined): p is Period => !!p && weekEndOf(p.last) === p.last;
const endsMonth = (p: Period | undefined): p is Period => !!p && monthEndOf(p.last) === p.last;

/**
 * list[from..to] 是日历上一个接一个的周期，每个都有那个周期实际最后一个交易日的收盘（第 2 轮审查 F1）：
 * 信号用到的整段历史（突破前 13 周、突破周、确认周与确认均线的 10 周；确认月及之前共 10 个月）缺一个周期、
 * 或某个周期只有较早几天的收盘，都不能拿更早的数据补位。
 */
function contiguous(list: Period[], from: number, to: number, adjacent: (a: Period, b: Period) => boolean, ends: (p: Period | undefined) => p is Period, verified: (date: string) => boolean): boolean {
  if (from < 0 || to >= list.length || from > to) return false;
  for (let i = from; i <= to; i++) {
    if (!ends(list[i]) || !verified((list[i] as Period).last)) return false;
    if (i > from && !adjacent(list[i - 1] as Period, list[i] as Period)) return false;
  }
  return true;
}

function maxBefore(list: Period[], i: number, n: number): Decimal | null {
  if (i < n) return null;
  return Decimal.max(...list.slice(i - n, i).map((p) => p.close));
}

function avgEnding(list: Period[], i: number, n: number): Decimal | null {
  if (i < n - 1 || i < 0) return null;
  const window = list.slice(i - n + 1, i + 1);
  return window.reduce((s, p) => s.plus(p.close), new Decimal(0)).div(n);
}

/**
 * closes：截止读数日（含）的复权收盘价，按日期升序，最后一条就是读数日。
 * weekComplete / monthComplete：读数日是不是本周、本月最后一个交易日（由调用方按交易日历判断）。
 */
export function computeIndicators(closes: DailyClose[], opts: { weekComplete: boolean; monthComplete: boolean; verified?: (date: string) => boolean }): Indicators {
  // verified：这一天的期末收盘有没有经过两源核对（第 3 轮审查 F3）；信号用到的期末收盘有一个没过，那个信号就不确认。不给时不核对（纯函数测试）。
  const verified = opts.verified ?? (() => true);
  const weeks = periods(closes, weekKey);
  const months = periods(closes, monthKey);
  const cw = weeks.length - 1;
  const cm = months.length - 1;
  const high13w = maxBefore(weeks, cw, 13);
  const ma10w = avgEnding(weeks, cw, 10);
  const ma10m = avgEnding(months, cm, 10);

  // 周线：L 是最近走完的一周，L - 1 是突破周。
  const L = opts.weekComplete ? cw : cw - 1;
  let weeklySignal = false;
  let weeklyBreakout: Decimal | null = null;
  const brokenHigh = L - 1 >= 0 ? maxBefore(weeks, L - 1, 13) : null;
  const confirmMa = avgEnding(weeks, L, 10);
  const breakoutWeek = weeks[L - 1];
  const confirmWeek = weeks[L];
  const current = weeks[cw];
  // 最近走完的一周要么就是本周，要么是紧挨本周的上一个日历周；突破周紧挨确认周；两周都用实际最后交易日的收盘。
  const confirmIsRecent = !!current && !!confirmWeek && (opts.weekComplete || nextWeek(confirmWeek, current));
  // 突破周之前 13 周（基线）、突破周、确认周连成 15 个相邻日历周；确认均线的 10 周含在其中。
  const weeksAligned = confirmIsRecent && contiguous(weeks, L - 14, L, nextWeek, endsWeek, verified);
  if (weeksAligned && brokenHigh && confirmMa && breakoutWeek && confirmWeek && breakoutWeek.close.gt(brokenHigh) && confirmWeek.close.gt(confirmMa)) {
    weeklySignal = true;
    weeklyBreakout = brokenHigh;
  }

  // 月线：M 是最近走完的一个月。
  const M = opts.monthComplete ? cm : cm - 1;
  let monthlySignal = false;
  let monthlyBreakout: Decimal | null = null;
  const monthMa = avgEnding(months, M, 10);
  const monthClose = months[M];
  const currentMonth = months[cm];
  const monthAligned = !!currentMonth && !!monthClose && contiguous(months, M - 9, M, nextMonth, endsMonth, verified) && (opts.monthComplete || nextMonth(monthClose, currentMonth));
  if (monthAligned && monthMa && monthClose && monthClose.close.gt(monthMa)) {
    monthlySignal = true;
    monthlyBreakout = monthMa;
  }

  const candidates = [weeklyBreakout, monthlyBreakout].filter((d): d is Decimal => d !== null);
  const breakout = candidates.length ? Decimal.min(...candidates) : null;
  return { high13w: out(high13w), ma10w: out(ma10w), ma10m: out(ma10m), weeklySignal, monthlySignal, breakout: out(breakout) };
}

/** 两源收盘价相差超过这个比例（以主源为基数）就"无法判断"（plan 4.1 prices:source-mismatch）。 */
export const MAX_SOURCE_GAP = new Decimal("0.005");

export function sourcesAgree(primary: string, secondary: string): boolean {
  const p = new Decimal(primary);
  return p.minus(secondary).abs().div(p).lte(MAX_SOURCE_GAP);
}
