import { DateTime } from "luxon";
import { easternDate, easternInstant, nextTradingDay, tradingDay } from "../../src/lib/calendar";

// 页面上的时刻怎么写（docs/wiring.md"场景约定"）：一律按美东时间，写成 YYYY-MM-DD HH:mm（24 小时制）。锁定用例按这个写法找。
export function easternMinute(instant: string | Date): string {
  const dt = typeof instant === "string" ? DateTime.fromISO(instant, { zone: "utc" }) : DateTime.fromJSDate(instant, { zone: "utc" });
  return dt.setZone("America/New_York").toFormat("yyyy-MM-dd HH:mm");
}

/**
 * 某一刻之后的"下一个常规时段结束"（plan 4.6 console:bound：确认的有效期到这一刻）：常规时段按交易所的日历，
 * 正常日 16:00、半日市 13:00（美东）收盘；当天是交易日且还没收盘就是当天收盘，否则是下一个交易日的收盘。
 * 跨周末、休市、半日市都按 src/lib/calendar 的内置日历算（地基返修 a5 F21）。
 */
export function nextSessionEnd(at: Date): Date {
  let day = easternDate(at);
  const today = tradingDay(day);
  if (today.isTradingDay && today.close && easternInstant(day, today.close).getTime() > at.getTime()) return easternInstant(day, today.close);
  day = nextTradingDay(day);
  const next = tradingDay(day);
  if (!next.close) throw new Error(`${day} 没有收盘时间`);
  return easternInstant(day, next.close);
}
