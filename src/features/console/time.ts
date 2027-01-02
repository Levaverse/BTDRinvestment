import { DateTime } from "luxon";
import { easternDate, easternInstant, nextTradingDay, tradingDay, ZONE } from "@/lib/calendar";

/** 页面上的时刻一律按美东时间写成 YYYY-MM-DD HH:mm（docs/wiring.md"场景约定·页面上的时刻"）。 */
export function easternMinute(instant: string | Date): string {
  const dt = typeof instant === "string" ? DateTime.fromISO(instant, { zone: "utc" }) : DateTime.fromJSDate(instant, { zone: "utc" });
  return dt.isValid ? dt.setZone(ZONE).toFormat("yyyy-MM-dd HH:mm") : "—";
}

/**
 * 卖出确认的有效期（plan 4.6 console:bound）：某一刻之后的下一个常规时段结束。
 * 当天是交易日且还没收盘就是当天收盘（正常日 16:00、半日市 13:00，美东），否则是下一个交易日的收盘；按内置日历，跨周末与休市。
 * 日历取不到时 tradingDay 抛错，调用方不提交。
 */
export function nextSessionEnd(at: Date): Date {
  let day = easternDate(at);
  const today = tradingDay(day);
  if (today.isTradingDay && today.close) {
    const close = easternInstant(day, today.close);
    if (close.getTime() > at.getTime()) return close;
  }
  day = nextTradingDay(day);
  const next = tradingDay(day);
  if (!next.close) throw new Error("next-session-unknown");
  return easternInstant(day, next.close);
}
