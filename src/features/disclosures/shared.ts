import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import type { FilingRow } from "@/lib/adapters/edgar/parse";
import { easternDate, isTradingDay, ZONE } from "@/lib/calendar";
import { Deferred } from "@/lib/runner/types";

// disclosures 板块内部共用的小工具：哈希、发布时间、排程时刻、外呼中断的分类。

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** 整份披露的原文哈希：各附件按文件名排好，"文件名:附件哈希"逐行拼起来再算一次。附件没变，哈希就不变。 */
export function filingHash(docs: Array<{ name: string; sha256: string }>): string {
  return sha256([...docs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((d) => `${d.name}:${d.sha256}`).join("\n"));
}

/**
 * 发布时间（SEC-05）：受理时间带时区的照写；不带时区的按美东理解（站长 FAQ）；没有受理时间就用提交日期的美东零点。
 * 只用来排序、展示和"回执之后有没有新披露"的核对（W-20），去重靠文件编号。读不出来返回 null。
 */
export function filedAt(row: Pick<FilingRow, "acceptance" | "zone" | "filingDate">): string | null {
  const parsed = row.acceptance
    ? row.zone === "utc"
      ? DateTime.fromISO(row.acceptance, { setZone: true })
      : DateTime.fromISO(row.acceptance, { zone: ZONE })
    : DateTime.fromISO(row.filingDate, { zone: ZONE });
  return parsed.isValid ? parsed.toUTC().toISO() : null;
}

/** 美东时刻 HH:MM，落在 5 分钟的 runner 轮次上（runner 每 5 分钟一轮，见 src/lib/runner/missed.ts）。 */
export function easternSlot(now: Date): { day: string; hhmm: string } {
  const t = DateTime.fromJSDate(now, { zone: ZONE });
  const minute = Math.floor(t.minute / 5) * 5;
  return { day: easternDate(now), hhmm: `${String(t.hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
}

/** plan 1.4：交易日 08:00、12:00、16:30、20:00 查新披露。 */
export const SCAN_TIMES = ["08:00", "12:00", "16:30", "20:00"] as const;

export function isTradingDaySafe(day: string): boolean {
  try {
    return isTradingDay(day);
  } catch {
    // 日历取不到（W-14 抛错）：按到点处理，多扫一次只多一次清单请求。
    return true;
  }
}

/** 连不上服务（fetch 抛出带网络错误码的异常）。程序异常、环境护栏错误不在其中，照旧抛给 runner。 */
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
const codeOf = (v: unknown): unknown => (v && typeof v === "object" ? (v as { code?: unknown }).code : undefined);
export function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = codeOf(error) ?? codeOf((error as { cause?: unknown }).cause);
  return typeof code === "string" && NETWORK_CODES.has(code);
}

export type Interruption = "rate-limited" | "network";

/** 外呼被限频推迟（http.ts 抛 Deferred）或连不上：返回中断原因；别的异常照旧抛出。 */
export async function guarded<T>(call: () => Promise<T>): Promise<T | { interrupted: Interruption }> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof Deferred) return { interrupted: "rate-limited" };
    if (isNetworkError(error)) return { interrupted: "network" };
    throw error;
  }
}

export const isInterrupted = (v: unknown): v is { interrupted: Interruption } => !!v && typeof v === "object" && "interrupted" in v;
