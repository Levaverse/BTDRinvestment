import Decimal from "decimal.js";
import type { Bar, Read } from "@/lib/adapters/market/parse";
import { day as dayText } from "@/lib/contracts/common";
import { BUILTIN, easternDate, easternInstant, nextTradingDay, previousTradingDay, tradingDay } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { enqueueAt } from "@/lib/notify/outbox";
import { transition } from "@/lib/state/system-state";
import { PriceBarRowSchema, PriceReadingRowSchema, type PriceBarRow, type PriceReadingRow, type PriceSource } from "./db-types";
import { computeIndicators, decimalText, mismatchPct, monthOf, weekOf, type DayClose } from "./indicators";

// prices.daily（plan 1.4 交易日 20:30、4.1）：取两源日线，写 price_bars，算读数日的指标与信号，写 price_readings（每个交易日一条）。
//   - 主源 Tiingo（复权收盘 adjClose），备源 Alpaca（adjustment=all）。两源当天都有、都大于 0、相差不超过 0.5% 才可用；
//     否则这一天标"无法判断"（usable = false，写明原因），不用旧数据顶替。
//   - 拆合股：本次取回的复权价与库里存的同一来源同一天不一致，就按新口径改写 price_bars，并重算这段时间里已有的每条读数。
//   - 历史不够算某个指标时那个指标为空、依赖它的信号为假，读数本身仍可用（例如上市不满 10 个月时没有 10 个月均线，周线信号照算）。
//   - 一源改了历史复权价、另一源这次没取到：先不改写那些历史日线，也不重算历史读数；两源都取到时再按新口径改写并重算。
//   - 连续 3 个交易日读数不可用（这个范围第一条读数之后漏跑、没有读数的交易日也算不可用），自动停买（W-03 transition，只升级不降级；
//     同一段连续缺数只停一次），并以这一段为事件键入队一封 auto-pause（W-04，重跑不重复）。
export const JOB = "prices.daily";
const HISTORY_DAYS = 450;
const RUN_AT = "20:30";

type Series = { ok: true; bars: Map<string, Bar> } | { ok: false; reason: string };

/** 读数日：美东今天是交易日且已收盘就是今天，否则是上一个交易日。 */
export function readingDay(now: Date): string {
  const today = easternDate(now);
  const t = tradingDay(today);
  if (t.isTradingDay && t.close && now >= easternInstant(today, t.close)) return today;
  return previousTradingDay(today);
}

/** 生产排程：交易日美东 20:30 之后。重复运行结果一样（按交易日 upsert）。 */
export function due(ctx: JobContext): boolean {
  const today = easternDate(ctx.now);
  try {
    return tradingDay(today).isTradingDay && ctx.now >= easternInstant(today, RUN_AT);
  } catch {
    // 日历取不到：让任务跑起来记失败，而不是悄悄不跑。
    return true;
  }
}

function series(read: Read<Bar[]>, until: string): Series {
  if (!read.ok) return { ok: false, reason: read.reason };
  const bars = new Map<string, Bar>();
  for (const b of [...read.value].sort((a, b) => a.date.localeCompare(b.date))) if (b.date <= until) bars.set(b.date, b);
  return { ok: true, bars };
}

const isoMinusDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

type Params = { scope: string; mismatchMaxPct: Decimal; signals: { weeklyHighWeeks: number; weeklyMaWeeks: number; monthlyMaMonths: number } };

/** 交易日历上 from 到 to（含）的交易日；日历开始之前的日子按有数据的日子算（extra）。 */
function tradingDaysThrough(extra: readonly string[], to: string): string[] {
  const before = extra.filter((d) => d < BUILTIN.first && d <= to);
  const out = [...before];
  const first = extra.find((d) => d >= BUILTIN.first);
  if (!first || first > to) return out;
  let d = tradingDay(first).isTradingDay ? first : nextTradingDay(first);
  while (d <= to) {
    out.push(d);
    d = nextTradingDay(d);
  }
  return out;
}

/** 某个交易日的读数，只用截至那一天（含）的数据。 */
export function readingFor(dayIso: string, primary: Series, secondary: Series, p: Params): PriceReadingRow {
  const p0 = primary.ok ? primary.bars.get(dayIso) : undefined;
  const s0 = secondary.ok ? secondary.bars.get(dayIso) : undefined;
  const base = {
    scope: p.scope,
    produced_by: JOB,
    trading_day: dayIso,
    close_primary: p0 ? p0.adjClose : null,
    close_secondary: s0 ? s0.adjClose : null,
    source_primary: "tiingo" as const,
    source_secondary: "alpaca" as const,
  };
  const none = { high_13w: null, ma_10w: null, ma_10m: null, breakout: null, weekly_signal: false, monthly_signal: false };
  const reasons: string[] = [];
  if (!primary.ok) reasons.push(`tiingo-${primary.reason}`);
  else if (!p0) reasons.push("tiingo-missing-day");
  if (!secondary.ok) reasons.push(`alpaca-${secondary.reason}`);
  else if (!s0) reasons.push("alpaca-missing-day");
  if (!reasons.length && p0 && s0) {
    const pct = mismatchPct(new Decimal(p0.adjClose), new Decimal(s0.adjClose));
    if (pct.gt(p.mismatchMaxPct)) reasons.push(`sources-mismatch-${pct.toDecimalPlaces(2).toFixed()}pct`);
  }
  if (reasons.length || !primary.ok) return { ...base, ...none, usable: false, reason: reasons.join(";") };

  const history: DayClose[] = [...primary.bars.values()].filter((b) => b.date <= dayIso).map((b) => ({ date: b.date, close: new Decimal(b.adjClose) }));
  const next = nextTradingDay(dayIso);
  const tradingDays = tradingDaysThrough(history.map((h) => h.date), dayIso);
  const ind = computeIndicators(history, p.signals, { weekComplete: weekOf(next) !== weekOf(dayIso), monthComplete: monthOf(next) !== monthOf(dayIso), tradingDays });
  return {
    ...base,
    usable: true,
    high_13w: decimalText(ind.high13w),
    ma_10w: decimalText(ind.ma10w),
    ma_10m: decimalText(ind.ma10m),
    breakout: decimalText(ind.breakout),
    weekly_signal: ind.weeklySignal,
    monthly_signal: ind.monthlySignal,
    reason: null,
  };
}

async function upsertReading(db: Queryable, row: PriceReadingRow): Promise<void> {
  const r = PriceReadingRowSchema.parse(row);
  await db.query(
    `insert into price_readings (scope, produced_by, trading_day, close_primary, close_secondary, source_primary, source_secondary, usable, high_13w, ma_10w, ma_10m, breakout, weekly_signal, monthly_signal, reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     on conflict (scope, trading_day) do update set produced_by = excluded.produced_by, close_primary = excluded.close_primary, close_secondary = excluded.close_secondary,
       source_primary = excluded.source_primary, source_secondary = excluded.source_secondary, usable = excluded.usable, high_13w = excluded.high_13w, ma_10w = excluded.ma_10w,
       ma_10m = excluded.ma_10m, breakout = excluded.breakout, weekly_signal = excluded.weekly_signal, monthly_signal = excluded.monthly_signal, reason = excluded.reason, updated_at = now()`,
    [r.scope, r.produced_by, r.trading_day, r.close_primary, r.close_secondary, r.source_primary, r.source_secondary, r.usable, r.high_13w, r.ma_10w, r.ma_10m, r.breakout, r.weekly_signal, r.monthly_signal, r.reason],
  );
}

/**
 * 按新口径写这一来源的日线：同一来源同一天只有一条。返回复权价变了的天数（拆合股、分红调整）。
 * deferChanges：另一源这次没取到时为真——复权价变了的那些天先不改写（库里留旧口径），等两源都取到的那次再改写并重算。
 */
async function writeBars(db: Queryable, scope: string, source: PriceSource, s: Series, start: string, end: string, deferChanges: boolean): Promise<number> {
  if (!s.ok || s.bars.size === 0) return 0;
  const stored = new Map<string, string>();
  const old = await db.query<{ trading_day: unknown; adj_close: unknown }>("select trading_day, adj_close from price_bars where scope = $1 and source = $2 and trading_day between $3::date and $4::date", [scope, source, start, end]);
  for (const r of old.rows) stored.set(dayText(r.trading_day) ?? "", String(r.adj_close));
  let changed = 0;
  const rows: PriceBarRow[] = [];
  for (const b of s.bars.values()) {
    const prev = stored.get(b.date);
    if (prev !== undefined && !new Decimal(prev).eq(b.adjClose)) {
      changed += 1;
      if (deferChanges) continue;
    }
    rows.push(PriceBarRowSchema.parse({ scope, produced_by: JOB, trading_day: b.date, source, close: source === "tiingo" ? b.close : null, adj_close: b.adjClose }));
  }
  if (!rows.length) return changed;
  await db.query(
    `insert into price_bars (scope, produced_by, trading_day, source, close, adj_close)
     select $1, $2, x.d, $3, x.c, x.a from unnest($4::date[], $5::numeric[], $6::numeric[]) as x(d, c, a)
     on conflict (scope, source, trading_day) do update set produced_by = excluded.produced_by, close = excluded.close, adj_close = excluded.adj_close, updated_at = now()`,
    [scope, JOB, source, rows.map((r) => r.trading_day), rows.map((r) => r.close), rows.map((r) => r.adj_close)],
  );
  return changed;
}

/**
 * 截至 dayIso 的连续不可用读数：返回连续的天数和这一段的第一天。
 * 这个范围第一条读数之后、没有读数的交易日（漏跑、没取到）也算不可用；第一条读数之前的日子不算（任务那时还没开始跑）。
 */
async function unusableStreak(db: Queryable, scope: string, dayIso: string, limit: number): Promise<{ days: number; first: string | null }> {
  const rows = await db.query<{ trading_day: unknown; usable: boolean }>(
    "select trading_day, usable from price_readings where scope = $1 and trading_day <= $2::date order by trading_day desc limit $3",
    [scope, dayIso, limit],
  );
  const byDay = new Map(rows.rows.map((r) => [dayText(r.trading_day) ?? "", r.usable === true]));
  const earliest = await db.query<{ d: unknown }>("select min(trading_day) as d from price_readings where scope = $1", [scope]);
  const firstReading = dayText(earliest.rows[0]?.d) ?? dayIso;
  let d = dayIso;
  let days = 0;
  let first: string | null = null;
  while (days < limit && d >= firstReading && byDay.get(d) !== true) {
    days += 1;
    first = d;
    d = previousTradingDay(d);
  }
  return { days, first };
}

export async function runDaily(ctx: JobContext): Promise<JobResult> {
  const target = readingDay(ctx.now);
  const start = isoMinusDays(target, HISTORY_DAYS);
  const read = await ctx.adapters.market.readDailyBars(ctx.rules.symbol, start, target);
  const primary = series(read.primary, target);
  const secondary = series(read.secondary, target);
  const p: Params = { scope: ctx.scope, mismatchMaxPct: new Decimal(String(ctx.rules.thresholds.pricesMismatchMaxPct ?? "0.5")), signals: ctx.rules.signals };
  const pauseAfter = Number(ctx.rules.thresholds.missingDataPauseTradingDays ?? 3);

  const outcome = await ctx.db(async (db) => {
    const bothRead = primary.ok && secondary.ok;
    const changed = (await writeBars(db, ctx.scope, "tiingo", primary, start, target, !bothRead)) + (await writeBars(db, ctx.scope, "alpaca", secondary, start, target, !bothRead));
    const reading = readingFor(target, primary, secondary, p);
    await upsertReading(db, reading);
    // 复权口径变了：两源都取到时，这段时间里已有的读数按新口径整体重算（同一交易日仍只有一条）；有一源没取到就留到下次。
    let recomputed = 0;
    if (changed > 0 && bothRead) {
      const existing = await db.query<{ trading_day: unknown }>("select trading_day from price_readings where scope = $1 and trading_day between $2::date and $3::date order by trading_day", [ctx.scope, start, target]);
      for (const r of existing.rows) {
        const d = dayText(r.trading_day);
        if (!d || d === target) continue;
        await upsertReading(db, readingFor(d, primary, secondary, p));
        recomputed += 1;
      }
    }
    // 连续 N 个交易日不可用：停买。同一段连续缺数（按第一天认）只停一次，重复运行不再记第二条。
    let paused = false;
    const streak = await unusableStreak(db, ctx.scope, target, 60);
    if (streak.days >= pauseAfter && streak.first) {
      const reason = `prices-unusable-${pauseAfter}d:${streak.first}`;
      const seen = await db.query("select 1 from state_events where scope = $1 and produced_by = $2 and kind = 'pause' and reason = $3 limit 1", [ctx.scope, JOB, reason]);
      if (!seen.rows.length) {
        const t = await transition(db, { kind: "pause", scope: ctx.scope, level: "buy", reason, actor: "auto", producedBy: JOB, now: ctx.now });
        paused = t.ok;
        if (t.ok) {
          await enqueueAt(
            db,
            { scope: ctx.scope, eventKey: reason, level: "immediate", template: "auto-pause", producedBy: JOB, params: { reason, level: "buy", firstDay: streak.first, tradingDay: target, days: streak.days } },
            ctx.now,
          );
        }
      }
    }
    return { reading, changed, recomputed, paused, streak: streak.days };
  });

  const r = outcome.reading;
  const failedRead = [read.primary, read.secondary].find((x) => !x.ok);
  return {
    status: failedRead ? "failed" : "ok",
    reason: failedRead && !failedRead.ok ? `${failedRead.source}-${failedRead.reason}`.slice(0, 120) : undefined,
    details: { tradingDay: r.trading_day, usable: r.usable, reason: r.reason, weeklySignal: r.weekly_signal, monthlySignal: r.monthly_signal, barsChanged: outcome.changed, recomputed: outcome.recomputed, unusableStreak: outcome.streak, paused: outcome.paused },
  };
}
