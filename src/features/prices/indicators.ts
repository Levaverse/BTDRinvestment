import Decimal from "decimal.js";

// 指标与信号（plan 2.3"周线信号""月线信号"，rules.v1.json 的 signals）。纯函数：输入是按交易日升序、截至读数日（含）的复权收盘价。
//   13 周高点：此前 13 周（不含读数日所在的这一周）周收盘的最高。
//   10 周均线：含本周的最近 10 个周收盘的平均（本周按截至读数日的收盘）。
//   10 个月均线：含本月的最近 10 个月末收盘的平均（本月按截至读数日的收盘）。
//   周线信号：只看已收完的周。最近一个收完的周 W 的收盘在 W 的 10 周均线之上，且 W 的前一周 P 的收盘高于 P 之前 13 周的最高收盘；突破点是那个 13 周高点。
//   月线信号：只看已收完的月。最近一个收完的月末收盘高于当时的 10 个月均线；突破点是那条均线。
//   两个都有时突破点取较低的；都没有时突破点为空。
//   周期的收盘按交易日历认它最后一个交易日；那天缺数时不拿前一天顶替，用到它的指标为空、信号按不满足。
export type DayClose = { date: string; close: Decimal };
export type SignalParams = { weeklyHighWeeks: number; weeklyMaWeeks: number; monthlyMaMonths: number };
export type Indicators = {
  high13w: Decimal | null;
  ma10w: Decimal | null;
  ma10m: Decimal | null;
  weeklySignal: boolean;
  monthlySignal: boolean;
  breakout: Decimal | null;
};

const DAY = 86_400_000;
/** 这一天所在那一周的周一（按日历日期，不受时区影响）。 */
export function weekOf(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10);
}
export const monthOf = (date: string): string => date.slice(0, 7);

/**
 * 每个周期（周或月）的收盘，按时间顺序。周期的收盘是它最后一个交易日的收盘；那一天缺数就是 null（不拿前一天顶替）。
 * tradingDays：交易日历上的交易日（升序，截至读数日）；不给时把有数据的日子当作交易日。
 */
export function periodCloses(days: readonly DayClose[], key: (date: string) => string, tradingDays: readonly string[] = days.map((d) => d.date)): (Decimal | null)[] {
  const closes = new Map(days.map((d) => [d.date, d.close]));
  const out: (Decimal | null)[] = [];
  let prev: string | null = null;
  for (const date of tradingDays) {
    const k = key(date);
    const c = closes.get(date) ?? null;
    if (k === prev) out[out.length - 1] = c;
    else out.push(c);
    prev = k;
  }
  return out;
}

const avg = (xs: readonly Decimal[]): Decimal => xs.reduce((a, b) => a.plus(b), new Decimal(0)).div(xs.length);
const complete = (xs: readonly (Decimal | null)[]): xs is Decimal[] => xs.every((x) => x !== null);
/** 一段里的最高；段里有缺数时返回 null。 */
function maxOf(xs: readonly (Decimal | null)[]): Decimal | null {
  if (!xs.length || !complete(xs)) return null;
  return xs.reduce((a, b) => (b.gt(a) ? b : a));
}

/** 最近 n 个的平均；不够 n 个或其中有缺数返回 null。 */
function lastAvg(xs: readonly (Decimal | null)[], n: number, endExclusive = xs.length): Decimal | null {
  if (n <= 0 || endExclusive < n) return null;
  const w = xs.slice(endExclusive - n, endExclusive);
  return complete(w) ? avg(w) : null;
}

/**
 * 算读数日的指标与信号。weekComplete、monthComplete：读数日是不是这一周、这个月的最后一个交易日（由交易日历判断，调用方给）。
 * tradingDays：交易日历上截至读数日的交易日，用来认每个周期真正的收盘日；那天缺数时用到它的指标为 null、信号按不满足。
 * 历史不够时对应的指标为 null、对应的信号为假。
 */
export function computeIndicators(
  days: readonly DayClose[],
  p: SignalParams,
  opts: { weekComplete: boolean; monthComplete: boolean; tradingDays?: readonly string[] },
): Indicators {
  const weeks = periodCloses(days, weekOf, opts.tradingDays);
  const months = periodCloses(days, monthOf, opts.tradingDays);
  const priorWeeks = weeks.slice(0, -1);
  const high13w = priorWeeks.length >= p.weeklyHighWeeks ? maxOf(priorWeeks.slice(-p.weeklyHighWeeks)) : null;
  const ma10w = lastAvg(weeks, p.weeklyMaWeeks);
  const ma10m = lastAvg(months, p.monthlyMaMonths);

  const doneWeeks = opts.weekComplete ? weeks : weeks.slice(0, -1);
  let weeklySignal = false;
  let weeklyBreakout: Decimal | null = null;
  const w = doneWeeks.length - 1;
  if (w - 1 - p.weeklyHighWeeks >= 0) {
    const prior = doneWeeks[w - 1] ?? null;
    const current = doneWeeks[w] ?? null;
    const high = maxOf(doneWeeks.slice(w - 1 - p.weeklyHighWeeks, w - 1));
    const ma = lastAvg(doneWeeks, p.weeklyMaWeeks);
    if (prior && current && high && ma && prior.gt(high) && current.gt(ma)) {
      weeklySignal = true;
      weeklyBreakout = high;
    }
  }

  const doneMonths = opts.monthComplete ? months : months.slice(0, -1);
  let monthlySignal = false;
  let monthlyBreakout: Decimal | null = null;
  const mma = lastAvg(doneMonths, p.monthlyMaMonths);
  const lastMonth = doneMonths[doneMonths.length - 1] ?? null;
  if (mma !== null && lastMonth !== null && lastMonth.gt(mma)) {
    monthlySignal = true;
    monthlyBreakout = mma;
  }

  const breakout = weeklyBreakout && monthlyBreakout ? Decimal.min(weeklyBreakout, monthlyBreakout) : (weeklyBreakout ?? monthlyBreakout);
  return { high13w, ma10w, ma10m, weeklySignal, monthlySignal, breakout };
}

/** 两源收盘价的相差百分比（以主源为分母）。 */
export function mismatchPct(primary: Decimal, secondary: Decimal): Decimal {
  return primary.minus(secondary).abs().div(primary).mul(100);
}

/** 写库用的十进制字符串：最多 6 位小数，去掉多余的 0。 */
export const decimalText = (d: Decimal | null): string | null => (d === null ? null : d.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed());
