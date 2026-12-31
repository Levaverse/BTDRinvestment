import Decimal from "decimal.js";
import { DateTime } from "luxon";

// 指标与信号（plan 2.x"周线信号、月线信号、趋势确认"，4.1）。纯函数：输入是某一源按交易日排好的复权收盘价（截止读数日，含读数日）。
//   - 周收盘：一周里最后一个有数的交易日的收盘；本周还没走完时取到读数日为止。月收盘同理。
//   - 13 周高点：此前 13 周（不含本周）周收盘的最高。
//   - 10 周均线：含本周的最近 10 个周收盘的平均；10 个月均线：含本月的最近 10 个月收盘的平均。
//   - 周线信号：周收盘高于此前 13 周最高收盘，且下一周收盘仍在 10 周均线之上，第二周确认；突破点是被突破的那个 13 周高点。
//     按"最近走完的一周"判断：读数日是本周最后一个交易日时就是本周，否则是上一周（周中不拿没走完的一周去确认）。
//   - 月线信号：月末收盘高于 10 个月均线，突破点是当时的均线；同样按最近走完的一个月判断。
//   - 两个都有时突破点取较低的；都没有时为空。
export type DailyClose = { date: string; close: string };
export type Period = { key: string; close: Decimal };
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
    if (last && last.key === key) last.close = new Decimal(c.close);
    else result.push({ key, close: new Decimal(c.close) });
  }
  return result;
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
export function computeIndicators(closes: DailyClose[], opts: { weekComplete: boolean; monthComplete: boolean }): Indicators {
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
  if (brokenHigh && confirmMa && breakoutWeek && confirmWeek && breakoutWeek.close.gt(brokenHigh) && confirmWeek.close.gt(confirmMa)) {
    weeklySignal = true;
    weeklyBreakout = brokenHigh;
  }

  // 月线：M 是最近走完的一个月。
  const M = opts.monthComplete ? cm : cm - 1;
  let monthlySignal = false;
  let monthlyBreakout: Decimal | null = null;
  const monthMa = avgEnding(months, M, 10);
  const monthClose = months[M];
  if (monthMa && monthClose && monthClose.close.gt(monthMa)) {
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
