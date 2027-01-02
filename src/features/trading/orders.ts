import Decimal from "decimal.js";
import { MainnetBlockedError, OrderBlockedError } from "@/lib/adapters/exchange";
import type { OrderDetail, Trade } from "@/lib/adapters/exchange/parse";
import type { Queryable } from "@/lib/db/types";
import { recordSale, release, reserve, settle } from "@/lib/ledger/holder-ledger";
import { allocateLargestRemainder, clientOrderId, reservation } from "@/lib/money";
import { Deferred, type JobContext } from "@/lib/runner/types";
import {
  allocations, fillsOf, halt, intentById, intents, ledgerMap, lockPrincipals, notify, SYMBOL, TERMINAL,
  type Allocation, type Fill, type Intent, type Purpose,
} from "./store";

// 下单流程与订单状态机（plan 2.7）：预留 → 已发送 → 已受理 → 终态，另有不明。
// 写意向、记成交、了结各在一个事务里；对交易所的请求都在事务之外。重跑按同一个 clientOrderId 查单，不换号重下。

const SHARE_STEP = "1";

export type NewOrder = {
  key: string;
  side: "BUY" | "SELL";
  purpose: Purpose;
  price: string;
  quantity: string;
  decisionId?: string | null;
  proposalId?: string | null;
  redemptionId?: string | null;
  lockVersion: number | null;
};

const split = (total: Decimal.Value, weights: { holder: string; weight: Decimal }[], step: string): Record<string, string> => {
  const live = weights.filter((w) => w.weight.gt(0));
  const sum = live.reduce((a, w) => a.plus(w.weight), new Decimal(0));
  if (sum.lte(0)) throw new Error("no-holder-weight");
  return allocateLargestRemainder(total, live.map((w) => ({ holder: w.holder, numerator: w.weight })), sum, step);
};
/** 手续费按 0.01 分（plan 2.9 舍入）；交易所给的位数更多时按它的位数分。 */
const feeStep = (fee: Decimal) => new Decimal(1).div(new Decimal(10).pow(Math.max(2, fee.decimalPlaces()))).toFixed();

/** 一张买单里每位持有人要预留多少（plan 2.1、2.7、2.8）：股数和手续费预留按快照本金分；没有快照时全算发起人。 */
export async function buyReservations(db: Queryable, scope: string, price: string, quantity: string, feeReserve: string, lockVersion: number | null): Promise<Array<{ holder: string; shares: Decimal; amount: string }>> {
  if (lockVersion === null) return [{ holder: "owner", shares: new Decimal(quantity), amount: reservation(price, quantity, feeReserve) }];
  const weights = (await lockPrincipals(db, scope, lockVersion)).map((p) => ({ holder: p.holder, weight: p.principal }));
  const shares = split(quantity, weights, SHARE_STEP);
  const fees = split(feeReserve, weights, "0.01");
  return weights.map((w) => {
    const n = shares[w.holder] ?? "0";
    return { holder: w.holder, shares: new Decimal(n), amount: reservation(price, n, fees[w.holder] ?? "0") };
  });
}

/** 写意向并预留资金（卖单不预留资金）。调用方在同一个事务里先做完自己的核对和"确认标为已用"。 */
export async function createIntent(db: Queryable, ctx: JobContext, job: string, o: NewOrder): Promise<Intent> {
  const attempt = 1 + Math.max(0, ...(await intents(db, ctx.scope)).filter((i) => i.intentKey === o.key).map((i) => i.attempt));
  const feeReserve = ctx.rules.money.feeReservePerOrder;
  const cid = clientOrderId(ctx.scope, o.key, attempt);
  const row = (await db.query<{ id: string }>(
    `insert into order_intents (scope, produced_by, created_at, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, reserved_usdc, status, decision_id, proposal_id, redemption_id, lock_version, status_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'reserved', $12, $13, $14, $15, $3) returning id::text as id`,
    [ctx.scope, job, ctx.now.toISOString(), o.key, attempt, cid, o.side, o.purpose, o.price, o.quantity,
      o.side === "BUY" ? reservation(o.price, o.quantity, feeReserve) : "0", o.decisionId ?? null, o.proposalId ?? null, o.redemptionId ?? null, o.lockVersion],
  )).rows[0];
  const id = row!.id;
  if (o.side === "BUY") {
    for (const r of await buyReservations(db, ctx.scope, o.price, o.quantity, feeReserve, o.lockVersion)) {
      if (new Decimal(r.amount).lte(0)) continue;
      await reserve(db, { scope: ctx.scope, holder: r.holder, ref: id, reason: "买单预留", lockVersion: o.lockVersion, producedBy: job, amount: r.amount });
    }
  }
  return intentById(db, ctx.scope, id);
}

/** 发单：先改成"已发送"再发请求；返回后马上按自己的编号查单。 */
export async function submit(ctx: JobContext, job: string, intent: Intent): Promise<Intent> {
  ctx.fault("trading.after-intent");
  await setStatus(ctx, intent.id, "sent", null);
  try {
    const res = await ctx.adapters.exchange.placeOrder(
      { side: intent.side, price: new Decimal(intent.limitPrice).toFixed(2), quantity: intent.quantity, clientOrderId: intent.clientOrderId },
      { mode: await ctx.db(async (db) => String((await db.query<{ mode: string }>("select mode from system_state where scope = $1", [ctx.scope])).rows[0]?.mode ?? "watch")), scope: ctx.scope, db: ctx.db, ensureRunnerLock: ctx.ensureRunnerLock },
    );
    if (!res.ok && res.failure.kind !== "unknown" && res.failure.kind !== "duplicate-client-id" && res.failure.kind !== "malformed") {
      await ctx.db((db) => finalize(db, ctx, job, intent.id, "rejected", "0", `place-${res.failure.kind}`));
      return ctx.db((db) => intentById(db, ctx.scope, intent.id));
    }
    if (!res.ok && (res.failure.kind === "unknown" || res.failure.kind === "malformed")) await setStatus(ctx, intent.id, "unknown", null);
    else {
      if (res.ok) await setStatus(ctx, intent.id, "accepted", null);
      ctx.fault("trading.after-accepted");
    }
  } catch (error) {
    // 一个请求都没发出去：发单前一刻被拦下（暂停、锁、交易闸），或限频冷却中。
    if (!(error instanceof OrderBlockedError || error instanceof MainnetBlockedError || error instanceof Deferred)) throw error;
    await ctx.db((db) => finalize(db, ctx, job, intent.id, "canceled", "0", "blocked-before-send"));
    return ctx.db((db) => intentById(db, ctx.scope, intent.id));
  }
  return resolve(ctx, job, intent.id);
}

async function setStatus(ctx: JobContext, id: string, status: string, reason: string | null) {
  await ctx.db((db) =>
    db.query("update order_intents set status = $3, status_at = $4, reason = $5 where scope = $1 and id = $2", [ctx.scope, id, status, ctx.now.toISOString(), reason]),
  );
}

const ageMs = (ctx: JobContext, at: Date) => ctx.now.getTime() - at.getTime();

/** 查不清结果（plan 2.7 第 5 项）：记"不明"，满 10 分钟全停。 */
async function markUnknown(ctx: JobContext, job: string, o: Intent): Promise<Intent> {
  if (o.status !== "unknown") await setStatus(ctx, o.id, "unknown", null);
  else if (ageMs(ctx, o.statusAt) >= ctx.rules.preTrade.unknownHaltMinutes * 60_000) await ctx.db((db) => halt(db, ctx, job, "order-unknown"));
  return ctx.db((db) => intentById(db, ctx.scope, o.id));
}

async function queryDetail(ctx: JobContext, o: Intent): Promise<{ kind: "found"; detail: OrderDetail } | { kind: "not-found" } | { kind: "unclear" }> {
  try {
    const r = await ctx.adapters.exchange.orderDetail(o.clientOrderId);
    if (r.ok) return r.value.status === "UNKNOWN" ? { kind: "unclear" } : { kind: "found", detail: r.value };
    return r.failure.kind === "error" && r.failure.code === -2013 ? { kind: "not-found" } : { kind: "unclear" };
  } catch (error) {
    if (error instanceof Deferred) return { kind: "unclear" };
    throw error;
  }
}

/** 查清一张未了结的单：查单、记成交、超时撤单、到终态就了结。 */
export async function resolve(ctx: JobContext, job: string, id: string, allowCancel = true): Promise<Intent> {
  const read = () => ctx.db((db) => intentById(db, ctx.scope, id));
  const o = await read();
  if (TERMINAL.includes(o.status)) return o;
  const q = await queryDetail(ctx, o);
  if (q.kind === "not-found" && o.status === "reserved") {
    // 停在"预留"、交易所查不到：第一次查不到起等 10 分钟再查一次，仍查不到才作废（plan 2.7 第 6 项）。
    if (o.reason !== "not-found") await setStatus(ctx, id, "reserved", "not-found");
    else if (ageMs(ctx, o.statusAt) >= ctx.rules.preTrade.unknownHaltMinutes * 60_000) await ctx.db((db) => finalize(db, ctx, job, id, "canceled", "0", "voided-not-found"));
    return read();
  }
  if (q.kind !== "found") return markUnknown(ctx, job, o);
  const d = q.detail;
  const filled = new Decimal(d.filledQty ?? "0");
  const recorded = await recordFills(ctx, job, o, filled);
  // 终态却没给成交数量，或数量和终态对不上：不知道到底成交了多少，订单不了结、预留不释放，接着按同一编号查，超时全停。
  const contradiction = d.terminal && (d.filledQty === null || filled.gt(o.quantity) || (d.status === "FILLED" && !filled.eq(o.quantity)) || (d.status === "REJECTED" && filled.gt(0)));
  const complete = !contradiction && recorded.total.eq(filled) && (d.terminal ? filled.eq(0) || d.fee !== null : true);
  if (d.terminal && complete) {
    const status = filled.gt(0) ? (filled.gte(o.quantity) ? "filled" : "partial_canceled") : d.status === "REJECTED" ? "rejected" : d.status === "EXPIRED" ? "expired" : "canceled";
    await ctx.db((db) => finalize(db, ctx, job, id, status, d.fee ?? "0", null));
    return read();
  }
  if (o.status !== "accepted") await setStatus(ctx, id, "accepted", null);
  if (recorded.added > 0 && !d.terminal) ctx.fault("trading.after-partial-fill");
  const age = ageMs(ctx, o.createdAt);
  if (!d.terminal && allowCancel && age >= ctx.rules.preTrade.orderTimeoutSeconds * 1000) {
    try {
      await ctx.adapters.exchange.cancelOrder(o.clientOrderId);
    } catch (error) {
      if (!(error instanceof Deferred)) throw error;
    }
    ctx.fault("trading.during-cancel");
    return resolve(ctx, job, id, false);
  }
  // 交易所说结束了，成交明细却对不上：等下一轮；久了对不上就全停。
  if (d.terminal && age >= ctx.rules.preTrade.unknownHaltMinutes * 60_000) await ctx.db((db) => halt(db, ctx, job, "fills-mismatch"));
  return read();
}

/**
 * 按 executionId 去重记成交（plan 2.7 第 4 项）。成交查询不带订单号：同一时间只有一张未了结的单，还没记过的成交就是它的；
 * 加上已记的要正好等于订单的成交股数，否则这一轮不记。
 */
async function recordFills(ctx: JobContext, job: string, o: Intent, filled: Decimal): Promise<{ total: Decimal; added: number }> {
  const sum = (list: { quantity: string }[]) => list.reduce((a, f) => a.plus(f.quantity), new Decimal(0));
  const mine = await ctx.db((db) => fillsOf(db, ctx.scope, o.id));
  if (filled.lte(sum(mine))) return { total: sum(mine), added: 0 };
  let history;
  try {
    history = await ctx.adapters.exchange.tradeHistory(Math.min(o.createdAt.getTime(), ctx.now.getTime()) - 86_400_000, ctx.now.getTime() + 60_000);
  } catch (error) {
    if (error instanceof Deferred) return { total: sum(mine), added: 0 };
    throw error;
  }
  if (!history.ok || !history.value.complete) return { total: sum(mine), added: 0 };
  const known = new Set((await ctx.db((db) => fillsOf(db, ctx.scope))).map((f) => f.executionId));
  const fresh: Trade[] = history.value.trades.filter((t) => !known.has(t.executionId));
  const total = sum(mine).plus(fresh.reduce((a, t) => a.plus(t.qty), new Decimal(0)));
  if (!total.eq(filled)) return { total: sum(mine), added: 0 };
  await ctx.db(async (db) => {
    for (const t of fresh) await insertFill(db, ctx, job, o, t);
  });
  return { total, added: fresh.length };
}

async function insertFill(db: Queryable, ctx: JobContext, job: string, o: Intent, t: Trade) {
  const inserted = await db.query(
    `insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (scope, execution_id) do nothing`,
    [ctx.scope, job, t.executionId, o.id, o.clientOrderId, t.qty, t.price, ctx.now.toISOString()],
  );
  if ((inserted.rowCount ?? 0) === 0) return;
  if (o.lockVersion === null) {
    if (o.side === "SELL") await recordSale(db, { scope: ctx.scope, holder: "owner", executionId: t.executionId, shares: t.qty, lockVersion: null, producedBy: job });
    return;
  }
  const holders = await fillShares(db, ctx.scope, o, t.qty);
  for (const [holder, shares] of holders) {
    const signed = o.side === "SELL" ? shares.neg() : shares;
    await db.query(
      `insert into follow_allocations (scope, produced_by, fill_id, holder, shares, amount, fee, lock_version)
       values ($1, $2, $3, $4, $5, $6, 0, $7) on conflict (scope, fill_id, holder) do nothing`,
      [ctx.scope, job, t.executionId, holder, signed.toFixed(), shares.mul(t.price).toFixed(6), o.lockVersion],
    );
    if (o.side === "SELL" && shares.gt(0)) await recordSale(db, { scope: ctx.scope, holder, executionId: t.executionId, shares: shares.toFixed(), lockVersion: o.lockVersion, producedBy: job });
  }
}

/**
 * 这一笔成交每位持有人分到几股（plan 2.9 舍入）。先定整张单每人的股数：买单按快照本金，确认卖出按卖之前各人的股数，赎回卖出全是赎回人的；
 * 每笔成交再按各人还没分到的股数做最大余数法，所以任何人都不会超过自己那一份。
 */
async function fillShares(db: Queryable, scope: string, o: Intent, qty: string): Promise<Array<[string, Decimal]>> {
  const ids = new Set((await fillsOf(db, scope, o.id)).map((f) => f.executionId));
  const done = new Map<string, Decimal>();
  for (const a of await allocations(db, scope)) if (ids.has(a.fillId)) done.set(a.holder, (done.get(a.holder) ?? new Decimal(0)).plus(a.shares.abs()));
  let planned: Record<string, string>;
  if (o.side === "BUY") {
    planned = split(o.quantity, (await lockPrincipals(db, scope, o.lockVersion!)).map((p) => ({ holder: p.holder, weight: p.principal })), SHARE_STEP);
  } else if (o.purpose === "redeem-sell") {
    const r = (await db.query<{ follower_id: string }>("select follower_id::text as follower_id from redemptions where scope = $1 and id = $2", [scope, o.redemptionId])).rows[0];
    if (!r) throw new Error("redemption-missing");
    planned = { [r.follower_id]: o.quantity };
  } else {
    const ledger = await ledgerMap(db, scope);
    planned = split(o.quantity, [...ledger.values()].map((h) => ({ holder: h.holder, weight: new Decimal(h.shares).plus(done.get(h.holder) ?? 0) })), SHARE_STEP);
  }
  const holders = Object.keys(planned);
  const left = holders.map((holder) => ({ holder, weight: new Decimal(planned[holder]!).minus(done.get(holder) ?? 0) }));
  const now = split(qty, left, SHARE_STEP);
  return holders.map((h) => [h, new Decimal(now[h] ?? "0")]);
}

/**
 * 订单级手续费到终态时只记一次（plan 2.7 第 4 项）：先按持有人分，再记到他自己实际有股数进出的成交上（按成交先后，一笔装不下顺延），
 * 这样每个人的手续费都在他自己的卖出所得里扣掉。
 */
async function allocateFee(db: Queryable, scope: string, o: Intent, fills: Fill[], fee: Decimal) {
  if (fills.length === 0 || fee.lte(0)) return;
  const order = new Map(fills.map((f, i) => [f.executionId, i]));
  const mine = (await allocations(db, scope)).filter((a) => order.has(a.fillId)).sort((a, b) => order.get(a.fillId)! - order.get(b.fillId)!);
  const weights = o.side === "BUY"
    ? (await lockPrincipals(db, scope, o.lockVersion!)).map((p) => ({ holder: p.holder, weight: p.principal }))
    : [...new Set(mine.map((a) => a.holder))].map((holder) => ({ holder, weight: mine.filter((a) => a.holder === holder).reduce((s, a) => s.plus(a.shares.abs()), new Decimal(0)) }));
  for (const [holder, part] of Object.entries(split(fee, weights, feeStep(fee)))) {
    const rows = mine.filter((a) => a.holder === holder);
    const traded = rows.filter((a) => !a.shares.isZero());
    const targets = traded.length > 0 ? traded : rows.slice(0, 1);
    let left = new Decimal(part);
    for (const [i, a] of targets.entries()) {
      const take = i === targets.length - 1 ? left : Decimal.min(left, a.amount);
      left = left.minus(take);
      await db.query("update follow_allocations set fee = $4 where scope = $1 and fill_id = $2 and holder = $3", [scope, a.fillId, holder, take.toFixed()]);
    }
  }
}

/** 到终态：记状态与手续费，按实际数字结算或释放预留，发通知、写复盘；连续两次被拒就全停。 */
async function finalize(db: Queryable, ctx: JobContext, job: string, id: string, status: string, fee: string, reason: string | null) {
  const o = await intentById(db, ctx.scope, id);
  if (TERMINAL.includes(o.status)) return;
  const fills = await fillsOf(db, ctx.scope, id);
  const charged = new Decimal(fills.length > 0 ? fee : "0");
  if (o.lockVersion !== null) await allocateFee(db, ctx.scope, o, fills, charged);
  if (o.side === "BUY") {
    const ids = new Set(fills.map((f) => f.executionId));
    const alloc: Allocation[] = o.lockVersion === null ? [] : (await allocations(db, ctx.scope)).filter((a) => ids.has(a.fillId));
    const cost = fills.reduce((a, f) => a.plus(new Decimal(f.quantity).mul(f.price)), new Decimal(0));
    const shares = fills.reduce((a, f) => a.plus(f.quantity), new Decimal(0));
    for (const r of await buyReservations(db, ctx.scope, o.limitPrice, o.quantity, ctx.rules.money.feeReservePerOrder, o.lockVersion)) {
      if (new Decimal(r.amount).lte(0)) continue;
      const mine = alloc.filter((a) => a.holder === r.holder);
      const spent = o.lockVersion === null ? cost.plus(charged) : mine.reduce((s, a) => s.plus(a.amount).plus(a.fee), new Decimal(0));
      const got = o.lockVersion === null ? shares : mine.reduce((s, a) => s.plus(a.shares), new Decimal(0));
      const move = { scope: ctx.scope, holder: r.holder, ref: id, lockVersion: o.lockVersion, producedBy: job };
      if (fills.length === 0) await release(db, { ...move, reason: "没有成交：释放预留", amount: r.amount });
      else await settle(db, { ...move, reason: "买单结算", reserved: r.amount, spent: spent.toFixed(6), sharesDelta: got.toFixed() });
    }
  }
  await db.query("update order_intents set status = $3, fee = $4, status_at = $5, reason = $6 where scope = $1 and id = $2", [ctx.scope, id, status, charged.toFixed(6), ctx.now.toISOString(), reason]);
  if (fills.length > 0) {
    const shares = fills.reduce((a, f) => a.plus(f.quantity), new Decimal(0)).toFixed();
    await notify(db, ctx, job, `fill:${o.clientOrderId}`, "trade-fill", { symbol: SYMBOL, side: o.side, shares, limitPrice: new Decimal(o.limitPrice).toFixed(2), fee: charged.toFixed(2), purpose: o.purpose });
    await db.query("insert into trade_reviews (scope, produced_by, order_intent_id, decision_id, summary) values ($1, $2, $3, $4, $5)", [
      ctx.scope, job, id, o.decisionId, `${o.purpose} ${o.side} ${shares}/${o.quantity} 股，限价 ${new Decimal(o.limitPrice).toFixed(2)}，手续费 ${charged.toFixed(2)}，${status}`,
    ]);
  }
  if (status === "rejected") {
    const last = (await intents(db, ctx.scope)).filter((i) => TERMINAL.includes(i.status) && i.producedBy.startsWith("trading.") && i.reason !== "voided-not-found" && i.reason !== "blocked-before-send").slice(-2);
    if (last.length === 2 && last.every((i) => i.status === "rejected")) await halt(db, ctx, job, "two-order-failures");
  }
}
