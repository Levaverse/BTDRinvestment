import type { RuleFact } from "@/lib/contracts/fact";
import { type FactBook, PERIODIC, periodEnd } from "./facts-book";
import { AS_OF_DATE_KEYS, compareQuarter, factQuarter, type Quarter, quarterEnd } from "./quarter";

// 最新适用季度（第 7 轮审查 F2，docs/decisions/rules.md"最新适用季度"）。
// 凡是按季度报的数——R3 的现金流与偿债、R4 与先锋仓的单季随市增发净筹、确认仓与升级仓的基本面条件、卖出时的条件被破坏——
// 一律两步走：
//   1. latestQuarter：在判断时刻以前公布的事实里（FactBook 已按截止线筛过），这个条件用到的键报过的最晚那一季就是最新适用季度。
//      按披露定，待核实的也算"报了"：新季度报了、但数还没核实，最新适用季度照样是新季度；
//   2. readIn：只在这一季里取公布最晚的那条（同季更正以最新为准）。它是确认的才拿来判断；待核实的按待核实；这一季没有就是缺数。
// 不得拿旧季度的确认值判"明确不满足"，也不得拿旧季度的确认值判"满足"。期间认不出是哪一季的事实不参与（按缺数）。

/** 这一季这个键的读数。confirmed 才能拿来判断；pending 是这一季最新一条待核实；missing 是这一季没有。 */
export type QuarterRead =
  | { state: "confirmed" | "pending"; quarter: Quarter; fact: RuleFact }
  | { state: "missing"; quarter: Quarter | null; fact: null };

/** 这些键的事实里认得出的、不早于 from 的最晚那一季；一季都没有为 null。 */
export function latestQuarter(book: FactBook, keys: readonly string[], from: Quarter | null = null): Quarter | null {
  let best: Quarter | null = null;
  for (const key of keys) {
    for (const f of book.all(key)) {
      const q = factQuarter(key, f.period);
      if (!q || (from && compareQuarter(q, from) < 0)) continue;
      if (!best || compareQuarter(q, best) > 0) best = q;
    }
  }
  return best;
}

/** 某一季里这个键公布最晚的那条，分清确认、待核实和缺。 */
export function readIn(book: FactBook, key: string, quarter: Quarter): QuarterRead {
  const fact = book.inQuarter(key, quarter);
  if (!fact) return { state: "missing", quarter, fact: null };
  return { state: fact.status === "confirmed" ? "confirmed" : "pending", quarter, fact };
}

/** 一个键自己的最新适用季度里的读数。 */
export function readLatest(book: FactBook, key: string): QuarterRead {
  const quarter = latestQuarter(book, [key]);
  return quarter ? readIn(book, key, quarter) : { state: "missing", quarter: null, fact: null };
}

/**
 * 条件和卖出看的"现在算数的那条"：按季度报的键取最新适用季度里最新的那条（可能是待核实），其余的键照 FactBook#latest 只比公布时间。
 * 调用方拿到待核实的按待核实，不退回旧季度或同季更早的确认值。
 */
export function currentFact(book: FactBook, key: string): RuleFact | null {
  return PERIODIC.has(key) ? readLatest(book, key).fact : book.latest(key);
}

/**
 * 从现在算数的那条往回，一直成立的那一段从哪一条开始；最新一条就不成立时返回 null。回溯用和 currentFact 同一套期间过滤和排序：
 * 按季度报的键只看认得出是哪一季的事实，全年、半年读数不夹在中间（第 8 轮审查 F4）。
 */
export function heldSince(book: FactBook, key: string, holds: (f: RuleFact) => boolean): RuleFact | null {
  const series = book.confirmed(key).filter((f) => !PERIODIC.has(key) || factQuarter(key, f.period) !== null);
  let start: RuleFact | null = null;
  for (const f of series.reverse()) {
    if (!holds(f)) break;
    start = f;
  }
  return start;
}

/**
 * 时点数里认不出是哪一季、又可能比 used 那一季新的事实（第 8 轮审查 F3）：期间的最后一天不早于那一季末；
 * 期间连日子都读不出的，公布得不早于 used 的才算。调用方见到和判断结论不一致的，按无法判断。
 */
export function unplaced(book: FactBook, key: string, used: RuleFact): RuleFact[] {
  const quarter = AS_OF_DATE_KEYS.has(key) ? factQuarter(key, used.period) : null;
  if (!quarter) return [];
  return book.all(key).filter((f) => {
    if (factQuarter(key, f.period)) return false;
    const end = periodEnd(f.period);
    return end === null ? book.filedMs(f) >= book.filedMs(used) : end >= quarterEnd(quarter);
  });
}
