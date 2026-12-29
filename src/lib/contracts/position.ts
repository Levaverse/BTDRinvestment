import Decimal from "decimal.js";
import { z } from "zod";
import { easternDate } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import { allocateLargestRemainder } from "@/lib/money";
import { DecimalString, IsoDate, Scope } from "./common";

// Position：从 fills 算（不建表，plan 3.1）；函数由地基交付，数据由 trading 写（W-09）。
// 档由订单的唯一键前缀决定：scout-1、scout-2、confirm、upgrade；卖出（purpose 为 sell、trial-sell）减那一档的股数。
// 赎回卖出（purpose 为 redeem-sell）只卖那一位跟投人名下的股数（plan 2.9"赎回"、4.5）：按这笔成交的分摊（follow_allocations）认出是谁，
// 再按他本人在各档的股数（之前每笔成交分给他的股数累计）扣减；他只在一档有股数时只扣那一档（地基返修 a3：F12）。
// 他在几档都有时按他本人各档股数的比例用最大余数法摊（平局给靠前的档）。赎回成交没有分摊、或卖的超过他本人的股数，都抛错。
// 日期一律是美东交易日（plan 1.4）：boughtOn 是这一档第一次买入成交的日子，lastBoughtOn 是最后一次（rules:tier-gap 从它算 28 天，F13、F14）。
export const PositionSchema = z.object({
  scope: Scope,
  tier: z.enum(["scout-1", "scout-2", "confirm", "upgrade", "trial"]),
  shares: DecimalString,
  cost: DecimalString,
  boughtOn: IsoDate.nullable(),
  lastBoughtOn: IsoDate.nullable(),
  conditionsAtBuy: z.array(z.string()),
});
export type Position = z.infer<typeof PositionSchema>;

export class PositionMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PositionMismatchError";
  }
}

type Row = { execution_id: string; quantity: string; price: string; filled_at: unknown; intent_key: string | null; purpose: string | null; side: string | null; fee: string | null; results: unknown; status: string | null };
type AllocRow = { fill_id: string; holder: string; shares: string };

const TIERS = ["scout-1", "scout-2", "confirm", "upgrade"] as const;
type Tier = (typeof TIERS)[number];

function tierOf(intentKey: string, purpose: string): Position["tier"] | null {
  if (purpose.startsWith("trial")) return "trial";
  const t = TIERS.find((x) => intentKey === x || intentKey.startsWith(x + "-"));
  return t ?? null;
}

/** 成交时刻 → 美东交易日；不按进程时区（F14）。 */
function tradeDay(v: unknown, executionId: string): string {
  const at = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(at.getTime())) throw new PositionMismatchError(`成交 ${executionId} 的成交时间读不出`);
  return easternDate(at);
}

/** 卖出按平均成本同比例减掉剩余成本（第三次审查 F5）：100 股成本 300，卖 50 股后剩 50 股、成本 150。 */
function reduce(cur: { shares: Decimal; cost: Decimal }, qty: Decimal) {
  const ratio = cur.shares.isZero() ? new Decimal(0) : qty.div(cur.shares);
  cur.cost = cur.cost.minus(cur.cost.mul(ratio));
  cur.shares = cur.shares.minus(qty);
}

/** 条件属于哪一档：先锋仓两笔（scout-1、scout-2）都看 scout 档的条件；确认仓、升级仓各看各的。 */
function conditionBelongs(conditionTier: string | undefined, positionTier: Position["tier"]): boolean {
  if (!conditionTier) return false;
  if (positionTier === "scout-1" || positionTier === "scout-2") return conditionTier.startsWith("scout");
  return conditionTier === positionTier;
}

type Tally = Map<Position["tier"], { shares: Decimal; cost: Decimal; boughtOn: string | null; lastBoughtOn: string | null; conditions: Set<string> }>;
/** 每位持有人在各档的股数（只算四档，不含试单）。 */
type HolderTiers = Map<string, Map<Tier, Decimal>>;

function addHolding(byHolder: HolderTiers, holder: string, tier: Tier, delta: Decimal) {
  const m = byHolder.get(holder) ?? new Map<Tier, Decimal>();
  m.set(tier, (m.get(tier) ?? new Decimal(0)).plus(delta));
  byHolder.set(holder, m);
}

function redeemForHolders(by: Tally, byHolder: HolderTiers, qty: Decimal, allocs: AllocRow[], executionId: string) {
  if (allocs.length === 0) throw new PositionMismatchError(`赎回卖出 ${executionId} 没有分摊，认不出卖的是谁的股数`);
  const sold = allocs.reduce((acc, a) => acc.plus(a.shares), new Decimal(0));
  if (!sold.neg().eq(qty)) throw new PositionMismatchError(`赎回卖出 ${executionId} 的分摊股数合计和成交对不上`);
  for (const a of allocs) {
    const x = new Decimal(a.shares).neg();
    if (x.lt(0)) throw new PositionMismatchError(`赎回卖出 ${executionId} 给 ${a.holder} 分了正的股数`);
    if (x.isZero()) continue;
    const mine = TIERS.map((t) => ({ tier: t, shares: byHolder.get(a.holder)?.get(t) ?? new Decimal(0) })).filter((h) => h.shares.gt(0));
    const total = mine.reduce((acc, h) => acc.plus(h.shares), new Decimal(0));
    if (x.gt(total)) throw new PositionMismatchError(`赎回卖出 ${executionId} 卖的超过 ${a.holder} 名下的股数`);
    const places = Math.max(x.decimalPlaces(), ...mine.map((h) => h.shares.decimalPlaces()));
    // 平局按档的先后：把档名映射成按顺序排的持有人名，"owner" 让给第一档。
    const name = (i: number) => (i === 0 ? "owner" : `tier-${i}`);
    const split = allocateLargestRemainder(x, mine.map((h, i) => ({ holder: name(i), numerator: h.shares })), total, new Decimal(1).div(new Decimal(10).pow(places)));
    mine.forEach((h, i) => {
      const part = new Decimal(split[name(i)] ?? "0");
      const cur = by.get(h.tier);
      if (!cur || part.gt(cur.shares)) throw new PositionMismatchError(`赎回卖出 ${executionId} 在 ${h.tier} 扣的超过这一档的股数`);
      reduce(cur, part);
      addHolding(byHolder, a.holder, h.tier, part.neg());
    });
  }
}

export async function readPositions(db: Queryable, scope: string): Promise<Position[]> {
  const found = await db.query<Row>(
    `select f.execution_id, f.quantity::text as quantity, f.price::text as price, f.filled_at, o.intent_key, o.purpose, o.side, o.fee::text as fee, d.results, o.status
       from fills f left join order_intents o on o.id = f.order_intent_id and o.scope = f.scope
       left join decisions d on d.id = o.decision_id and d.scope = f.scope
      where f.scope = $1 order by f.filled_at, f.execution_id`,
    [scope],
  );
  // 只有出现赎回卖出时才需要知道每位持有人的股数。
  const allocByFill = new Map<string, AllocRow[]>();
  if (found.rows.some((r) => r.purpose === "redeem-sell")) {
    const allocs = (await db.query<AllocRow>("select fill_id, holder, shares::text as shares from follow_allocations where scope = $1 order by fill_id, holder", [scope])).rows;
    for (const a of allocs) allocByFill.set(String(a.fill_id), [...(allocByFill.get(String(a.fill_id)) ?? []), a]);
  }
  const by: Tally = new Map();
  const byHolder: HolderTiers = new Map();
  for (const r of found.rows) {
    if (!r.intent_key || !r.purpose || !r.side) throw new PositionMismatchError(`成交 ${r.execution_id} 找不到对应的订单`);
    if (r.purpose === "redeem-sell") {
      if (r.side !== "SELL") throw new PositionMismatchError(`赎回订单 ${r.intent_key} 不是卖出`);
      redeemForHolders(by, byHolder, new Decimal(r.quantity), allocByFill.get(r.execution_id) ?? [], r.execution_id);
      continue;
    }
    const tier = tierOf(r.intent_key, r.purpose);
    if (!tier) throw new PositionMismatchError(`订单 ${r.intent_key} 认不出是哪一档`);
    const cur = by.get(tier) ?? { shares: new Decimal(0), cost: new Decimal(0), boughtOn: null, lastBoughtOn: null, conditions: new Set<string>() };
    const qty = new Decimal(r.quantity);
    if (r.side === "BUY") {
      cur.shares = cur.shares.plus(qty);
      cur.cost = cur.cost.plus(qty.mul(r.price));
      const on = tradeDay(r.filled_at, r.execution_id);
      cur.boughtOn = cur.boughtOn === null || on < cur.boughtOn ? on : cur.boughtOn;
      cur.lastBoughtOn = cur.lastBoughtOn === null || on > cur.lastBoughtOn ? on : cur.lastBoughtOn;
      const results = Array.isArray(r.results) ? r.results : ((r.results as { conditions?: unknown[] } | null)?.conditions ?? []);
      // 只收这一档自己的条件（先锋仓两笔共用 scout 档的条件），别的档的条件不算买入依据（第三次审查 F6）。
      for (const c of results as Array<{ key?: string; state?: string; tier?: string }>) if (c.state === "met" && c.key && conditionBelongs(c.tier, tier)) cur.conditions.add(c.key);
    } else {
      if (qty.gt(cur.shares)) throw new PositionMismatchError(`${tier} 卖出的股数超过买入`);
      reduce(cur, qty);
    }
    if (tier !== "trial") for (const a of allocByFill.get(r.execution_id) ?? []) addHolding(byHolder, a.holder, tier, new Decimal(a.shares));
    by.set(tier, cur);
  }
  return [...by.entries()].map(([tier, v]) =>
    PositionSchema.parse({ scope, tier, shares: v.shares.toFixed(), cost: v.cost.toFixed(2), boughtOn: v.boughtOn, lastBoughtOn: v.lastBoughtOn, conditionsAtBuy: [...v.conditions].sort() }),
  );
}

export const totalShares = (positions: Position[]): string => positions.reduce((acc, p) => acc.plus(p.shares), new Decimal(0)).toFixed();
