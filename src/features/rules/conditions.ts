import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { z } from "zod";
import type { Unavailable } from "@/lib/contracts/common";
import type { RuleFact } from "@/lib/contracts/fact";
import type { Position } from "@/lib/contracts/position";
import type { PriceReading } from "@/lib/contracts/price-reading";
import type { Rules, TierId } from "@/lib/policy/rules";
import { nextTrading, shiftTrading, tradingOn } from "./calendar";
import { type FactBook, numberOf } from "./facts-book";
import { currentFact, heldSince, readLatest, unplaced } from "./periods";
import { offeringsWithin, type RedFlag } from "./red-flags";

// 三档条件逐条判断（plan 2.2、2.3）。只有"确认"的事实算数：缺项按不满足，待核实记 pending，行情读不到记 unknown，都不买。
export type State = "met" | "unmet" | "pending" | "unknown";
export type ConditionOutcome = { tier: TierId; key: string; state: State; basis: string; /** 这条条件从哪份披露起一直满足。 */ since: RuleFact | null };
/** 红线记录里的一行：哪天发现的、发起人知晓了没有。 */
export type FlagRecord = { code: string; basis: string; detectedOn: string; acknowledged: boolean };

export type ConditionInput = {
  rules: Rules;
  day: string;
  book: FactBook;
  /** 决策日当天的读数；不是当天的按无法判断。 */
  reading: PriceReading | Unavailable;
  /** null 表示成交与订单对不上，持仓待核实。 */
  positions: readonly Position[] | null;
  flags: readonly RedFlag[];
  flagHistory: readonly FlagRecord[];
};

export const plusDays = (day: string, n: number): string => DateTime.fromISO(day, { zone: "utc" }).plus({ days: n }).toISODate() ?? day;
export const todaysReading = (r: PriceReading | Unavailable, day: string): PriceReading | null => ("status" in r || r.tradingDay !== day ? null : r);
export const readingProblem = (r: PriceReading | Unavailable): string => ("status" in r ? r.reason : `最近一条读数是 ${r.tradingDay}`);

/** test 的写法见 rules.v1.json：eq、lt、lte、gte。值读不出返回 null。 */
export function passes(test: string, value: string | null): boolean | null {
  const at = test.indexOf(":");
  const op = test.slice(0, at);
  const want = test.slice(at + 1);
  const got = value?.trim() ?? "";
  if (op === "eq") return want === "true" || want === "false" ? (got === "true" || got === "false" ? got === want : null) : got === want;
  if (!/^-?\d+(\.\d+)?$/.test(got)) return null;
  const v = new Decimal(got);
  if (op === "lt") return v.lt(want);
  if (op === "lte") return v.lte(want);
  if (op === "gte") return v.gte(want);
  return null;
}

/** 先锋仓第二笔的买入窗口：第一笔最后一次成交满 28 天后的 10 个交易日（含两端）。交易日历覆盖不到、窗口算不出为 null（第 5 轮审查 F1）。 */
export function scoutSecondWindow(rules: Rules, filledOn: string): { from: string; to: string } | null {
  const t = rules.tiers.find((x) => x.id === "scout-2");
  const due = plusDays(filledOn, t?.afterFirstFillDays ?? 28);
  const open = tradingOn(due);
  const from = open === null ? null : open ? due : nextTrading(due);
  const to = from === null ? null : shiftTrading(from, (t?.withinTradingDays ?? 10) - 1);
  return from !== null && to !== null ? { from, to } : null;
}

type Verdict = Pick<ConditionOutcome, "state" | "basis"> & { since?: RuleFact | null };

function fromFact(input: ConditionInput, c: { fact: string; test: string; requiresV13?: boolean }): Verdict {
  if (c.requiresV13 && !input.rules.v13) return { state: "unmet", basis: "V-13 未完成" };
  // 按季度报的键先定最新适用季度，只看这一季最新的那条（periods.ts，第 7 轮审查 F2）；其余的键只比公布时间。
  const f = currentFact(input.book, c.fact);
  if (!f) return { state: "unmet", basis: `没有已确认的披露：${c.fact}` };
  const where = `${f.accession}（${f.period}）${c.fact} = ${f.value ?? "空"}`;
  if (f.status !== "confirmed") return { state: "pending", basis: `待核实：${where}` };
  const ok = passes(c.test, f.value);
  if (ok === null) return { state: "unknown", basis: `值读不出：${where}` };
  // 时点数还有认不出是哪一季、可能更新、结论又不一致的读数：说不清现在是多少，不当作满足。
  const unclear = ok ? unplaced(input.book, c.fact, f).find((x) => x.status !== "confirmed" || passes(c.test, x.value) !== true) : undefined;
  if (unclear) return { state: "unknown", basis: `期间认不出是哪一季：${unclear.accession}（${unclear.period}）${c.fact} = ${unclear.value ?? "空"}` };
  return { state: ok ? "met" : "unmet", basis: `${where}，要求 ${c.test}`, since: ok ? heldSince(input.book, c.fact, (x) => passes(c.test, x.value) === true) : null };
}

function trend(input: ConditionInput): Verdict {
  const r = todaysReading(input.reading, input.day);
  if (!r) return { state: "unknown", basis: `${input.day} 的行情无法判断：${readingProblem(input.reading)}` };
  const on = [r.signals.weekly ? "周线信号" : "", r.signals.monthly ? "月线信号" : ""].filter(Boolean);
  if (on.length === 0) return { state: "unmet", basis: `${input.day} 周线、月线都没有信号` };
  if (r.breakout === null) return { state: "unknown", basis: `${input.day} 有${on.join("、")}，但没有突破点` };
  return { state: "met", basis: `${input.day} ${on.join("、")}，突破点 ${r.breakout}` };
}

function firstScoutFilled(input: ConditionInput): Verdict {
  if (!input.positions) return { state: "unknown", basis: "成交与订单对不上，持仓待核实" };
  const p = input.positions.find((x) => x.tier === "scout-1");
  if (!p?.lastBoughtOn) return { state: "unmet", basis: "先锋仓第一笔还没有成交" };
  if (new Decimal(p.shares).lte(0)) return { state: "unmet", basis: "先锋仓第一笔已经卖出" };
  const w = scoutSecondWindow(input.rules, p.lastBoughtOn);
  // 窗口算不出：这一项证据缺失，按无法判断，不买第二笔。
  if (!w) return { state: "unknown", basis: `第一笔 ${p.lastBoughtOn} 成交，交易日历覆盖不到，第二笔的窗口算不出` };
  const text = `第一笔 ${p.lastBoughtOn} 成交，窗口 ${w.from} 到 ${w.to}`;
  if (input.day < w.from) return { state: "unmet", basis: `未满 28 天：${text}` };
  if (input.day > w.to) return { state: "unmet", basis: `窗口已过：${text}` };
  return { state: "met", basis: text };
}

/** 第二笔要"没有红线"：今天成立的、还没知晓的、第一笔成交以来发现过的（知晓了也算，plan 4.4"期间有红线都不买"）。 */
function noRedFlag(input: ConditionInput): Verdict {
  const bought = input.positions?.find((x) => x.tier === "scout-1")?.boughtOn ?? null;
  const hits = [
    ...input.flags.map((f) => `${f.code} ${f.basis}`),
    ...input.flagHistory.filter((h) => !h.acknowledged || (bought !== null && h.detectedOn >= bought)).map((h) => `${h.code} ${h.basis}`),
  ];
  return hits.length ? { state: "unmet", basis: `有红线：${[...new Set(hits)].join("、")}` } : { state: "met", basis: "没有红线" };
}

const OfferingThresholds = z.object({ largeOfferingUsd: z.coerce.string(), offeringLookbackTradingDays: z.number().int().positive() });

/**
 * "没有大额低价增发"（plan 2.3）：60 个交易日内公告公开增发或可转债，或最近一季随市增发净筹超过 1 亿美元，都按不满足。
 * 按公告日期和季度净筹资额自己算，不只看 large_low_offering 这个是非值：之后的披露说"没有"，盖不过仍在窗口里的已确认增发。
 * 季度净筹先用 periods.ts 定最新适用季度（第 7 轮审查 F2）：只有这一季最新确认的值超额才判明确不满足；这一季最新一条待核实按待核实，
 * 不拿上一季的超额值判不满足，也不拿上一季的值判满足。增发公告最新一条待核实也按待核实。都没有，才看是非值本身。
 */
function noLargeLowOffering(input: ConditionInput, flag: Verdict): Verdict {
  const t = OfferingThresholds.parse(input.rules.thresholds);
  const { book, day } = input;
  const within = offeringsWithin(book, day, t.offeringLookbackTradingDays);
  // 交易日历没有判断日：回看窗口算不出，按待核实（不满足），不买（第 4 轮审查 F1）。
  if (!within) return { state: "pending", basis: `待核实：交易日历没有 ${day}，${t.offeringLookbackTradingDays} 个交易日的增发回看窗口算不出` };
  const announced = [...within];
  if (announced.length > 0) {
    const [on, f] = announced[0] as [string, RuleFact];
    return { state: "unmet", basis: `${f.accession}：${on} 公告公开增发或可转债，在 ${t.offeringLookbackTradingDays} 个交易日内` };
  }
  const atm = readLatest(book, "atm_quarter_net_usd");
  if (atm.state === "confirmed" && numberOf(atm.fact)?.gt(t.largeOfferingUsd)) {
    return { state: "unmet", basis: `${book.origin(atm.fact).accession}（${atm.fact.period}）随市增发净筹 ${atm.fact.value} 美元，超过 ${t.largeOfferingUsd}` };
  }
  const unsure = [book.latest("offering_announced_on"), atm.fact].find((f) => f !== null && f.status !== "confirmed");
  if (unsure && flag.state === "met") return { state: "pending", basis: `待核实：${unsure.accession}（${unsure.period}）${unsure.key} = ${unsure.value ?? "空"}` };
  return flag;
}

/**
 * 先锋仓第二笔"公司没有撤回或更改条款"（plan 2.2、4.4"期间……条款撤回都不买"，第 2 轮审查 F5）。
 * 最新一条照常看（待核实按待核实）；此外核对第一笔成交以来的完整历史：这期间确认过的撤回或更改事件，只要没被指向同一事件的更正否掉，
 * 之后一条"未再更改"盖不过它，按不满足，依据写这次事件这一段成立的那份披露。
 */
function termsUnchanged(input: ConditionInput, latest: Verdict): Verdict {
  if (latest.state !== "met") return latest;
  const bought = input.positions?.find((x) => x.tier === "scout-1")?.boughtOn ?? null;
  if (!bought) return latest;
  const hit = input.book.events("financing_terms_changed").find((e) => e.applies && (e.knownOn ?? input.day) >= bought);
  if (!hit) return latest;
  return { state: "unmet", basis: `${hit.origin.accession}：${hit.knownOn ?? input.day} 确认撤回或更改融资条款，在第一笔成交（${bought}）之后` };
}

export function evaluateTier(input: ConditionInput, tier: TierId): ConditionOutcome[] {
  return (input.rules.conditions[tier] ?? []).map((c) => {
    let v: Verdict;
    if (c.fact === "large_low_offering" && c.test) v = noLargeLowOffering(input, fromFact(input, { fact: c.fact, test: c.test, requiresV13: c.requiresV13 }));
    else if (c.fact === "financing_terms_changed" && c.test && tier === "scout-2") v = termsUnchanged(input, fromFact(input, { fact: c.fact, test: c.test, requiresV13: c.requiresV13 }));
    else if (c.fact && c.test) v = fromFact(input, { fact: c.fact, test: c.test, requiresV13: c.requiresV13 });
    else if (c.source === "price_readings") v = trend(input);
    else if (c.source === "positions") v = firstScoutFilled(input);
    else v = noRedFlag(input);
    return { tier, key: c.key, state: v.state, basis: v.basis, since: v.since ?? null };
  });
}
