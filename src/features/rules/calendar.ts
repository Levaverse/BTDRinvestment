import { addTradingDays, BUILTIN, CalendarUnavailableError, isTradingDay } from "@/lib/calendar";

// rules 查交易日历只走这里（第 5 轮审查 F1、F2，docs/decisions/rules.md"交易日历查询"）。
// 内置日历（地基 src/lib/calendar）只覆盖 BUILTIN.first 到 BUILTIN.last，超出就抛 CalendarUnavailableError。这里的查询不抛这个错：
// 日历覆盖不到（早于起点或晚于终点）时返回 null，表示"不可用"。调用方把 null 当作这一项证据缺失，只拦依赖它的那一档买入或那一条周线理由；
// 红线停买、红线与基本面卖出理由不依赖日历，照常成立并提交。日期写法不对之类的其他错误照旧抛出（那是调用方写错了，不是日历不够）。
// 本目录其他文件不直接 import 地基的 tradingDay、isTradingDay、addTradingDays、nextTradingDay、previousTradingDay、tradingDaysBetween（calendar.test.ts 核对）。

/** 内置日历覆盖的范围（含两端）。 */
export const CALENDAR_RANGE: { first: string; last: string } = { first: BUILTIN.first, last: BUILTIN.last };

/** 这一天在不在内置日历里。 */
export const covered = (day: string): boolean => day >= BUILTIN.first && day <= BUILTIN.last;

function orUnavailable<T>(query: () => T): T | null {
  try {
    return query();
  } catch (e) {
    if (e instanceof CalendarUnavailableError) return null;
    throw e;
  }
}

/** 是不是交易日；日历覆盖不到为 null。 */
export const tradingOn = (day: string): boolean | null => orUnavailable(() => isTradingDay(day));

/** 往后（n > 0）或往前（n < 0）数 n 个交易日；数的途中越出日历为 null。 */
export const shiftTrading = (day: string, n: number): string | null => orUnavailable(() => addTradingDays(day, n));

/** 下一个交易日；日历覆盖不到为 null。 */
export const nextTrading = (day: string): string | null => shiftTrading(day, 1);

/** 上一个交易日；日历覆盖不到为 null。 */
export const previousTrading = (day: string): string | null => shiftTrading(day, -1);
