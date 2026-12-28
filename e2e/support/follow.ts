import { DateTime } from "luxon";
import { isTradingDay } from "../../src/lib/calendar";

// 跟投页上的预计时间（CR-005）：美股常规时段约 5 分钟看到转账，其他时间约 1 小时；再过这条链的最终确认时间确认到账。
// 按测试运行时的真实美东时间算出页面应当显示的那一句。
export function expectedEta(finalityMinutes: number, now = new Date()): string {
  const ny = DateTime.fromJSDate(now).setZone("America/New_York");
  const day = ny.toISODate() ?? "";
  const minutes = ny.hour * 60 + ny.minute;
  const regular = isTradingDay(day) && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
  return `预计约 ${regular ? "5 分钟" : "1 小时"}内看到你的转账，再约 ${finalityMinutes} 分钟确认到账`;
}
