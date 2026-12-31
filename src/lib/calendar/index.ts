import { DateTime } from "luxon";
import { CALENDAR_RANGE, EARLY_CLOSES, HOLIDAYS } from "./nyse";

// 美东交易日历（时区固定 America/New_York，夏令时由 luxon 处理）。超出内置范围就抛错，调用方不下单（W-14）。
export const ZONE = "America/New_York";

export class CalendarUnavailableError extends Error {
  constructor(date: string) {
    super(`交易日历没有 ${date} 这一天`);
    this.name = "CalendarUnavailableError";
  }
}

export type Calendar = { holidays: ReadonlySet<string>; earlyCloses: ReadonlySet<string>; first: string; last: string };
export const BUILTIN: Calendar = { holidays: HOLIDAYS, earlyCloses: EARLY_CLOSES, ...CALENDAR_RANGE };

export type TradingDay = { date: string; isTradingDay: boolean; halfDay: boolean; open: string | null; close: string | null };

function check(date: string, cal: Calendar): DateTime {
  const d = DateTime.fromISO(date, { zone: ZONE });
  if (!d.isValid || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("日期要写成 YYYY-MM-DD");
  if (date < cal.first || date > cal.last) throw new CalendarUnavailableError(date);
  return d;
}

/** 某个时刻在美东是哪一天（UTC 时间 → 美东交易日）。 */
export function easternDate(instant: Date | string): string {
  const dt = typeof instant === "string" ? DateTime.fromISO(instant, { zone: "utc" }) : DateTime.fromJSDate(instant, { zone: "utc" });
  return dt.setZone(ZONE).toISODate() ?? "";
}

export function tradingDay(date: string, cal: Calendar = BUILTIN): TradingDay {
  const d = check(date, cal);
  const weekend = d.weekday >= 6;
  const isTradingDay = !weekend && !cal.holidays.has(date);
  const halfDay = isTradingDay && cal.earlyCloses.has(date);
  return { date, isTradingDay, halfDay, open: isTradingDay ? "09:30" : null, close: isTradingDay ? (halfDay ? "13:00" : "16:00") : null };
}

export const isTradingDay = (date: string, cal: Calendar = BUILTIN): boolean => tradingDay(date, cal).isTradingDay;

/** 往后（n > 0）或往前（n < 0）数 n 个交易日；n = 0 时要求当天就是交易日。 */
export function addTradingDays(date: string, n: number, cal: Calendar = BUILTIN): string {
  if (!Number.isInteger(n)) throw new Error("天数要是整数");
  let d = check(date, cal);
  if (n === 0) {
    if (!isTradingDay(date, cal)) throw new Error(`${date} 不是交易日`);
    return date;
  }
  const dir = n > 0 ? 1 : -1;
  let left = Math.abs(n);
  while (left > 0) {
    d = d.plus({ days: dir });
    const iso = d.toISODate() ?? "";
    if (isTradingDay(iso, cal)) left -= 1;
  }
  return d.toISODate() ?? "";
}

export const nextTradingDay = (date: string, cal: Calendar = BUILTIN): string => addTradingDays(date, 1, cal);
export const previousTradingDay = (date: string, cal: Calendar = BUILTIN): string => addTradingDays(date, -1, cal);

/** [from, to] 之间的交易日个数（含两端）。 */
export function tradingDaysBetween(from: string, to: string, cal: Calendar = BUILTIN): number {
  let d = check(from, cal);
  const end = check(to, cal);
  let count = 0;
  while (d <= end) {
    if (isTradingDay(d.toISODate() ?? "", cal)) count += 1;
    d = d.plus({ days: 1 });
  }
  return count;
}

/** 下单时段（plan 2.6 第 7 项）：美东 10:00 到 15:30；半日市 10:00 到 12:30；休市返回 null。 */
export function orderWindow(date: string, cal: Calendar = BUILTIN, start = "10:00", end = "15:30", halfDayEnd = "12:30"): { start: Date; end: Date } | null {
  const day = tradingDay(date, cal);
  if (!day.isTradingDay) return null;
  const at = (hm: string) => {
    const [h, m] = hm.split(":").map(Number);
    return DateTime.fromISO(date, { zone: ZONE }).set({ hour: h, minute: m, second: 0, millisecond: 0 }).toJSDate();
  };
  return { start: at(start), end: at(day.halfDay ? halfDayEnd : end) };
}

/** 现在能不能下单：在时段里（含两端）。日历取不到时抛错。 */
export function inOrderWindow(instant: Date, cal: Calendar = BUILTIN): boolean {
  const w = orderWindow(easternDate(instant), cal);
  return !!w && instant >= w.start && instant <= w.end;
}

/** 美东某天某时刻 → UTC 时刻。 */
export function easternInstant(date: string, hm: string): Date {
  const [h, m] = hm.split(":").map(Number);
  return DateTime.fromISO(date, { zone: ZONE }).set({ hour: h, minute: m, second: 0, millisecond: 0 }).toJSDate();
}
