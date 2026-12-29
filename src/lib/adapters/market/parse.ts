import Decimal from "decimal.js";
import type { HttpResponse } from "../http";
import { parseJson } from "../transport";

// Tiingo 与 Alpaca 的解析（provider-variants 第 4、5 节）。纯函数。
export type Bar = { date: string; close: string; adjClose: string };
export type Read<T> = { ok: true; value: T } | { ok: false; reason: string };

const pos = (v: unknown): string | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? new Decimal(v).toFixed() : typeof v === "string" && /^\d+(\.\d+)?$/.test(v) && new Decimal(v).gt(0) ? v : null);

/** TI-01：令牌只放请求头，不进网址。 */
export const tiingoHeaders = (token: string) => ({ Authorization: `Token ${token}`, "Content-Type": "application/json" });

/** TI-02、TI-04、TI-05：非 200 一律失败；不是数组就拒绝；缺数或收盘价不大于 0 的那天不给值（调用方标"无法判断"，不用旧数据顶替）。 */
export function parseTiingoDaily(res: HttpResponse): Read<Bar[]> {
  if (res.timedOut) return { ok: false, reason: "timeout" };
  if (res.status !== 200) return { ok: false, reason: `http-${res.status}` };
  const json = parseJson(res.text);
  if (!json.ok) return { ok: false, reason: "not-json" };
  if (!Array.isArray(json.value)) return { ok: false, reason: "not-array" };
  const bars: Bar[] = [];
  for (const r of json.value as Array<Record<string, unknown>>) {
    const close = pos(r.close);
    const adj = pos(r.adjClose);
    const date = typeof r.date === "string" ? r.date.slice(0, 10) : null;
    if (date && close && adj) bars.push({ date, close, adjClose: adj });
  }
  return { ok: true, value: bars };
}

/** AL-01：只用请求头。 */
export const alpacaHeaders = (key: string, secret: string) => ({ "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret });

/** AL-03、AL-04：每次明写 feed=sip、adjustment=all，缺了就在发出前拦下。 */
export function alpacaBarsQuery(q: Record<string, string>): Read<string> {
  if (q.feed !== "sip") return { ok: false, reason: "feed-must-be-explicit" };
  if (q.adjustment !== "all") return { ok: false, reason: "adjustment-must-be-all" };
  if (!q.symbols || q.timeframe !== "1Day") return { ok: false, reason: "symbols-and-timeframe" };
  return { ok: true, value: new URLSearchParams(q).toString() };
}

/** AL-02、AL-05：多代码接口的形状（bars 是以代码为键的对象）；单代码形状拒绝；按 next_page_token 合并。 */
export function parseAlpacaBarsPage(res: HttpResponse, symbol = "BTDR"): Read<{ bars: Bar[]; next: string | null }> {
  if (res.timedOut) return { ok: false, reason: "timeout" };
  const json = parseJson(res.text);
  if (res.status !== 200) {
    const code = json.ok ? (json.value as { code?: unknown })?.code : null;
    return { ok: false, reason: code === 42210000 ? "too-recent" : `http-${res.status}` };
  }
  if (!json.ok) return { ok: false, reason: "not-json" };
  const b = json.value as { bars?: unknown; next_page_token?: unknown };
  if (!b.bars || typeof b.bars !== "object" || Array.isArray(b.bars)) return { ok: false, reason: "single-symbol-shape" };
  const list = (b.bars as Record<string, unknown>)[symbol];
  const bars: Bar[] = [];
  for (const r of Array.isArray(list) ? (list as Array<Record<string, unknown>>) : []) {
    const c = pos(r.c);
    if (typeof r.t === "string" && c) bars.push({ date: r.t.slice(0, 10), close: c, adjClose: c });
  }
  return { ok: true, value: { bars, next: typeof b.next_page_token === "string" && b.next_page_token ? b.next_page_token : null } };
}

/** 把一个时间字符串（可能带纳秒）解析成毫秒：只保留到毫秒。 */
export function parseNanoTime(t: string): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?Z$/.exec(t);
  if (!m) return null;
  const ms = m[2] ? m[2].slice(0, 4).padEnd(4, "0") : ".000";
  const d = new Date(m[1] + ms + "Z");
  return Number.isNaN(d.getTime()) ? null : d;
}

/** AL-06：ap 或 bp 为 0 表示没有挂单，不可用；时间按纳秒解析。 */
export type ReferenceQuote = { bid: string; ask: string; mid: string; at: string; spreadPct: string };
export function parseAlpacaQuote(res: HttpResponse, symbol = "BTDR"): Read<ReferenceQuote> {
  if (res.timedOut) return { ok: false, reason: "timeout" };
  if (res.status !== 200) return { ok: false, reason: `http-${res.status}` };
  const json = parseJson(res.text);
  if (!json.ok) return { ok: false, reason: "not-json" };
  const q = ((json.value as { quotes?: Record<string, unknown> })?.quotes?.[symbol] ?? null) as Record<string, unknown> | null;
  if (!q) return { ok: false, reason: "no-quote" };
  const ask = pos(q.ap);
  const bid = pos(q.bp);
  const at = typeof q.t === "string" ? parseNanoTime(q.t) : null;
  if (!ask || !bid) return { ok: false, reason: "zero-side" };
  if (!at) return { ok: false, reason: "bad-time" };
  // 买价高于卖价（倒挂）是异常报价，价差会是负数，不能拿去和价差上限比（plan 2.6，第三次审查 F12）。买卖价相等照常。
  if (new Decimal(bid).gt(ask)) return { ok: false, reason: "crossed" };
  const mid = new Decimal(ask).plus(bid).div(2);
  return { ok: true, value: { bid, ask, mid: mid.toFixed(2), at: at.toISOString(), spreadPct: new Decimal(ask).minus(bid).div(mid).mul(100).toFixed(4) } };
}

/** AL-07：close 早于 16:00 就按提前收盘；空数组表示休市。 */
export type CalendarDay = { date: string; open: string; close: string; halfDay: boolean };
export function parseAlpacaCalendar(body: unknown): CalendarDay[] {
  if (!Array.isArray(body)) return [];
  return (body as Array<Record<string, unknown>>)
    .filter((d) => typeof d.date === "string" && typeof d.open === "string" && typeof d.close === "string")
    .map((d) => ({ date: d.date as string, open: d.open as string, close: d.close as string, halfDay: (d.close as string) < "16:00" }));
}
