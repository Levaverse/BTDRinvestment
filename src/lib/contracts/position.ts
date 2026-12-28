import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { day, DecimalString, IsoDate, Scope } from "./common";

// Position：从 fills 算（不建表，plan 3.1）；函数由地基交付，数据由 trading 写（W-09）。
// 档由订单的唯一键前缀决定：scout-1、scout-2、confirm、upgrade；卖出（purpose 为 sell、redeem-sell、trial-sell）减股数。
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

export async function readPositions(db: Queryable, scope: string): Promise<Position[]> {
  const found = await db.query<Row>(
    `select f.execution_id, f.quantity::text as quantity, f.price::text as price, f.filled_at, o.intent_key, o.purpose, o.side, o.fee::text as fee, d.results, o.status
       from fills f left join order_intents o on o.id = f.order_intent_id and o.scope = f.scope
       left join decisions d on d.id = o.decision_id and d.scope = f.scope
      where f.scope = $1 order by f.filled_at, f.execution_id`,
    [scope],
  );
  const by = new Map<Position["tier"], { shares: Decimal; cost: Decimal; boughtOn: string | null; conditions: Set<string> }>();
  for (const r of found.rows) {
    if (!r.intent_key || !r.purpose || !r.side) throw new PositionMismatchError(`成交 ${r.execution_id} 找不到对应的订单`);
    const tier = tierOf(r.intent_key, r.purpose);
    if (!tier) throw new PositionMismatchError(`订单 ${r.intent_key} 认不出是哪一档`);
    const cur = by.get(tier) ?? { shares: new Decimal(0), cost: new Decimal(0), boughtOn: null, conditions: new Set<string>() };
    const qty = new Decimal(r.quantity);
    if (r.side === "BUY") {
      cur.shares = cur.shares.plus(qty);
      cur.cost = cur.cost.plus(qty.mul(r.price));
      cur.boughtOn ??= day(r.filled_at);
      const results = Array.isArray(r.results) ? r.results : ((r.results as { conditions?: unknown[] } | null)?.conditions ?? []);
      for (const c of results as Array<{ key?: string; state?: string }>) if (c.state === "met" && c.key) cur.conditions.add(c.key);
    } else {
      cur.shares = cur.shares.minus(qty);
      if (cur.shares.lt(0)) throw new PositionMismatchError(`${tier} 卖出的股数超过买入`);
    }
    by.set(tier, cur);
  }
  return [...by.entries()].map(([tier, v]) =>
    PositionSchema.parse({ scope, tier, shares: v.shares.toFixed(), cost: v.cost.toFixed(2), boughtOn: v.boughtOn, conditionsAtBuy: [...v.conditions].sort() }),
  );
}

export const totalShares = (positions: Position[]): string => positions.reduce((acc, p) => acc.plus(p.shares), new Decimal(0)).toFixed();
