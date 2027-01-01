import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { tradingDay } from "@/lib/calendar";
import type { Unavailable } from "@/lib/contracts/common";
import type { RuleFact } from "@/lib/contracts/fact";
import type { Position } from "@/lib/contracts/position";
import type { PriceReading } from "@/lib/contracts/price-reading";
import type { Rules, TierId } from "@/lib/policy/rules";
import { passes, todaysReading } from "./conditions";
import type { FactBook } from "./facts-book";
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

/** 这一天所在那周的最后一个交易日（周五休市就是周四）；整周休市为 null。 */
export function weekEnd(day: string): string | null {
  const monday = DateTime.fromISO(day, { zone: "utc" }).startOf("week");
  for (let i = 4; i >= 0; i--) {
    const d = monday.plus({ days: i }).toISODate() as string;
    if (tradingDay(d).isTradingDay) return d;
  }
  return null;
}

/** 买入以来已经走完的各周的周收盘日，新的在前。 */
export function completedWeeks(boughtOn: string, day: string): string[] {
  const out: string[] = [];
  for (let d = DateTime.fromISO(day, { zone: "utc" }); ; d = d.minus({ weeks: 1 })) {
    const end = weekEnd(d.toISODate() as string);
    if (end !== null && end < boughtOn) return out;
    if (end !== null && end <= day) out.push(end);
    if (d.toISODate() as string < boughtOn) return out;
  }
}

/** 买入后周收盘曾站上 10 周均线，之后连续两周收在其下。缺读数的那周证明不了什么，连续两周里有一周缺就不建议。 */
async function belowWeeklyMa(input: SellInput, boughtOn: string): Promise<SellReason | null> {
  const weeks = completedWeeks(boughtOn, input.day);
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
 * 先看"现在算数的那条"（book.latest，按季度报的键先比期间）：它必须已确认且不满足；最新一条待核实的不提，不退回旧的确认值（第 4 轮审查 F3）。
 * 通过后再回溯同一理由这一段从哪份确认披露起，理由编号按它定。
 */
function brokenConditions(input: SellInput, p: Position): SellReason[] {
  return (input.rules.conditions[p.tier as TierId] ?? []).flatMap((c) => {
    const { fact, test } = c;
    if (!fact || !test || !p.conditionsAtBuy.includes(c.key)) return [];
    const broken = (f: RuleFact) => passes(test, f.value) === false;
    const latest = input.book.latest(fact);
    if (!latest || latest.status !== "confirmed" || !broken(latest)) return [];
    const start = input.book.since(fact, broken);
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
