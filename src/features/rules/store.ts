import { day as dayOf, dec } from "@/lib/contracts/common";
import { type PriceReading, latestReading } from "@/lib/contracts/price-reading";
import type { Unavailable } from "@/lib/contracts/common";
import type { Queryable } from "@/lib/db/types";
import type { Rules, TierId } from "@/lib/policy/rules";
import type { FlagRecord } from "./conditions";
import { type Round, TIERS } from "./engine";

// rules 自己的表（buy_rounds、red_flags、decisions、sell_proposals）的读写，和 W-05 按日读数的缓存。
type Row = Record<string, unknown>;

/** W-05 按日取读数，同一天只查一次。返回的可能是更早一天的读数，由调用方核对日期。 */
export function readingReader(db: Queryable, scope: string) {
  const cache = new Map<string, Promise<PriceReading | Unavailable>>();
  const readingOn = (day: string) => {
    const hit = cache.get(day) ?? latestReading(db, scope, day);
    cache.set(day, hit);
    return hit;
  };
  const closeOn = async (day: string) => {
    const r = await readingOn(day);
    return "status" in r || r.tradingDay !== day ? null : r.closePrimary;
  };
  return { readingOn, closeOn };
}

export async function latestRounds(db: Queryable, scope: string): Promise<Map<TierId, Round>> {
  const rows = (await db.query<Row>("select distinct on (tier) id, tier, opened_on, expires_on, status, event_close, breakout from buy_rounds where scope = $1 order by tier, opened_on desc", [scope])).rows;
  const out = new Map<TierId, Round>();
  for (const r of rows) {
    const tier = TIERS.find((t) => t === r.tier);
    if (!tier) continue;
    out.set(tier, { id: String(r.id), tier, openedOn: dayOf(r.opened_on) as string, expiresOn: dayOf(r.expires_on) as string, status: r.status as Round["status"], eventClose: dec(r.event_close), breakout: dec(r.breakout) });
  }
  return out;
}

/** 最近一轮开始以后的决策里，哪些档的条件曾经不满足。只看规则文件登记的条件键，补充项（超过上限之类）不算条件中断。 */
export async function brokenTiers(db: Queryable, scope: string, rules: Rules, rounds: ReadonlyMap<TierId, Round>, before: string): Promise<Set<TierId>> {
  const closed = [...rounds.values()].filter((r) => r.status !== "filled");
  if (closed.length === 0) return new Set();
  const since = closed.map((r) => r.openedOn).sort()[0] as string;
  const rows = (await db.query<{ d: string; results: unknown }>("select decision_date::text as d, results from decisions where scope = $1 and decision_date > $2::date and decision_date < $3::date", [scope, since, before])).rows;
  const out = new Set<TierId>();
  for (const r of closed) {
    const keys = new Set((rules.conditions[r.tier] ?? []).map((c) => c.key));
    const broke = rows.some((x) => x.d > r.openedOn && Array.isArray(x.results) && (x.results as Array<{ tier?: string; key?: string; state?: string }>).some((c) => c.tier === r.tier && c.state === "unmet" && keys.has(c.key ?? "")));
    if (broke) out.add(r.tier);
  }
  return out;
}

export async function saveRound(db: Queryable, scope: string, producedBy: string, r: Round, decisionId: string | null): Promise<void> {
  if (r.id) {
    await db.query("update buy_rounds set status = $3, event_close = $4, breakout = $5, decision_id = coalesce($6, decision_id) where scope = $1 and id = $2", [scope, r.id, r.status, r.eventClose, r.breakout, decisionId]);
    return;
  }
  await db.query(
    "insert into buy_rounds (scope, produced_by, tier, tranche, opened_on, expires_on, status, decision_id, event_close, breakout) values ($1, $2, $3, $4, $5::date, $6::date, $7, $8, $9, $10)",
    [scope, producedBy, r.tier, r.tier === "scout-2" ? 2 : 1, r.openedOn, r.expiresOn, r.status, decisionId, r.eventClose, r.breakout],
  );
}

export async function flagHistory(db: Queryable, scope: string): Promise<FlagRecord[]> {
  const rows = (await db.query<Row>("select code, basis, detected_on, acknowledged_at from red_flags where scope = $1 order by detected_on, code, basis", [scope])).rows;
  return rows.map((r) => ({ code: String(r.code), basis: String(r.basis), detectedOn: dayOf(r.detected_on) as string, acknowledged: r.acknowledged_at !== null }));
}
