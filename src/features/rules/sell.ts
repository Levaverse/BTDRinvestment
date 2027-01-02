import Decimal from "decimal.js";
import { DateTime } from "luxon";
import type { Unavailable } from "@/lib/contracts/common";
import type { RuleFact } from "@/lib/contracts/fact";
import type { Position } from "@/lib/contracts/position";
import type { PriceReading } from "@/lib/contracts/price-reading";
import type { Rules, TierId } from "@/lib/policy/rules";
import { CALENDAR_RANGE, tradingOn } from "./calendar";
import { passes, todaysReading } from "./conditions";
import type { FactBook } from "./facts-book";
import { currentFact, heldSince } from "./periods";
import type { RedFlag } from "./red-flags";

// 卖出建议的理由（plan 2.5）。只提建议，不卖。每个理由有固定的编号：点"拒绝"后同一编号不再提。
export type SellReason = { id: string; text: string };
export type SellInput = {
  rules: Rules;
  day: string;
  book: FactBook;
  reading: PriceReading | Unavailable;
  readingOn(day: string): Promise<PriceReading | Unavailable>;
  positions: readonly Position[];
  flags: readonly RedFlag[];
};

/**
 * 这一天所在那周的最后一个交易日（周五休市就是周四）：{ end }，整周休市时 end 为 null。
 * 从周五往前查，查到交易日历覆盖不到的一天、还没找到交易日时定不下来，返回 null（不可用，第 5 轮审查 F2）。
 */
export function weekEnd(day: string): { end: string | null } | null {
  const monday = DateTime.fromISO(day, { zone: "utc" }).startOf("week");
  for (let i = 4; i >= 0; i--) {
    const d = monday.plus({ days: i }).toISODate() as string;
    const open = tradingOn(d);
    if (open === null) return null;
    if (open) return { end: d };
  }
  return { end: null };
}

/**
 * 买入以来已经走完的各周的周收盘日，新的在前。交易日历覆盖不到时（第 5 轮审查 F2）：
 *   - 最近的周（这一周或之后）定不下来：周线证据缺失，返回 null，调用方不提周线理由；
 *   - 更早的周在日历起点之前：那几周算不出，到此为止，只用日历里的周（少了更早的周只会少提，不会多提）。
 */
export function completedWeeks(boughtOn: string, day: string): string[] | null {
  const out: string[] = [];
  for (let d = DateTime.fromISO(day, { zone: "utc" }); ; d = d.minus({ weeks: 1 })) {
    const week = weekEnd(d.toISODate() as string);
    if (week === null) return (d.startOf("week").toISODate() as string) < CALENDAR_RANGE.first ? out : null;
    const { end } = week;
    if (end !== null && end < boughtOn) return out;
    if (end !== null && end <= day) out.push(end);
    if (d.toISODate() as string < boughtOn) return out;
  }
}

/** 买入后周收盘曾站上 10 周均线，之后连续两周收在其下。缺读数的那周证明不了什么，连续两周里有一周缺就不建议。 */
async function belowWeeklyMa(input: SellInput, boughtOn: string): Promise<SellReason | null> {
  const weeks = completedWeeks(boughtOn, input.day);
  if (weeks === null) return null;
  const side = async (day: string): Promise<number | null> => {
    const r = todaysReading(await input.readingOn(day), day);
    return r?.closePrimary && r.ma10w ? new Decimal(r.closePrimary).comparedTo(r.ma10w) : null;
  };
  let firstBelow: string | null = null;
  for (const [i, week] of weeks.entries()) {
    const s = await side(week);
    if (i < 2) {
      if (s === null || s >= 0) return null;
      firstBelow = week;
    } else if (s !== null && s > 0) {
      return { id: `below-10w-ma:${firstBelow}`, text: `买入后曾站上 10 周均线，${firstBelow} 起连续两周以上收在其下` };
    } else if (s !== null && s < 0 && firstBelow === weeks[i - 1]) firstBelow = week;
  }
  return null;
}

/**
 * 买入时满足的基本面条件，现在有确认的披露说不满足。缺项、待核实不算被破坏。
 * 先看"现在算数的那条"（periods.ts#currentFact：按季度报的键先定最新适用季度，第 7 轮审查 F2）：它必须已确认且不满足；最新一条待核实的不提，不退回旧的确认值（第 4 轮审查 F3）。
 * 通过后再回溯同一理由这一段从哪份确认披露起，理由编号按它定。
 */
function brokenConditions(input: SellInput, p: Position): SellReason[] {
  return (input.rules.conditions[p.tier as TierId] ?? []).flatMap((c) => {
    const { fact, test } = c;
    if (!fact || !test || !p.conditionsAtBuy.includes(c.key)) return [];
    const broken = (f: RuleFact) => passes(test, f.value) === false;
    const latest = currentFact(input.book, fact);
    if (!latest || latest.status !== "confirmed" || !broken(latest)) return [];
    const start = heldSince(input.book, fact, broken);
    return start ? [{ id: `condition:${c.key}:${start.accession}`, text: `买入时满足的条件被破坏：${c.key}（${start.accession}）` }] : [];
  });
}

/** 先锋仓两笔合起来按成本算浮亏。 */
function scoutLoss(input: SellInput): SellReason | null {
  const scout = input.positions.filter((p) => p.tier === "scout-1" || p.tier === "scout-2");
  const close = todaysReading(input.reading, input.day)?.closePrimary;
  const shares = scout.reduce((a, p) => a.plus(p.shares), new Decimal(0));
  const cost = scout.reduce((a, p) => a.plus(p.cost), new Decimal(0));
  if (!close || shares.lte(0) || cost.lte(0)) return null;
  const lossPct = cost.minus(shares.mul(close)).div(cost).mul(100);
  if (lossPct.lt(input.rules.sell.scoutLossPct)) return null;
  return { id: `loss-${input.rules.sell.scoutLossPct}`, text: `按成本浮亏 ${lossPct.toDecimalPlaces(1, Decimal.ROUND_DOWN).toFixed(1)}%` };
}

export async function sellReasons(input: SellInput, p: Position): Promise<SellReason[]> {
  const reasons: SellReason[] = input.flags.map((f) => ({ id: `${f.code}:${f.basis}`, text: `${f.code}：${f.reason}（${f.basis}）` }));
  if (p.tier === "scout-1" || p.tier === "scout-2") {
    const loss = scoutLoss(input);
    return loss ? [...reasons, loss] : reasons;
  }
  reasons.push(...brokenConditions(input, p));
  const ma = p.boughtOn ? await belowWeeklyMa(input, p.boughtOn) : null;
  return ma ? [...reasons, ma] : reasons;
}
