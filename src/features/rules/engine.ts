import Decimal from "decimal.js";
import { easternDate } from "@/lib/calendar";
import { type Rules, type TierId, tierRule } from "@/lib/policy/rules";
import { previousTrading, shiftTrading } from "./calendar";
import { type ConditionInput, type ConditionOutcome, evaluateTier, plusDays, readingProblem, scoutSecondWindow, todaysReading } from "./conditions";

// 一个决策日的买入判断（plan 2.2）：条件 → 有效期（轮次）→ 间隔 → 防追高。决策任务和历史回放共用，读写数据库都在外面。
export const TIERS = ["scout-1", "scout-2", "confirm", "upgrade"] as const satisfies readonly TierId[];

export type Round = { id: string | null; tier: TierId; openedOn: string; expiresOn: string; status: "open" | "expired" | "filled" | "void"; eventClose: string | null; breakout: string | null };

export type DayInput = ConditionInput & {
  /** 每档最近一轮。 */
  rounds: ReadonlyMap<TierId, Round>;
  /** 最近一轮开始以后，条件曾经变成不满足的档。 */
  broken: ReadonlySet<TierId>;
  /** 某个交易日的收盘价；读不到、不可用为 null。 */
  closeOn(day: string): Promise<string | null>;
};

export type Candidate = { tier: TierId; tranche: number; ratio: string; validUntil: string; chaseCap: string; round: Round };
/** 条件都满足、但被别的规则挡住时，写进逐条结果的补充项（状态恒为 unmet）。 */
/** calendar：交易日历覆盖不到，这一轮的有效期算不出（第 5 轮审查 F1）。 */
export type Gate = { tier: TierId; key: "authorization" | "round-expired" | "calendar" | "tier-gap" | "chase-cap"; basis: string };
export type DayOutcome = { results: ConditionOutcome[]; gates: Gate[]; rounds: Round[]; opened: TierId[]; candidate: Candidate | null };

const trancheOf = (tier: TierId) => (tier === "scout-2" ? 2 : 1);
const groupOf = (tier: string) => (tier.startsWith("scout") ? "scout" : tier);

/**
 * 事件前收盘价：先锋仓最后一个条件公布那天的前一个交易日（plan 2.3）。
 * 那一天交易日历覆盖不到（例如事件早于日历起点）时基准不可用，返回 null：只拦这一档买入（防追高上限算不出），不抛错（第 5 轮审查 F1）。
 */
async function eventClose(input: DayInput, scout: ConditionOutcome[]): Promise<string | null> {
  const filed = scout.map((c) => c.since?.filedAt ?? null);
  if (filed.length === 0 || filed.some((f) => f === null)) return null;
  const last = Math.max(...filed.map((f) => Date.parse(f as string)));
  const before = previousTrading(easternDate(new Date(last)));
  return before === null ? null : input.closeOn(before);
}

/** 任意两档之间至少隔 28 天，从上一档最后一次成交算起；先锋仓两笔之间按它自己的窗口。 */
function gapProblem(input: DayInput, tier: TierId): string | null {
  for (const p of input.positions ?? []) {
    if (p.tier === "trial" || groupOf(p.tier) === groupOf(tier) || !p.lastBoughtOn) continue;
    const free = plusDays(p.lastBoughtOn, input.rules.rounds.minDaysBetweenTiers);
    if (input.day < free) return `${p.tier} 最后一次成交在 ${p.lastBoughtOn}，${free} 起才能买下一档`;
  }
  return null;
}

function capOf(rules: Rules, round: Round): string | null {
  const t = tierRule(rules, round.tier);
  const base = t.chaseCap.kind === "breakout" ? round.breakout : round.eventClose;
  return base === null ? null : new Decimal(base).mul(t.chaseCap.multiplier).toDecimalPlaces(6, Decimal.ROUND_DOWN).toFixed();
}

export async function decideDay(input: DayInput): Promise<DayOutcome> {
  const { rules, day } = input;
  const byTier = new Map(TIERS.map((t) => [t, evaluateTier(input, t)] as const));
  const out: DayOutcome = { results: [...byTier.values()].flat(), gates: [], rounds: [], opened: [], candidate: null };
  // 持仓对不上时分不清哪一档买过，不动轮次，也不买。
  if (!input.positions) return out;
  const reading = todaysReading(input.reading, day);

  for (const tier of TIERS) {
    const conditions = byTier.get(tier) ?? [];
    let last = input.rounds.get(tier) ?? null;
    let live = last?.status === "open" ? { ...last } : null;
    // 条件明确不满足，就是这一档最近一轮的中断依据（第 7 轮审查 F3，docs/decisions/rules.md"轮次中断记录"）：
    // 开着的一轮作废；已过期（含今天刚过期）的一轮也记成作废，条件恢复后按新的一轮起算，不再被"已过期"挡住。
    // 待核实、无法判断只是今天不买，不重开有效期，也不算中断。买完的一轮不动。
    const broke = conditions.some((c) => c.state === "unmet");
    if (last && (last.status === "open" || last.status === "expired") && (broke || (live && day > live.expiresOn))) {
      last = { ...last, status: broke ? "void" : "expired" };
      out.rounds.push(last);
      live = null;
    }
    if (conditions.length === 0 || conditions.some((c) => c.state !== "met")) continue;
    const bought = input.positions.some((p) => p.tier === tier && p.boughtOn !== null);
    if (last?.status === "filled" || (bought && !live)) continue;
    if (day > rules.authorization.lastBuyDay) {
      out.gates.push({ tier, key: "authorization", basis: `授权到 ${rules.authorization.lastBuyDay} 为止` });
      continue;
    }
    if (!live) {
      // 中断直接记在轮次上（void）；broken 是之前各次决策逐条结果里的中断，照旧也算（第 7 轮之前写下的中断只记在那里）。
      if (last && last.status !== "void" && !input.broken.has(tier)) {
        out.gates.push({ tier, key: "round-expired", basis: `${last.openedOn} 开始的一轮到 ${last.expiresOn} 已过期，要等条件不满足后重新满足` });
        continue;
      }
      const filledOn = input.positions.find((p) => p.tier === "scout-1")?.lastBoughtOn;
      const expiresOn = tier === "scout-2" && filledOn ? scoutSecondWindow(rules, filledOn)?.to ?? null : shiftTrading(day, rules.rounds.validTradingDays - 1);
      // 有效期越出交易日历：这一轮开不了，只拦这一档，不抛错。
      if (expiresOn === null) {
        out.gates.push({ tier, key: "calendar", basis: `交易日历覆盖不到，${day} 起 ${rules.rounds.validTradingDays} 个交易日的有效期算不出` });
        continue;
      }
      live = { id: null, tier, openedOn: day, status: "open", eventClose: null, breakout: null, expiresOn };
      out.opened.push(tier);
    }
    // 上限的基准在这一轮第一次算出来就定下，之后不随新的突破点或新披露变。
    if (tierRule(rules, tier).chaseCap.kind === "breakout") live.breakout ??= reading?.breakout ?? null;
    else if (tier === "scout-2") live.eventClose ??= input.rounds.get("scout-1")?.eventClose ?? (await eventClose(input, byTier.get("scout-1") ?? []));
    else live.eventClose ??= await eventClose(input, conditions);
    out.rounds.push(live);

    const gap = gapProblem(input, tier);
    if (gap) {
      out.gates.push({ tier, key: "tier-gap", basis: gap });
      continue;
    }
    const cap = capOf(rules, live);
    const close = reading?.closePrimary ?? null;
    if (cap === null || close === null || new Decimal(close).gt(cap)) {
      const why = cap === null ? "防追高上限算不出：基准收盘价或突破点读不到，或基准日不在交易日历里" : close === null ? `${day} 的收盘价无法判断：${readingProblem(input.reading)}` : `${day} 收盘 ${close}，高于上限 ${cap}`;
      out.gates.push({ tier, key: "chase-cap", basis: why });
      continue;
    }
    out.candidate ??= {
      tier, tranche: trancheOf(tier), ratio: tierRule(rules, tier).ratio, chaseCap: cap, round: live,
      validUntil: live.expiresOn < rules.authorization.lastBuyDay ? live.expiresOn : rules.authorization.lastBuyDay,
    };
  }
  return out;
}
