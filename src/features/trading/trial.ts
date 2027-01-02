import Decimal from "decimal.js";
import { easternDate } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import { buyQuantity, roundDown2, sellLimitPrice } from "@/lib/money";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { readEvidence, settleArrived, uncredited } from "./account";
import { marketChecks, openOrderBlock, stateBlock, tooSmall, windowBlock } from "./checks";
import { createIntent, submit } from "./orders";
import { fillsOf, halt, intents, JOB, ledgerMap, notify, sentToday, TERMINAL } from "./store";

// trading.trial（plan 2.7"试单"）：发起人切到 trial 后自动买约 25 USDC、再卖掉实际买到的股数。整个范围只有一条状态记录，通过或失败后不再试。
// 一轮只做一个阶段：这一轮里买单了结，下一轮才卖。

const skipped = (reason: string): JobResult => ({ status: "skipped", reason });
const done = (status: string): JobResult => ({ status: "ok", details: { trial: status } });

type Trial = { status: string; bought: Decimal; buyDays: number; sellDays: number };

async function save(db: Queryable, ctx: JobContext, t: Partial<Record<"status" | "bought_shares" | "sold_shares" | "loss_usdc" | "buy_days" | "sell_days" | "started_on" | "reason", string | number>>) {
  const keys = Object.keys(t) as (keyof typeof t)[];
  await db.query(
    `update trial_runs set ${keys.map((k, i) => `${k} = $${i + 3}`).join(", ")}, updated_at = $2 where scope = $1`,
    [ctx.scope, ctx.now.toISOString(), ...keys.map((k) => t[k])],
  );
}

async function fail(db: Queryable, ctx: JobContext, reason: string) {
  await save(db, ctx, { status: "failed", reason });
  await halt(db, ctx, JOB.trial, reason);
  await notify(db, ctx, JOB.trial, "trial-result", "trial-result", { result: "失败", reason });
}

async function traded(db: Queryable, scope: string, purpose: "trial-buy" | "trial-sell") {
  const orders = await intents(db, scope, [purpose]);
  const fills = await fillsOf(db, scope);
  let shares = new Decimal(0);
  let amount = new Decimal(0);
  let fee = new Decimal(0);
  for (const o of orders) {
    for (const f of fills.filter((x) => x.orderIntentId === o.id)) {
      shares = shares.plus(f.quantity);
      amount = amount.plus(new Decimal(f.quantity).mul(f.price));
    }
    fee = fee.plus(o.fee ?? "0");
  }
  return { orders, shares, amount, fee };
}

/** 买单都了结以后：买到了就转去卖；一股没买到当天算没开始，最多 3 天。 */
async function afterBuy(ctx: JobContext): Promise<JobResult> {
  return ctx.db(async (db) => {
    const buy = await traded(db, ctx.scope, "trial-buy");
    if (buy.orders.some((o) => !TERMINAL.includes(o.status))) return done("buying");
    const t = (await db.query<{ buy_days: number }>("select buy_days from trial_runs where scope = $1", [ctx.scope])).rows[0];
    if (buy.shares.gt(0)) {
      await save(db, ctx, { status: "selling", bought_shares: buy.shares.toFixed() });
      return done("selling");
    }
    if (Number(t?.buy_days ?? 0) >= ctx.rules.trial.maxDays) {
      await fail(db, ctx, "trial-nothing-bought");
      return done("failed");
    }
    await save(db, ctx, { status: "not_started" });
    return done("not_started");
  });
}

async function startBuy(ctx: JobContext, t: Trial): Promise<JobResult> {
  const blocked = windowBlock(ctx) ?? (await openOrderBlock(ctx));
  if (blocked) return skipped(blocked);
  const gate = await stateBlock(ctx, "BUY");
  if (gate.paused) return skipped(gate.paused);
  const auth = ctx.rules.authorization;
  if (easternDate(ctx.now) > auth.lastBuyDay) return skipped("authorization-expired");
  if (sentToday(await ctx.db((db) => intents(db, ctx.scope, ["trial-buy"]), { readOnly: true }), ctx.now).length > 0) return skipped("one-trial-buy-per-day");
  const market = await marketChecks(ctx, JOB.trial, "BUY");
  if (!market.ok) return skipped(market.reason);
  // 试单不看防追高上限（plan 2.6 第 6 项只对买入决策）：限价就是参考价 × 1.02。
  const price = roundDown2(new Decimal(market.reference).mul(ctx.rules.money.buyLimitMultiplier));
  const feeReserve = ctx.rules.money.feeReservePerOrder;
  const cash = Decimal.min(
    new Decimal(ctx.rules.trial.targetUsdc).plus(feeReserve),
    ctx.rules.trial.maxUsdcInclFees,
    await ctx.db(async (db) => (await ledgerMap(db, ctx.scope)).get("owner")?.available ?? "0", { readOnly: true }),
    market.balances.usdcFree ?? "0",
  );
  const quantity = buyQuantity(cash, price, market.step, feeReserve);
  if (tooSmall(quantity, price, market.rules)) return skipped("not-enough-cash");
  const order = await ctx.db(async (db) => {
    await save(db, ctx, { status: "buying", buy_days: t.buyDays + 1, ...(t.buyDays === 0 ? { started_on: easternDate(ctx.now) } : {}) });
    return createIntent(db, ctx, JOB.trial, { key: "trial-buy", side: "BUY", purpose: "trial-buy", price, quantity, lockVersion: null });
  });
  await submit(ctx, JOB.trial, order);
  return afterBuy(ctx);
}

async function afterSell(ctx: JobContext): Promise<JobResult> {
  return ctx.db(async (db) => {
    const buy = await traded(db, ctx.scope, "trial-buy");
    const sell = await traded(db, ctx.scope, "trial-sell");
    const left = buy.shares.minus(sell.shares);
    await save(db, ctx, { sold_shares: sell.shares.toFixed(), ...(left.lte(0) ? { status: "awaiting_settlement" } : {}) });
    return done(left.lte(0) ? "awaiting_settlement" : "selling");
  });
}

async function continueSell(ctx: JobContext, t: Trial): Promise<JobResult> {
  const state = await ctx.db(async (db) => ({ buy: await traded(db, ctx.scope, "trial-buy"), sell: await traded(db, ctx.scope, "trial-sell") }), { readOnly: true });
  if (state.sell.orders.some((o) => !TERMINAL.includes(o.status))) return done("selling");
  const left = state.buy.shares.minus(state.sell.shares);
  if (left.lte(0)) return afterSell(ctx);
  if (sentToday(state.sell.orders, ctx.now).length > 0) return skipped("one-trial-sell-per-day");
  if (t.sellDays >= ctx.rules.trial.maxDays) {
    await ctx.db((db) => fail(db, ctx, "trial-not-sold"));
    return done("failed");
  }
  const blocked = windowBlock(ctx) ?? (await openOrderBlock(ctx));
  if (blocked) return skipped(blocked);
  const gate = await stateBlock(ctx, "SELL");
  if (gate.paused) return skipped(gate.paused);
  const market = await marketChecks(ctx, JOB.trial, "SELL");
  if (!market.ok) return skipped(market.reason);
  const price = sellLimitPrice(market.reference, "0", ctx.rules.money.sellLimitMultiplier);
  const order = await ctx.db(async (db) => {
    await save(db, ctx, { sell_days: t.sellDays + 1, sold_shares: state.sell.shares.toFixed() });
    return createIntent(db, ctx, JOB.trial, { key: "trial-sell", side: "SELL", purpose: "trial-sell", price, quantity: left.toFixed(), lockVersion: null });
  });
  await submit(ctx, JOB.trial, order);
  return afterSell(ctx);
}

/** 卖出所得到账才算通过；损耗记下来，只算在发起人的本金里。 */
async function settleTrial(ctx: JobContext): Promise<JobResult> {
  const balances = await ctx.adapters.exchange.balances();
  if (!balances.ok) return skipped("balance-unreadable");
  const evidence = await readEvidence(ctx, balances.value);
  return ctx.db(async (db) => {
    await settleArrived(db, ctx, JOB.trial, balances.value, evidence);
    const buy = await traded(db, ctx.scope, "trial-buy");
    const sell = await traded(db, ctx.scope, "trial-sell");
    const sold = new Set((await fillsOf(db, ctx.scope)).filter((f) => sell.orders.some((o) => o.id === f.orderIntentId)).map((f) => f.executionId));
    if ((await uncredited(db, ctx.scope)).some((s) => sold.has(s.executionId))) return skipped("proceeds-not-arrived");
    const loss = Decimal.max(buy.amount.plus(buy.fee).minus(sell.amount.minus(sell.fee)), 0).toFixed(6);
    await save(db, ctx, { status: "passed", loss_usdc: loss });
    await notify(db, ctx, JOB.trial, "trial-result", "trial-result", { result: "通过", loss });
    return done("passed");
  });
}

export async function runTrial(ctx: JobContext): Promise<JobResult> {
  const gate = await stateBlock(ctx, "SELL");
  if (gate.mode !== "trial") return skipped(`mode-${gate.mode}`);
  const t = await ctx.db(async (db) => {
    await db.query("insert into trial_runs (scope, produced_by, status) values ($1, $2, 'not_started') on conflict (scope) do nothing", [ctx.scope, JOB.trial]);
    const r = (await db.query<{ status: string; bought_shares: string; buy_days: number; sell_days: number }>("select status, bought_shares::text as bought_shares, buy_days, sell_days from trial_runs where scope = $1", [ctx.scope])).rows[0]!;
    return { status: r.status, bought: new Decimal(r.bought_shares), buyDays: Number(r.buy_days), sellDays: Number(r.sell_days) };
  });
  if (t.status === "not_started") return startBuy(ctx, t);
  if (t.status === "buying") return afterBuy(ctx);
  if (t.status === "selling") return continueSell(ctx, t);
  if (t.status === "awaiting_settlement") return settleTrial(ctx);
  return skipped(`trial-${t.status}`);
}
