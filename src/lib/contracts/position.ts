import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { allocateLargestRemainder } from "@/lib/money";
import { day, DecimalString, IsoDate, Scope } from "./common";

// Position：从 fills 算（不建表，plan 3.1）；函数由地基交付，数据由 trading 写（W-09）。
// 档由订单的唯一键前缀决定：scout-1、scout-2、confirm、upgrade；卖出（purpose 为 sell、trial-sell）减那一档的股数。
// 赎回卖出（purpose 为 redeem-sell，docs/wiring.md"场景约定"）卖的是一位跟投人在整个合并仓位里的股数，不属于某一档：
// 按当时各档（不含试单）的股数比例用最大余数法摊到各档（平局给靠前的档），合计等于这笔成交。
export const PositionSchema = z.object({
  scope: Scope,
  tier: z.enum(["scout-1", "scout-2", "confirm", "upgrade", "trial"]),
  shares: DecimalString,
  cost: DecimalString,
  boughtOn: IsoDate.nullable(),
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

const TIERS = ["scout-1", "scout-2", "confirm", "upgrade"] as const;

function tierOf(intentKey: string, purpose: string): Position["tier"] | null {
  if (purpose.startsWith("trial")) return "trial";
  const t = TIERS.find((x) => intentKey === x || intentKey.startsWith(x + "-"));
  return t ?? null;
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

type Tally = Map<Position["tier"], { shares: Decimal; cost: Decimal; boughtOn: string | null; conditions: Set<string> }>;

function redeemAcrossTiers(by: Tally, qty: Decimal, executionId: string) {
  const held = TIERS.map((t) => ({ tier: t, shares: by.get(t)?.shares ?? new Decimal(0) })).filter((x) => x.shares.gt(0));
  const total = held.reduce((acc, x) => acc.plus(x.shares), new Decimal(0));
  if (qty.gt(total)) throw new PositionMismatchError(`赎回卖出 ${executionId} 的股数超过合并仓位`);
  const places = Math.max(qty.decimalPlaces(), ...held.map((x) => x.shares.decimalPlaces()));
  // 平局按档的先后：把档名映射成按顺序排的持有人名，"owner" 让给第一档。
  const name = (i: number) => (i === 0 ? "owner" : `tier-${i}`);
  const split = allocateLargestRemainder(qty, held.map((x, i) => ({ holder: name(i), numerator: x.shares })), total, new Decimal(1).div(new Decimal(10).pow(places)));
  held.forEach((x, i) => {
    const cur = by.get(x.tier);
    if (cur) reduce(cur, new Decimal(split[name(i)] ?? "0"));
  });
}

export async function readPositions(db: Queryable, scope: string): Promise<Position[]> {
  const found = await db.query<Row>(
    `select f.execution_id, f.quantity::text as quantity, f.price::text as price, f.filled_at, o.intent_key, o.purpose, o.side, o.fee::text as fee, d.results, o.status
       from fills f left join order_intents o on o.id = f.order_intent_id and o.scope = f.scope
       left join decisions d on d.id = o.decision_id and d.scope = f.scope
      where f.scope = $1 order by f.filled_at, f.execution_id`,
    [scope],
  );
  const by: Tally = new Map();
  for (const r of found.rows) {
    if (!r.intent_key || !r.purpose || !r.side) throw new PositionMismatchError(`成交 ${r.execution_id} 找不到对应的订单`);
    if (r.purpose === "redeem-sell") {
      if (r.side !== "SELL") throw new PositionMismatchError(`赎回订单 ${r.intent_key} 不是卖出`);
      redeemAcrossTiers(by, new Decimal(r.quantity), r.execution_id);
      continue;
    }
    const tier = tierOf(r.intent_key, r.purpose);
    if (!tier) throw new PositionMismatchError(`订单 ${r.intent_key} 认不出是哪一档`);
    const cur = by.get(tier) ?? { shares: new Decimal(0), cost: new Decimal(0), boughtOn: null, conditions: new Set<string>() };
    const qty = new Decimal(r.quantity);
    if (r.side === "BUY") {
      cur.shares = cur.shares.plus(qty);
      cur.cost = cur.cost.plus(qty.mul(r.price));
      cur.boughtOn ??= day(r.filled_at);
      const results = Array.isArray(r.results) ? r.results : ((r.results as { conditions?: unknown[] } | null)?.conditions ?? []);
      // 只收这一档自己的条件（先锋仓两笔共用 scout 档的条件），别的档的条件不算买入依据（第三次审查 F6）。
      for (const c of results as Array<{ key?: string; state?: string; tier?: string }>) if (c.state === "met" && c.key && conditionBelongs(c.tier, tier)) cur.conditions.add(c.key);
    } else {
      if (qty.gt(cur.shares)) throw new PositionMismatchError(`${tier} 卖出的股数超过买入`);
      reduce(cur, qty);
    }
    by.set(tier, cur);
  }
  return [...by.entries()].map(([tier, v]) =>
    PositionSchema.parse({ scope, tier, shares: v.shares.toFixed(), cost: v.cost.toFixed(2), boughtOn: v.boughtOn, conditionsAtBuy: [...v.conditions].sort() }),
  );
}

export const totalShares = (positions: Position[]): string => positions.reduce((acc, p) => acc.plus(p.shares), new Decimal(0)).toFixed();
