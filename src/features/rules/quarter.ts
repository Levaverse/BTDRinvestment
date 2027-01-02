import { createHash } from "node:crypto";
import { DateTime } from "luxon";

// 规范化季度（第 3 轮审查 F2–F5，docs/decisions/rules.md"规范化季度"）。
// W-07 的期间是自由文字（2027-Q2、2027Q2、Q2 2027……）。rules 里凡是按季度做的事——选报告期、读取事实、按季度取最新值、
// 标记红线事件、生成 W-04 通知键——都先把期间解析成这里的 Quarter，只用它比较和拼编号；解析不了的按缺数处理。
// 原期间文字只留在给人看的正文里。

export type Quarter = { readonly year: number; readonly q: 1 | 2 | 3 | 4 };

// 认的写法（不分大小写，年份 4 位，中间可有空格、-、_、/ 之一）：2027-Q2、2027Q2、2027 Q2、FY2027-Q2、Q2 2027、Q2-2027、Q2 FY2027、2Q2027、2Q 2027。
// 季度末日期（2027-06-30）、半年、月份、全年这里不认：说不清是不是一个季度的数。时点数（AS_OF_DATE_KEYS）的季度末日期例外，见 factQuarter。
const SEP = String.raw`\s*[-_/ ]?\s*`;
const YEAR_FIRST = new RegExp(String.raw`^(?:FY)?(\d{4})${SEP}Q([1-4])$`, "i");
const QUARTER_FIRST = new RegExp(String.raw`^(?:Q([1-4])|([1-4])Q)${SEP}(?:FY)?(\d{4})$`, "i");

export function parseQuarter(period: string | null | undefined): Quarter | null {
  const p = (period ?? "").trim();
  let m = YEAR_FIRST.exec(p);
  if (m) return { year: Number(m[1]), q: Number(m[2]) as Quarter["q"] };
  m = QUARTER_FIRST.exec(p);
  if (m) return { year: Number(m[3]), q: Number(m[1] ?? m[2]) as Quarter["q"] };
  return null;
}

/** 时点数：报的是某一天的余额比率，季度末那天就是那一季（第 8 轮审查 F3）。 */
export const AS_OF_DATE_KEYS: ReadonlySet<string> = new Set(["current_ratio"]);

/** 某个事实的期间是哪一季：parseQuarter 之外，时点数的季度末日期（03-31、06-30、09-30、12-31）也认。 */
export function factQuarter(key: string, period: string): Quarter | null {
  const parsed = parseQuarter(period);
  if (parsed || !AS_OF_DATE_KEYS.has(key)) return parsed;
  const m = /^(\d{4})-(03-31|06-30|09-30|12-31)$/.exec(period.trim());
  return m ? { year: Number(m[1]), q: (Number((m[2] as string).slice(0, 2)) / 3) as Quarter["q"] } : null;
}

/** 规范写法 2027-Q2：事件编号、原因里用。 */
export const quarterLabel = (x: Quarter): string => `${x.year}-Q${x.q}`;

/** 往后（负数往前）数 n 季。 */
export function addQuarters(x: Quarter, n: number): Quarter {
  const i = x.year * 4 + (x.q - 1) + n;
  return { year: Math.floor(i / 4), q: ((i % 4) + 1) as Quarter["q"] };
}

/** 某一天（ISO 日期）落在哪一季。 */
export const quarterOfDate = (iso: string): Quarter => ({ year: Number(iso.slice(0, 4)), q: Math.ceil(Number(iso.slice(5, 7)) / 3) as Quarter["q"] });

/** 先比年再比季。 */
export const compareQuarter = (a: Quarter, b: Quarter): number => a.year - b.year || a.q - b.q;

export const sameQuarter = (a: Quarter | null, b: Quarter | null): boolean => a !== null && b !== null && compareQuarter(a, b) === 0;

/** 季度最后一天（ISO 日期）。 */
export const quarterEnd = (x: Quarter): string => DateTime.utc(x.year, x.q * 3, 1).endOf("month").toISODate() as string;

/** 给人看的季度：规范写法，披露原文写法不同时附上原文（通知正文保留原期间文字）。 */
export function quarterText(x: Quarter, raw: readonly string[]): string {
  const label = quarterLabel(x);
  const others = [...new Set(raw.map((r) => r.trim()))].filter((r) => r !== label);
  return others.length === 0 ? label : `${label}（披露写作 ${others.map((r) => `"${r}"`).join("、")}）`;
}

// W-04 事件键：^[a-z0-9][a-z0-9:._-]*$，最长 200（src/lib/notify/outbox.ts）。
const SAFE_PART = /^[a-z0-9._-]+$/;
const KEY_MAX = 200;
const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * 拼一个合 W-04 格式的稳定事件键：各段转小写；某段含格式外的字符（空格、斜杠、中文……）就换成 h-<原文的 16 位摘要>，
 * 同一输入总得到同一个键；整键超长时截短并接上整键的摘要。原来就合格式的键（例如披露编号）拼出来和以前一样。
 */
export function noticeKey(prefix: string, ...parts: string[]): string {
  const segs = [prefix, ...parts].map((p) => {
    const low = p.toLowerCase();
    return SAFE_PART.test(low) ? low : `h-${digest(p)}`;
  });
  const key = segs.join(":");
  if (key.length <= KEY_MAX) return key;
  return `${key.slice(0, KEY_MAX - 18)}:${digest(key)}`;
}
