import Decimal from "decimal.js";
import { DateTime } from "luxon";
import type { Bar, Read } from "@/lib/adapters/market/parse";
import { addTradingDays, easternDate, easternInstant, isTradingDay, nextTradingDay, previousTradingDay, tradingDay, ZONE } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import { enqueueAt } from "@/lib/notify/outbox";
import type { JobContext, JobResult } from "@/lib/runner/types";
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

/** 一源的日线按交易日去重排序，只留 [start, end]。 */
function series(read: SourceRead, start: string, end: string): Map<string, Bar> | null {
  if (!read.ok) return null;
  const map = new Map<string, Bar>();
  for (const b of read.value) if (b.date >= start && b.date <= end) map.set(b.date, b);
  return new Map([...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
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
  const ind = computeIndicators(closes, { weekComplete: lastOfPeriod(day, weekKey), monthComplete: lastOfPeriod(day, monthKey) });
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

/** 写日线，返回复权口径有没有变（库里已有的同一天同一源的复权价和这次不同）。 */
async function upsertBars(db: Queryable, scope: string, source: Source, bars: Map<string, Bar>, start: string, end: string, now: Date): Promise<boolean> {
  const stored = new Map(
    (await db.query<{ d: string; adj: string }>("select trading_day::text as d, adj_close::text as adj from price_bars where scope = $1 and source = $2 and trading_day between $3::date and $4::date", [scope, source, start, end])).rows.map((r) => [r.d, r.adj]),
  );
  let revised = false;
  const rows = [...bars.values()].map((b) => PriceBarRow.parse({ scope, produced_by: JOB, trading_day: b.date, source, close: b.close, adj_close: b.adjClose }));
  for (const r of rows) {
    const old = stored.get(r.trading_day);
    if (old !== undefined && !sameNumber(old, r.adj_close)) revised = true;
  }
  if (rows.length === 0) return revised;
  await db.query(
    `insert into price_bars (scope, produced_by, trading_day, source, close, adj_close, created_at, updated_at)
     select $1, $2, d, $3, c, a, $7, $7 from unnest($4::date[], $5::numeric[], $6::numeric[]) as t (d, c, a)
     on conflict (scope, source, trading_day) do update set produced_by = excluded.produced_by, close = excluded.close, adj_close = excluded.adj_close, updated_at = excluded.updated_at`,
    [scope, JOB, source, rows.map((r) => r.trading_day), rows.map((r) => r.close), rows.map((r) => r.adj_close), now.toISOString()],
  );
  return revised;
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

export async function runDaily(ctx: JobContext): Promise<JobResult> {
  const day = readingDay(ctx.now);
  const start = DateTime.fromISO(day, { zone: ZONE }).minus({ days: LOOKBACK_DAYS }).toISODate() ?? day;
  const bars = await ctx.adapters.market.readDailyBars(SYMBOL, start, day);
  const inputs: Inputs = {
    primary: series(bars.primary, start, day),
    secondary: series(bars.secondary, start, day),
    primaryReason: bars.primary.ok ? null : bars.primary.reason,
    secondaryReason: bars.secondary.ok ? null : bars.secondary.reason,
  };
  return ctx.db(async (db) => {
    let revised = false;
    if (inputs.primary) revised = (await upsertBars(db, ctx.scope, PRIMARY_SOURCE, inputs.primary, start, day, ctx.now)) || revised;
    if (inputs.secondary) revised = (await upsertBars(db, ctx.scope, SECONDARY_SOURCE, inputs.secondary, start, day, ctx.now)) || revised;
    // 拆合股等改了复权口径：这段日线里已有读数的交易日按新口径整体重算，同一天仍只有一条。
    let recomputed = 0;
    if (revised) {
      const past = (await db.query<{ d: string }>("select trading_day::text as d from price_readings where scope = $1 and trading_day between $2::date and $3::date and trading_day < $3::date order by trading_day", [ctx.scope, start, day])).rows;
      for (const { d } of past) {
        await upsertReading(db, buildReading(ctx.scope, d, inputs), ctx.now);
        recomputed += 1;
      }
    }
    const reading = buildReading(ctx.scope, day, inputs);
    await upsertReading(db, reading, ctx.now);
    const pause = reading.usable ? { streak: 0, paused: false } : await pauseIfStreak(db, ctx, day);
    return {
      status: "ok",
      reason: reading.reason ?? undefined,
      details: { tradingDay: day, usable: reading.usable, weeklySignal: reading.weekly_signal, monthlySignal: reading.monthly_signal, revised, recomputed, unusableStreak: pause.streak, paused: pause.paused },
    } satisfies JobResult;
  });
}
