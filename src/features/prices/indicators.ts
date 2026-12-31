import Decimal from "decimal.js";

// 指标与信号（plan 2.3"周线信号""月线信号"，rules.v1.json 的 signals）。纯函数：输入是按交易日升序、截至读数日（含）的复权收盘价。
//   13 周高点：此前 13 周（不含读数日所在的这一周）周收盘的最高。
//   10 周均线：含本周的最近 10 个周收盘的平均（本周按截至读数日的收盘）。
//   10 个月均线：含本月的最近 10 个月末收盘的平均（本月按截至读数日的收盘）。
//   周线信号：只看已收完的周。最近一个收完的周 W 的收盘在 W 的 10 周均线之上，且 W 的前一周 P 的收盘高于 P 之前 13 周的最高收盘；突破点是那个 13 周高点。
//   月线信号：只看已收完的月。最近一个收完的月末收盘高于当时的 10 个月均线；突破点是那条均线。
//   两个都有时突破点取较低的；都没有时突破点为空。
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

/** 每个周期（周或月）的最后一个收盘，按时间顺序。 */
export function periodCloses(days: readonly DayClose[], key: (date: string) => string): Decimal[] {
  const out: Decimal[] = [];
  let prev: string | null = null;
  for (const d of days) {
    const k = key(d.date);
    if (k === prev) out[out.length - 1] = d.close;
    else out.push(d.close);
    prev = k;
  }
  return out;
}

const avg = (xs: readonly Decimal[]): Decimal => xs.reduce((a, b) => a.plus(b), new Decimal(0)).div(xs.length);
const max = (xs: readonly Decimal[]): Decimal => xs.reduce((a, b) => (b.gt(a) ? b : a));

/** 最近 n 个的平均；不够 n 个返回 null。 */
function lastAvg(xs: readonly Decimal[], n: number, endExclusive = xs.length): Decimal | null {
  if (n <= 0 || endExclusive < n) return null;
  return avg(xs.slice(endExclusive - n, endExclusive));
}

/**
 * 算读数日的指标与信号。weekComplete、monthComplete：读数日是不是这一周、这个月的最后一个交易日（由交易日历判断，调用方给）。
 * 历史不够时对应的指标为 null、对应的信号为假。
 */
export function computeIndicators(days: readonly DayClose[], p: SignalParams, opts: { weekComplete: boolean; monthComplete: boolean }): Indicators {
  const weeks = periodCloses(days, weekOf);
  const months = periodCloses(days, monthOf);
  const priorWeeks = weeks.slice(0, -1);
  const high13w = priorWeeks.length >= p.weeklyHighWeeks ? max(priorWeeks.slice(-p.weeklyHighWeeks)) : null;
  const ma10w = lastAvg(weeks, p.weeklyMaWeeks);
  const ma10m = lastAvg(months, p.monthlyMaMonths);

  const doneWeeks = opts.weekComplete ? weeks : weeks.slice(0, -1);
  let weeklySignal = false;
  let weeklyBreakout: Decimal | null = null;
  const w = doneWeeks.length - 1;
  if (w - 1 - p.weeklyHighWeeks >= 0) {
    const prior = doneWeeks[w - 1] as Decimal;
    const high = max(doneWeeks.slice(w - 1 - p.weeklyHighWeeks, w - 1));
    const ma = lastAvg(doneWeeks, p.weeklyMaWeeks);
    if (prior.gt(high) && ma !== null && (doneWeeks[w] as Decimal).gt(ma)) {
      weeklySignal = true;
      weeklyBreakout = high;
    }
  }

  const doneMonths = opts.monthComplete ? months : months.slice(0, -1);
  let monthlySignal = false;
  let monthlyBreakout: Decimal | null = null;
  const mma = lastAvg(doneMonths, p.monthlyMaMonths);
  if (mma !== null && (doneMonths[doneMonths.length - 1] as Decimal).gt(mma)) {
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
