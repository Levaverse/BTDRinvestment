import Decimal from "decimal.js";
import { DateTime } from "luxon";
import type { DailyBars } from "@/lib/adapters/market";
import type { Bar, Read } from "@/lib/adapters/market/parse";
import { addTradingDays, easternDate, easternInstant, isTradingDay, nextTradingDay, previousTradingDay, tradingDay, ZONE } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import { enqueueAt } from "@/lib/notify/outbox";
import { Deferred, type JobContext, type JobResult } from "@/lib/runner/types";
import { acknowledged, loadState, transition } from "@/lib/state/system-state";
import { PRIMARY_SOURCE, PriceBarRow, PriceReadingRow, SECONDARY_SOURCE, type Source } from "./db-types";
import { computeIndicators, monthKey, sourcesAgree, weekKey, type DailyClose } from "./indicators";

// prices.daily（plan 1.4"交易日 20:30 取两源日线，算指标"、4.1）：
//   1. 两源各取一段日线（够算 10 个月均线与 13 周高点再往前一周），只留读数日及以前的；
//   2. 日线写进 price_bars（按来源、交易日唯一，改写成这次的复权口径）；复权口径变了（拆合股），库里已有的读数按新口径整体重算；
//   3. 写读数日的那一条 price_readings（按交易日唯一，重跑只改写）：缺数、收盘价为 0、形状不对、两源相差超过 0.5% 都标"无法判断"，不用旧数据顶替；
//   4. 连续 3 个交易日"无法判断"就停买（W-03），通知发起人一次（W-04）。
export const JOB = "prices.daily";
export const SYMBOL = "BTDR";
/** 取多少个日历日的日线：10 个月均线要 10 个月末，周线信号要突破周之前 13 周，留出余量。 */
export const LOOKBACK_DAYS = 450;
/** 连续几个交易日"无法判断"就停买（plan 1.5）。 */
export const PAUSE_AFTER_DAYS = 3;
export const PAUSE_FLAG = "prices-unavailable";
/** 排程：交易日美东 20:30 之后（plan 1.4）。 */
export const DUE_AT = "20:30";

type SourceRead = Read<Bar[]>;

/** 读数日：美东当天已收盘（含半日市）就是当天，否则是上一个交易日。 */
export function readingDay(now: Date): string {
  const today = easternDate(now);
  const t = tradingDay(today);
  if (t.isTradingDay && t.close && now >= easternInstant(today, t.close)) return today;
  return previousTradingDay(today);
}

export function isDue(now: Date): boolean {
  const today = easternDate(now);
  return isTradingDay(today) && now >= easternInstant(today, DUE_AT);
}

/** 读数日是不是这一周（这个月）的最后一个交易日；日历取不到下一个交易日时按"还没走完"处理（不提前确认信号）。 */
function lastOfPeriod(day: string, keyOf: (d: string) => string): boolean {
  try {
    return keyOf(nextTradingDay(day)) !== keyOf(day);
  } catch {
    return false;
  }
}

/** 真实的日历日、写成 YYYY-MM-DD（第 1 轮审查 F4：2026-12-XX、2027-02-30 这类日期不进库）。 */
export function realDate(v: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && DateTime.fromISO(v, { zone: "utc" }).isValid;
}

/**
 * 一源的日线按交易日去重排序，只留 [start, end]。有一条日期不是真实日历日：这一源形状不对（bad-date），
 * 整源按读不到处理，当天照常写"无法判断"、照常判断连续停买，不让写库校验中止整笔事务（第 1 轮审查 F4）。
 */
function series(read: SourceRead, start: string, end: string): { bars: Map<string, Bar> | null; reason: string | null } {
  if (!read.ok) return { bars: null, reason: read.reason };
  if (read.value.some((b) => !realDate(b.date))) return { bars: null, reason: "bad-date" };
  const map = new Map<string, Bar>();
  for (const b of read.value) if (b.date >= start && b.date <= end) map.set(b.date, b);
  return { bars: new Map([...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1))), reason: null };
}

function inputsOf(bars: DailyBars, start: string, end: string): Inputs {
  const p = series(bars.primary, start, end);
  const s = series(bars.secondary, start, end);
  return { primary: p.bars, secondary: s.bars, primaryReason: p.reason, secondaryReason: s.reason };
}

type Inputs = { primary: Map<string, Bar> | null; secondary: Map<string, Bar> | null; primaryReason: string | null; secondaryReason: string | null };

export function buildReading(scope: string, day: string, input: Inputs): PriceReadingRow {
  const p = input.primary?.get(day) ?? null;
  const s = input.secondary?.get(day) ?? null;
  let reason: string | null = null;
  if (!input.primary) reason = `primary-${input.primaryReason ?? "unreadable"}`;
  else if (!input.secondary) reason = `secondary-${input.secondaryReason ?? "unreadable"}`;
  else if (!p) reason = "primary-missing-day";
  else if (!s) reason = "secondary-missing-day";
  else if (!sourcesAgree(p.adjClose, s.adjClose)) reason = "source-mismatch";
  const usable = reason === null;
  const base = {
    scope, produced_by: JOB, trading_day: day,
    close_primary: p?.adjClose ?? null, close_secondary: s?.adjClose ?? null,
    source_primary: PRIMARY_SOURCE, source_secondary: SECONDARY_SOURCE,
    usable, reason,
    high_13w: null, ma_10w: null, ma_10m: null, breakout: null, weekly_signal: false, monthly_signal: false,
  };
  if (!usable || !input.primary) return PriceReadingRow.parse(base);
  const closes: DailyClose[] = [...input.primary.values()].filter((b) => b.date <= day).map((b) => ({ date: b.date, close: b.adjClose }));
  // 信号用到的每个期末收盘都要两源齐全、相差不超过 0.5%（第 3 轮审查 F3）。
  const primary = input.primary;
  const verified = (d: string) => {
    const a = primary.get(d);
    const b = input.secondary?.get(d);
    return !!a && !!b && sourcesAgree(a.adjClose, b.adjClose);
  };
  const ind = computeIndicators(closes, { weekComplete: lastOfPeriod(day, weekKey), monthComplete: lastOfPeriod(day, monthKey), verified });
  return PriceReadingRow.parse({
    ...base,
    high_13w: ind.high13w, ma_10w: ind.ma10w, ma_10m: ind.ma10m, breakout: ind.breakout, weekly_signal: ind.weeklySignal, monthly_signal: ind.monthlySignal,
  });
}

async function upsertReading(db: Queryable, r: PriceReadingRow, now: Date) {
  await db.query(
    `insert into price_readings (scope, produced_by, trading_day, close_primary, close_secondary, source_primary, source_secondary, usable, high_13w, ma_10w, ma_10m, breakout, weekly_signal, monthly_signal, reason, created_at, updated_at)
     values ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16)
     on conflict (scope, trading_day) do update set produced_by = excluded.produced_by, close_primary = excluded.close_primary, close_secondary = excluded.close_secondary,
       source_primary = excluded.source_primary, source_secondary = excluded.source_secondary, usable = excluded.usable, high_13w = excluded.high_13w, ma_10w = excluded.ma_10w,
       ma_10m = excluded.ma_10m, breakout = excluded.breakout, weekly_signal = excluded.weekly_signal, monthly_signal = excluded.monthly_signal, reason = excluded.reason, updated_at = excluded.updated_at`,
    [r.scope, r.produced_by, r.trading_day, r.close_primary, r.close_secondary, r.source_primary, r.source_secondary, r.usable, r.high_13w, r.ma_10w, r.ma_10m, r.breakout, r.weekly_signal, r.monthly_signal, r.reason, now.toISOString()],
  );
}

/** 复权口径有没有变：库里已有的同一天同一源的复权价和这次不同。 */
async function barsRevised(db: Queryable, scope: string, source: Source, bars: Map<string, Bar>, start: string, end: string): Promise<boolean> {
  const stored = (await db.query<{ d: string; adj: string }>("select trading_day::text as d, adj_close::text as adj from price_bars where scope = $1 and source = $2 and trading_day between $3::date and $4::date", [scope, source, start, end])).rows;
  return stored.some((r) => {
    const now = bars.get(r.d);
    return now !== undefined && !sameNumber(r.adj, now.adjClose);
  });
}

async function upsertBars(db: Queryable, scope: string, source: Source, bars: Map<string, Bar>, now: Date): Promise<void> {
  const rows = [...bars.values()].map((b) => PriceBarRow.parse({ scope, produced_by: JOB, trading_day: b.date, source, close: b.close, adj_close: b.adjClose }));
  if (rows.length === 0) return;
  await db.query(
    `insert into price_bars (scope, produced_by, trading_day, source, close, adj_close, created_at, updated_at)
     select $1, $2, d, $3, c, a, $7, $7 from unnest($4::date[], $5::numeric[], $6::numeric[]) as t (d, c, a)
     on conflict (scope, source, trading_day) do update set produced_by = excluded.produced_by, close = excluded.close, adj_close = excluded.adj_close, updated_at = excluded.updated_at`,
    [scope, JOB, source, rows.map((r) => r.trading_day), rows.map((r) => r.close), rows.map((r) => r.adj_close), now.toISOString()],
  );
}

type PastReading = { d: string; usable: boolean; high_13w: string | null; ma_10w: string | null; ma_10m: string | null };

/** 重算后不能比原来少：原来可用的仍要可用，原来有的指标仍要有（第 1 轮审查 F3）。 */
function rebuilt(old: PastReading, next: PriceReadingRow): boolean {
  if (old.usable && !next.usable) return false;
  return (["high_13w", "ma_10w", "ma_10m"] as const).every((k) => old[k] === null || next[k] !== null);
}

/** 两次读到的同一源在重叠的交易日上复权价一致（同一复权口径）。 */
function sameBasis(a: Map<string, Bar> | null, b: Map<string, Bar> | null): boolean {
  if (!a || !b) return false;
  for (const [d, bar] of a) {
    const other = b.get(d);
    if (!other || !sameNumber(bar.adjClose, other.adjClose)) return false;
  }
  return true;
}

const sameNumber = (a: string, b: string) => new Decimal(a).eq(b);

/** 从读数日往前数，连着"无法判断"的交易日有几天、从哪天开始（读不到读数的那天算断开）。 */
async function unusableStreak(db: Queryable, scope: string, day: string): Promise<{ days: number; since: string }> {
  const rows = (await db.query<{ d: string; usable: boolean }>("select trading_day::text as d, usable from price_readings where scope = $1 and trading_day <= $2::date order by trading_day desc limit 60", [scope, day])).rows;
  const byDay = new Map(rows.map((r) => [r.d, r.usable]));
  let days = 0;
  let since = day;
  let d = day;
  for (let i = 0; i < 60; i++) {
    if (byDay.get(d) !== false) break;
    days += 1;
    since = d;
    try {
      d = addTradingDays(d, -1);
    } catch {
      break;
    }
  }
  return { days, since };
}

async function pauseIfStreak(db: Queryable, ctx: JobContext, day: string): Promise<{ streak: number; paused: boolean }> {
  const { days, since } = await unusableStreak(db, ctx.scope, day);
  if (days < PAUSE_AFTER_DAYS) return { streak: days, paused: false };
  const state = await loadState(db, ctx.scope, JOB, true);
  // 同一段连续缺数只停一次：已记过这一段的停买原因、或发起人恢复时已知晓这一段，都不再停（恢复后有新的一段才重新停）。
  if (state.pauseReasons.some((r) => r.flag === PAUSE_FLAG && r.basis === since) || acknowledged(state, PAUSE_FLAG, since)) return { streak: days, paused: false };
  const r = await transition(db, { kind: "pause", scope: ctx.scope, level: "buy", reason: `price data unavailable for ${days} trading days`, actor: "auto", flag: PAUSE_FLAG, basis: since, producedBy: JOB, now: ctx.now });
  if (!r.ok) throw new Error("pause-refused");
  await enqueueAt(db, { scope: ctx.scope, eventKey: `prices.pause:${since}`, level: "immediate", template: "auto-pause", params: { reason: "price-data-unavailable", since, days }, producedBy: JOB }, ctx.now);
  return { streak: days, paused: true };
}

const minusDays = (day: string, n: number) => DateTime.fromISO(day, { zone: ZONE }).minus({ days: n }).toISODate() ?? day;

/** 取数被限频等可预期的中断推迟（适配器抛 Deferred，冷却与 Retry-After 由适配器负责）时的受控原因（第 2 轮审查 F2）。 */
export const FETCH_DEFERRED = "fetch-deferred";

/** 连不上行情服务（第 3 轮审查 F2）：fetch 抛出、cause.code 是这些网络错误码之一的 TypeError 等。程序异常、环境护栏错误不在其中，照旧抛给 runner。 */
export const FETCH_NETWORK = "fetch-network";
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
const codeOf = (v: unknown): unknown => (v && typeof v === "object" ? (v as { code?: unknown }).code : undefined);
export function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = codeOf(error) ?? codeOf((error as { cause?: unknown }).cause);
  return typeof code === "string" && NETWORK_CODES.has(code);
}

type Interrupted = { interrupted: typeof FETCH_DEFERRED | typeof FETCH_NETWORK };

async function fetchInputs(ctx: JobContext, start: string, end: string): Promise<Inputs | Interrupted> {
  try {
    return inputsOf(await ctx.adapters.market.readDailyBars(SYMBOL, start, end), start, end);
  } catch (error) {
    if (error instanceof Deferred) return { interrupted: FETCH_DEFERRED };
    if (isNetworkError(error)) return { interrupted: FETCH_NETWORK };
    throw error;
  }
}
const isInterrupted = (v: Inputs | Interrupted): v is Interrupted => "interrupted" in v;

/** 只有原因、没有任何收盘价的"无法判断"读数。 */
const unavailableReading = (scope: string, day: string, reason: string): PriceReadingRow =>
  PriceReadingRow.parse({ ...buildReading(scope, day, { primary: null, secondary: null, primaryReason: reason, secondaryReason: reason }), reason });

/**
 * 取数被打断（限频推迟或连不上）：当天写"无法判断"（原因 fetch-deferred / fetch-network，不带收盘价）并照常核对连续三日停买；
 * 历史日线与读数一概不动。限频记 deferred，由适配器冷却、之后的轮次重试；连不上记 failed。
 * 当天已有一条成功取数写下的可用读数、且没发现复权变化时保留它（同一天的数据，不是旧数据顶替）。
 * 发现复权变化后把当天原本可用的读数撤成不可用时一律记 failed（第 3 轮审查 F1）：同一天早先那条 ok 不能再让这天算进 shadow 正常日
 * （src/runner/evidence.ts#cleanShadowDays 见到当天有 failed 就排除）。
 */
async function interruptedDay(ctx: JobContext, day: string, reason: Interrupted["interrupted"], revised: boolean): Promise<JobResult> {
  return ctx.db(async (db): Promise<JobResult> => {
    const existing = (await db.query<{ usable: boolean }>("select usable from price_readings where scope = $1 and trading_day = $2::date", [ctx.scope, day])).rows[0];
    const plain = reason === FETCH_DEFERRED ? "deferred" : "failed";
    if (existing?.usable && !revised) return { status: plain, reason, details: { tradingDay: day, usable: true, kept: true } };
    await upsertReading(db, unavailableReading(ctx.scope, day, reason), ctx.now);
    const pause = await pauseIfStreak(db, ctx, day);
    const revoked = existing?.usable === true;
    return { status: revoked ? "failed" : plain, reason, details: { tradingDay: day, usable: false, kept: false, revoked, unusableStreak: pause.streak, paused: pause.paused } };
  });
}

export async function runDaily(ctx: JobContext): Promise<JobResult> {
  const day = readingDay(ctx.now);
  const start = minusDays(day, LOOKBACK_DAYS);
  const first = await fetchInputs(ctx, start, day);
  if (isInterrupted(first)) return interruptedDay(ctx, day, first.interrupted, false);
  let inputs = first;

  // 复权口径变了（拆合股）：库里已有的历史读数与日线要整体重算。最早那条读数要有算指标所需的前置历史，
  // 库里最早的那条日线也要在新口径里（第 2 轮审查 F3），不够就用同一个双源接口从更早处补取，并核对是同一口径（第 1 轮审查 F3）。
  const probe = await ctx.db(async (db) => {
    let revised = false;
    if (inputs.primary) revised = (await barsRevised(db, ctx.scope, PRIMARY_SOURCE, inputs.primary, start, day)) || revised;
    if (inputs.secondary) revised = (await barsRevised(db, ctx.scope, SECONDARY_SOURCE, inputs.secondary, start, day)) || revised;
    if (!revised) return { revised, past: [] as PastReading[], stored: [] as Array<{ source: Source; d: string }> };
    const past = (await db.query<PastReading>("select trading_day::text as d, usable, high_13w::text as high_13w, ma_10w::text as ma_10w, ma_10m::text as ma_10m from price_readings where scope = $1 and trading_day < $2::date order by trading_day", [ctx.scope, day])).rows;
    const stored = (await db.query<{ source: Source; d: string }>("select source, trading_day::text as d from price_bars where scope = $1 and trading_day <= $2::date order by trading_day", [ctx.scope, day])).rows;
    return { revised, past, stored };
  }, { readOnly: true });

  let historyIncomplete = false;
  let rebuiltRows: PriceReadingRow[] = [];
  if (probe.revised) {
    const needs = [...probe.past.map((r) => minusDays(r.d, LOOKBACK_DAYS)), ...probe.stored.map((b) => b.d)].sort();
    const extStart = needs[0] ?? start;
    if (extStart < start) {
      const ext = await fetchInputs(ctx, extStart, day);
      if (isInterrupted(ext)) return interruptedDay(ctx, day, ext.interrupted, true);
      if (sameBasis(inputs.primary, ext.primary) && sameBasis(inputs.secondary, ext.secondary)) inputs = ext;
      else historyIncomplete = true;
    }
    // 每条已入库的旧日线（按来源、交易日）都要有新口径的数据，缺一条就不改写，免得新旧口径混在一起。
    if (!historyIncomplete) historyIncomplete = probe.stored.some((b) => !(b.source === PRIMARY_SOURCE ? inputs.primary : inputs.secondary)?.has(b.d));
    if (!historyIncomplete) {
      rebuiltRows = probe.past.map((old) => buildReading(ctx.scope, old.d, inputs));
      historyIncomplete = probe.past.some((old, i) => !rebuilt(old, rebuiltRows[i] as PriceReadingRow));
    }
  }
  return ctx.db(async (db) => {
    let recomputed = 0;
    let reading: PriceReadingRow;
    if (historyIncomplete) {
      // 历史补不齐：整批旧历史（日线与读数）原样保留，不混用两种复权口径；当天写"无法判断"，任务记失败，补齐后重跑。
      reading = PriceReadingRow.parse({ ...buildReading(ctx.scope, day, { ...inputs, primary: null, primaryReason: "split-history-incomplete" }), reason: "split-history-incomplete" });
    } else {
      // 日线与受影响的历史读数在同一个事务里一起改写，同一天仍只有一条。
      if (inputs.primary) await upsertBars(db, ctx.scope, PRIMARY_SOURCE, inputs.primary, ctx.now);
      if (inputs.secondary) await upsertBars(db, ctx.scope, SECONDARY_SOURCE, inputs.secondary, ctx.now);
      for (const r of rebuiltRows) {
        await upsertReading(db, r, ctx.now);
        recomputed += 1;
      }
      reading = buildReading(ctx.scope, day, inputs);
    }
    await upsertReading(db, reading, ctx.now);
    const pause = reading.usable ? { streak: 0, paused: false } : await pauseIfStreak(db, ctx, day);
    // 行情"无法判断"的那天任务记失败（第 1 轮审查 F1）：读数、停买和通知已在本事务里写好；job_runs 里的 failed
    // 让这一天不算进 shadow 的正常交易日（src/runner/evidence.ts#cleanShadowDays）。
    return {
      status: reading.usable ? "ok" : "failed",
      reason: reading.reason ?? undefined,
      details: { tradingDay: day, usable: reading.usable, weeklySignal: reading.weekly_signal, monthlySignal: reading.monthly_signal, revised: probe.revised, recomputed, historyIncomplete, unusableStreak: pause.streak, paused: pause.paused },
    } satisfies JobResult;
  });
}
