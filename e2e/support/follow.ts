import { DateTime } from "luxon";
import { tradingDay } from "../../src/lib/calendar";

// 跟投页上的预计时间（CR-005）：美股常规时段约 5 分钟看到转账，其他时间约 1 小时；再过这条链的最终确认时间确认到账。
// 按测试运行时的真实美东时间算出页面应当显示的那一句。常规时段的开收盘取共享日历（半日市 13:00 收盘，第二次审查 F12）。
export function expectedEta(finalityMinutes: number, now = new Date()): string {
  const ny = DateTime.fromJSDate(now).setZone("America/New_York");
  const day = tradingDay(ny.toISODate() ?? "");
  const minutes = ny.hour * 60 + ny.minute;
  const at = (hm: string | null) => (hm ? Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5)) : NaN);
  const regular = day.isTradingDay && minutes >= at(day.open) && minutes < at(day.close);
  return `预计约 ${regular ? "5 分钟" : "1 小时"}内看到你的转账，再约 ${finalityMinutes} 分钟确认到账`;
}
