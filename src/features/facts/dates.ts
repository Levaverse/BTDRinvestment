import { DateTime } from "luxon";

// 期间与日期：季度写 2026-Q3；原文里的日期只认写全的（月日年），别的写法不猜。
export const PERIOD = /^(\d{4})-Q([1-4])$/;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH = `(${MONTHS.join("|")}|${MONTHS.map((m) => m.slice(0, 3)).join("|")}|sept)\\.?`;
const MDY = new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "gi");
const DMY = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH},?\\s+(\\d{4})\\b`, "gi");
const ISO = /\b(\d{4})-(\d{2})-(\d{2})\b/g;

const monthOf = (name: string) => MONTHS.findIndex((m) => m.startsWith(name.toLowerCase().slice(0, 3))) + 1;
export const validDate = (v: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(v) && DateTime.fromISO(v, { zone: "utc" }).isValid;
const make = (y: string, m: number, d: string): string[] => {
  const v = `${y}-${String(m).padStart(2, "0")}-${d.padStart(2, "0")}`;
  return validDate(v) ? [v] : [];
};

/** 文字里写全的日期，按出现顺序（同一种写法内）。 */
export function datesIn(text: string): string[] {
  return [
    ...[...text.matchAll(MDY)].flatMap((m) => make(m[3] ?? "", monthOf(m[1] ?? ""), m[2] ?? "")),
    ...[...text.matchAll(DMY)].flatMap((m) => make(m[3] ?? "", monthOf(m[2] ?? ""), m[1] ?? "")),
    ...[...text.matchAll(ISO)].flatMap((m) => make(m[1] ?? "", Number(m[2]), m[3] ?? "")),
  ];
}

/** 文字里写全的日期和它在文字里的位置（按位置排序），用来看日期前面是什么说法（地基修订 10：融资事件日期）。 */
export function datesAt(text: string): Array<{ date: string; index: number }> {
  const at = (re: RegExp, pick: (m: RegExpMatchArray) => string[]) => [...text.matchAll(re)].flatMap((m) => pick(m).map((date) => ({ date, index: m.index ?? 0 })));
  return [
    ...at(MDY, (m) => make(m[3] ?? "", monthOf(m[1] ?? ""), m[2] ?? "")),
    ...at(DMY, (m) => make(m[3] ?? "", monthOf(m[2] ?? ""), m[1] ?? "")),
    ...at(ISO, (m) => make(m[1] ?? "", Number(m[2]), m[3] ?? "")),
  ].sort((a, b) => a.index - b.index);
}

/** 去掉日期和季度写法，剩下的数字才可能是数值。 */
export const withoutDates = (text: string): string =>
  text.replace(MDY, " ").replace(DMY, " ").replace(ISO, " ").replace(/\b(Q[1-4]|(first|second|third|fourth) quarter( of)?)\s+(20\d{2})\b/gi, " ").replace(/\b20\d{2}\s*Q[1-4]\b/gi, " ");

const ORDINAL = ["first", "second", "third", "fourth"];
/** 文字里写明的季度（third quarter of 2026、Q3 2026）。 */
export function quartersIn(text: string): string[] {
  return [
    ...[...text.matchAll(/\b(first|second|third|fourth) quarter(?: of)?(?: fiscal(?: year)?)?\s+(20\d{2})\b/gi)].map((m) => `${m[2]}-Q${ORDINAL.indexOf((m[1] ?? "").toLowerCase()) + 1}`),
    ...[...text.matchAll(/\bQ([1-4])\s+(20\d{2})\b/gi)].map((m) => `${m[2]}-Q${m[1]}`),
  ];
}

export const quarterOf = (date: string): string => `${date.slice(0, 4)}-Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;
export function quarterEnd(period: string): string {
  const m = PERIOD.exec(period);
  if (!m) throw new Error("period-format");
  return DateTime.utc(Number(m[1]), Number(m[2]) * 3, 1).endOf("month").toISODate() ?? "";
}
export function addQuarters(period: string, n: number): string {
  const m = PERIOD.exec(period);
  if (!m) throw new Error("period-format");
  const i = Number(m[1]) * 4 + Number(m[2]) - 1 + n;
  return `${Math.floor(i / 4)}-Q${(i % 4) + 1}`;
}
export const plusDays = (date: string, n: number): string => DateTime.fromISO(date, { zone: "utc" }).plus({ days: n }).toISODate() ?? "";
/** 上一年同一天（2 月 29 日取 28 日）。 */
export const yearBefore = (date: string): string => DateTime.fromISO(date, { zone: "utc" }).minus({ years: 1 }).toISODate() ?? "";
