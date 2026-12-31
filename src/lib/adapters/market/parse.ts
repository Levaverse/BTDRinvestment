import Decimal from "decimal.js";
import { isoInstant } from "@/lib/contracts/common";
import type { HttpResponse } from "../http";
import { parseJson } from "../transport";

// Tiingo 与 Alpaca 的解析（provider-variants 第 4、5 节）。纯函数。
export type Bar = { date: string; close: string; adjClose: string };
export type Read<T> = { ok: true; value: T } | { ok: false; reason: string };

const pos = (v: unknown): string | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? new Decimal(v).toFixed() : typeof v === "string" && /^\d+(\.\d+)?$/.test(v) && new Decimal(v).gt(0) ? v : null);

/**
 * 中间价与价差（plan 2.1、2.6 第 8 项，第四次审查 F2）：中间价不提前舍入到分（2.99/3.00 的中间价是 2.995，限价才在 2.1 那一步向下取分）；
 * 至少写两位小数，所以整分的中间价仍是 "3.00"。价差百分比也不提前取四位，按精确值、除不尽时向上进位，略超 2% 的不会被压到门槛内。
 */
const Exact = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_UP });
const atLeast = (d: Decimal, places: number) => d.toFixed(Math.max(places, d.decimalPlaces()));
export function midAndSpread(bid: Decimal.Value, ask: Decimal.Value): { mid: string; spreadPct: string } {
  const b = new Exact(bid);
  const a = new Exact(ask);
  const mid = a.plus(b).div(2);
  return { mid: atLeast(mid, 2), spreadPct: atLeast(a.minus(b).div(mid).mul(100), 4) };
}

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
  for (const r of json.value as unknown[]) {
    // 数组里混进 null 或不是对象的元素：形状不对，这一源无法判断（第四次审查 F14），不抛异常中止两源读取。
    if (!r || typeof r !== "object" || Array.isArray(r)) return { ok: false, reason: "bad-row" };
    const row = r as Record<string, unknown>;
    const close = pos(row.close);
    const adj = pos(row.adjClose);
    const date = typeof row.date === "string" ? row.date.slice(0, 10) : null;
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
  // 这个代码没有数据时多代码接口不列它（当作这一页没有日线）；列了却不是数组、或某一行不是对象，形状不对（第四次审查 F12）。
  const list = (b.bars as Record<string, unknown>)[symbol];
  if (list !== undefined && !Array.isArray(list)) return { ok: false, reason: "bars-not-array" };
  // 下一页游标只能没有、为 null 或是字符串；别的写法判不了是不是最后一页（第四次审查 F12）。
  const token = b.next_page_token;
  if (token !== undefined && token !== null && typeof token !== "string") return { ok: false, reason: "bad-page-token" };
  const bars: Bar[] = [];
  for (const r of (list ?? []) as unknown[]) {
    if (!r || typeof r !== "object" || Array.isArray(r)) return { ok: false, reason: "bad-row" };
    const row = r as Record<string, unknown>;
    const c = pos(row.c);
    if (typeof row.t === "string" && c) bars.push({ date: row.t.slice(0, 10), close: c, adjClose: c });
  }
  return { ok: true, value: { bars, next: typeof token === "string" && token ? token : null } };
}

/** 把一个时间字符串（可能带纳秒）解析成毫秒：只保留到毫秒。不存在的日历日（2027-02-29）、24 点读不出（第 12 轮审查 F1 举一反三）。 */
export function parseNanoTime(t: string): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?Z$/.exec(t);
  if (!m) return null;
  const ms = m[2] ? m[2].slice(0, 4).padEnd(4, "0") : ".000";
  const at = isoInstant(m[1] + ms + "Z");
  return at === null ? null : new Date(at);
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
  const { mid, spreadPct } = midAndSpread(bid, ask);
  return { ok: true, value: { bid, ask, mid, at: at.toISOString(), spreadPct } };
}

/** AL-07：close 早于 16:00 就按提前收盘；空数组表示休市。不是数组、或有一天的日期、开收盘时间写法不对，都算取不到日历（返回 null，第四次审查 F13）。 */
export type CalendarDay = { date: string; open: string; close: string; halfDay: boolean };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export function parseAlpacaCalendar(body: unknown): CalendarDay[] | null {
  if (!Array.isArray(body)) return null;
  const days: CalendarDay[] = [];
  for (const d of body as unknown[]) {
    const r = (d && typeof d === "object" && !Array.isArray(d) ? d : {}) as Record<string, unknown>;
    if (typeof r.date !== "string" || !DATE.test(r.date) || typeof r.open !== "string" || !HHMM.test(r.open) || typeof r.close !== "string" || !HHMM.test(r.close) || r.close <= r.open) return null;
    days.push({ date: r.date, open: r.open, close: r.close, halfDay: r.close < "16:00" });
  }
  return days;
}
