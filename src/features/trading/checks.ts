import Decimal from "decimal.js";
import type { Balances, SymbolRules } from "@/lib/adapters/exchange/parse";
import { CalendarUnavailableError, inOrderWindow } from "@/lib/calendar";
import { floorToStep } from "@/lib/money";
import type { JobContext } from "@/lib/runner/types";
import { effectivePause } from "@/lib/state/pending-pause";
import { readSystemState } from "@/lib/state/system-state";
import { checkAccount, readEvidence } from "./account";
import { notify, openIntents, SYMBOL } from "./store";

// 下单前检查（plan 2.6）里买入、卖出、试单、赎回卖出共用的几项。任一项不过就不下单，返回简短原因。

/** 模式与暂停（第 1、2 项）。买入停买、全停都拦；卖出只有全停拦。 */
export async function stateBlock(ctx: JobContext, side: "BUY" | "SELL"): Promise<{ mode: string; paused: string | null }> {
  return ctx.db(async (db) => {
    const state = await readSystemState(db, ctx.scope);
    const level = await effectivePause(db, ctx.scope);
    const paused = level === "all" ? "paused-all" : level === "buy" && side === "BUY" ? "paused-buy" : null;
    return { mode: state.found ? state.state.mode : "watch", paused };
  }, { readOnly: true });
}

/**
 * 第 11 项权限检查（plan 2.6、1.3）：试单和实盘核对实际发单的交易密钥；watch、shadow 时交易密钥可能还没建，核对只读密钥。
 */
export const permissionsFor = (ctx: JobContext, mode: string) => ctx.adapters.exchange.permissions(mode === "watch" || mode === "shadow" ? "read" : "trade");

/** 时段（第 7 项）：日历取不到就不下单。 */
export function windowBlock(ctx: JobContext): string | null {
  try {
    return inOrderWindow(ctx.now) ? null : "outside-order-window";
  } catch (error) {
    if (!(error instanceof CalendarUnavailableError)) throw error;
    return "calendar-unavailable";
  }
}

export const openOrderBlock = (ctx: JobContext) => ctx.db(async (db) => ((await openIntents(db, ctx.scope)).length > 0 ? "open-order" : null), { readOnly: true });

export type Reference = { ok: true; price: string; capturedAt: string } | { ok: false; reason: string };

/** IEX 参考价：不超过 2 分钟、价差不超过 2%。 */
export async function reference(ctx: JobContext): Promise<Reference> {
  const r = await ctx.adapters.market.readReference(SYMBOL);
  if (!r.ok) return { ok: false, reason: "quote-unavailable" };
  const age = ctx.now.getTime() - new Date(r.value.at).getTime();
  if (age < 0 || age > ctx.rules.preTrade.quoteMaxAgeSeconds * 1000) return { ok: false, reason: "quote-stale" };
  if (new Decimal(r.value.spreadPct).gt(ctx.rules.preTrade.maxSpreadPct)) return { ok: false, reason: "quote-spread" };
  return { ok: true, price: r.value.mid, capturedAt: r.value.at };
}

export type Market = { ok: true; reference: string; balances: Balances; rules: NonNullable<SymbolRules>; step: string } | { ok: false; reason: string };

/** 第 8、9、10、11 项：权限、交易规则、两边报价、账实相符。权限不对另发通知。 */
export async function marketChecks(ctx: JobContext, job: string, side: "BUY" | "SELL"): Promise<Market> {
  const no = (reason: string) => ({ ok: false as const, reason });
  const permissions = await permissionsFor(ctx, (await stateBlock(ctx, side)).mode);
  if (!permissions.ok || !permissions.value.tradeable) {
    const problem = permissions.ok ? permissions.value.problems.join(",") : "unreadable";
    await ctx.db((db) => notify(db, ctx, job, `permissions:${ctx.now.toISOString().slice(0, 10)}`, "generic", { title: "交易密钥权限检查没过", problem }));
    return no("permissions");
  }
  const rules = await ctx.adapters.exchange.rules();
  if (!rules.ok || !rules.value) return no("symbol-rules-unavailable");
  if (side === "BUY" ? !rules.value.canBuy : !rules.value.canSell) return no("symbol-not-tradeable");
  const iex = await reference(ctx);
  if (!iex.ok) return no(iex.reason);
  const quote = await ctx.adapters.exchange.quote();
  if (!quote.ok || !quote.value) return no("exchange-quote-unavailable");
  if (new Decimal(quote.value.spreadPct).gt(ctx.rules.preTrade.maxSpreadPct)) return no("exchange-quote-spread");
  if (new Decimal(quote.value.mid).minus(iex.price).abs().div(iex.price).mul(100).gt(ctx.rules.preTrade.maxMidDeviationPct)) return no("quotes-apart");
  const balances = await ctx.adapters.exchange.balances();
  if (!balances.ok) return no("balance-unreadable");
  const evidence = await readEvidence(ctx, balances.value);
  const { problem } = await ctx.db((db) => checkAccount(db, ctx, balances.value, evidence), { readOnly: true });
  if (problem) return no(problem);
  // 股数默认取整（Q11）：步长取交易规则和默认步长里较大的那个。
  const step = Decimal.max(rules.value.stepSize, ctx.rules.money.defaultShareStep).toFixed();
  return { ok: true, reference: iex.price, balances: balances.value, rules: rules.value, step };
}

/** 股数要合交易规则（第 9 项）：取整到步长，不低于最低数量和最低金额。 */
export function tooSmall(quantity: string, price: string, rules: NonNullable<SymbolRules>): boolean {
  const q = new Decimal(quantity);
  return q.lte(0) || q.lt(rules.minQty) || q.mul(price).lt(rules.minNotional);
}

export const wholeShares = (shares: Decimal.Value, step: string) => floorToStep(shares, step);
