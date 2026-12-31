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

// follow:approved-view 的份额那一项（独立审查 r2 F1）。在浏览器里跑（label.evaluate(shareItemText)），不引用外面的变量：
// label 是名称表 invest.share（文字正好是"份额"）的那个元素。下一个兄弟元素里有数时，那一项就是它（<dt>份额</dt><dd>…</dd>、
// <span>份额</span><span>…</span>）；否则是往上第一个有数的祖先元素（标签所在的行），去掉标签文字（<p><span>份额</span>（占总本金）：27.78%</p>）。
export function shareItemText(label: Element): string {
  const textOf = (e: Element) => (e as HTMLElement).innerText;
  const next = label.nextElementSibling;
  if (next && /\d/.test(textOf(next))) return textOf(next);
  for (let row = label.parentElement; row; row = row.parentElement) {
    if (/\d/.test(textOf(row))) return textOf(row).replace(textOf(label), "");
  }
  return "";
}

const NUM = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const TOKEN = new RegExp(String.raw`[+＋]?(${NUM})(?:\s*([%％])|\s*[/／]\s*[+＋]?(${NUM}))?`, "g");
/** 百分数至多几位小数：计划 FollowLock 的份额存 12 位小数，即百分数 10 位。 */
export const SHARE_PERCENT_MAX_DECIMALS = 10;
const exactDecimal = (s: string) => {
  const [whole = "", frac = ""] = s.replace(/,/g, "").split(".");
  return { n: BigInt(whole + frac), scale: 10n ** BigInt(frac.length) };
};

/**
 * 份额那一项的文字是不是正好写了份额 numerator ÷ denominator（独立审查 r2 F1）。那一项里只能有一个数：
 * 分数（分子 / 分母，等值即可，小数位、千分位、全角斜杠不限）；或百分数（% ％），末尾的 0 不算位数，
 * 至少 1 位、至多 SHARE_PERCENT_MAX_DECIMALS 位小数，等于份额四舍五入或截断到它写的位数。可带正号 + ＋。
 * 有负号类字符（- − － ﹣ ‐ ‑ ‒ – ± ∓）、别的数、不带 % 的小数、数后面紧接着 % ‰ / 或 .数字 的，都不算。
 */
export function isShareOf(item: string, numerator: bigint, denominator: bigint): boolean {
  if (/[-−－﹣‐‑‒–±∓]/.test(item)) return false;
  const found = [...item.matchAll(TOKEN)];
  if (found.length !== 1) return false;
  const m = found[0]!;
  if (/^[%％‰/／]|^[.,]\d/.test(item.slice((m.index ?? 0) + m[0].length))) return false;
  if (m[3]) {
    const [a, b] = [exactDecimal(m[1] ?? ""), exactDecimal(m[3])];
    return b.n !== 0n && a.n * b.scale * denominator === b.n * a.scale * numerator;
  }
  if (!m[2]) return false;
  const [whole = "", frac = ""] = (m[1] ?? "").replace(/,/g, "").split(".");
  const digits = frac.replace(/0+$/, "");
  if (digits.length < 1 || digits.length > SHARE_PERCENT_MAX_DECIMALS) return false;
  const scaled = 100n * numerator * 10n ** BigInt(digits.length);
  const shown = BigInt(whole + digits);
  return shown === scaled / denominator || shown === (2n * scaled + denominator) / (2n * denominator);
}
