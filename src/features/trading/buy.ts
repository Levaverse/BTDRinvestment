import Decimal from "decimal.js";
import { easternDate } from "@/lib/calendar";
import { activeDecision, type Decision } from "@/lib/contracts/decision";
import { lockedPrincipal } from "@/lib/contracts/follow";
import { latestScanCovering } from "@/lib/contracts/scan-receipt";
import type { Queryable } from "@/lib/db/types";
import { buyLimitPrice, buyQuantity } from "@/lib/money";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { marketChecks, openOrderBlock, stateBlock, tooSmall, windowBlock } from "./checks";
import { buyReservations, createIntent, submit } from "./orders";
import { allocations, currentLockVersion, fillsOf, intents, JOB, ledgerMap, notify, sentToday } from "./store";

// trading.buy（plan 2.1、2.6、2.7）：按有效的买入决策算金额、做下单前检查、下一张限价单。watch、shadow 只记本来会下的单。

const skipped = (reason: string): JobResult => ({ status: "skipped", reason });

/**
 * 累计买入（成交额 + 手续费，试单也算），以及其中某一档的部分。用了快照的单只算当前快照里这些持有人分到的部分：
 * 有人赎回后，已成交的不动，剩余金额按剩余本金重算（plan 2.9、Q11）。
 */
async function spent(db: Queryable, scope: string, tier: string, holders: Set<string> | null): Promise<{ total: Decimal; tier: Decimal }> {
  const orders = (await intents(db, scope, ["buy", "trial-buy"]));
  const fills = await fillsOf(db, scope);
  const alloc = await allocations(db, scope);
  let total = new Decimal(0);
  let inTier = new Decimal(0);
  for (const o of orders) {
    const mine = fills.filter((f) => f.orderIntentId === o.id);
    const ids = new Set(mine.map((f) => f.executionId));
    const parts = alloc.filter((a) => ids.has(a.fillId));
    const amount = o.lockVersion !== null && holders && parts.length > 0
      ? parts.filter((a) => holders.has(a.holder)).reduce((s, a) => s.plus(a.amount).plus(a.fee), new Decimal(0))
      : mine.reduce((s, f) => s.plus(new Decimal(f.quantity).mul(f.price)), new Decimal(o.fee ?? "0"));
    total = total.plus(amount);
    if (o.purpose === "buy" && o.intentKey === tier) inTier = inTier.plus(amount);
  }
  return { total, tier: inTier };
}

/** 这一笔结束（低于最低数量或最低金额，plan 2.1）：这一轮记为买完，并通知。 */
async function finishRound(db: Queryable, ctx: JobContext, decision: Decision, reason: string) {
  await db.query("update buy_rounds set status = 'filled' where scope = $1 and tier = $2 and status = 'open'", [ctx.scope, decision.tier]);
  await notify(db, ctx, JOB.buy, `round-done:${decision.id}`, "generic", { title: "这一笔买入结束", tier: decision.tier, reason });
}

export async function runBuy(ctx: JobContext): Promise<JobResult> {
  const today = easternDate(ctx.now);
  const gate = await stateBlock(ctx, "BUY");
  const dry = gate.mode === "watch" || gate.mode === "shadow";
  if (!dry && gate.mode !== "live") return skipped(`mode-${gate.mode}`);
  if (gate.paused) return skipped(gate.paused);
  const auth = ctx.rules.authorization;
  if (today > auth.lastBuyDay || ctx.now.getTime() >= new Date(auth.expiresAt).getTime()) return skipped("authorization-expired");

  const local = await ctx.db(async (db) => {
    const trial = (await db.query<{ status: string }>("select status from trial_runs where scope = $1", [ctx.scope])).rows[0];
    if (!dry && trial?.status !== "passed") return { reason: "trial-not-passed" };
    const decision = await activeDecision(db, ctx.scope, today, ctx.rules.revision);
    if (!decision || !decision.tier || !decision.ratio) return { reason: "no-buy-decision" };
    return { decision };
  }, { readOnly: true });
  if (!local.decision) return skipped(local.reason);
  const decision = local.decision;
  const tier = decision.tier!;

  const window = windowBlock(ctx);
  if (window) return skipped(window);
  const blocked = await openOrderBlock(ctx);
  if (blocked) return skipped(blocked);

  const pre = await ctx.db(async (db) => {
    const scan = await latestScanCovering(db, ctx.scope, ctx.now, ctx.rules.preTrade.scanFreshMinutes);
    if ("status" in scan) return { reason: "reason" in scan ? `scan-${scan.reason}` : "scan-unavailable" };
    const today1 = sentToday(await intents(db, ctx.scope, ["buy"]), ctx.now);
    if (today1.length >= ctx.rules.preTrade.maxBuyOrdersPerDay) return { reason: "one-buy-order-per-day" };
    const lock = await lockedPrincipal(db, ctx.scope, auth.ownerBudgetUsdc);
    if (lock.kind === "not-tradeable") return { reason: lock.reason };
    return { lock };
  }, { readOnly: true });
  if (!pre.lock) return skipped(pre.reason);
  const lock = pre.lock;

  const market = await marketChecks(ctx, JOB.buy, "BUY");
  if (!market.ok) return skipped(market.reason);
  if (!decision.chaseCap) return skipped("no-chase-cap");
  const limit = buyLimitPrice(market.reference, decision.chaseCap, ctx.rules.money.buyLimitMultiplier);

  const sized = await ctx.db(async (db) => {
    const frozen = lock.kind === "frozen" ? lock.lock : null;
    const principal = new Decimal(frozen ? frozen.totalPrincipal! : lock.kind === "owner-only" ? lock.ownerPrincipal : "0");
    const ownerPrincipal = new Decimal(frozen ? (frozen.ownerPrincipal ?? frozen.shares.find((s) => s.holder === "owner")!.principal) : principal);
    const cap = new Decimal(auth.ownerBudgetUsdc).plus(frozen ? principal.minus(ownerPrincipal) : 0);
    const used = await spent(db, ctx.scope, tier, frozen ? new Set(frozen.shares.map((s) => s.holder)) : null);
    const remaining = Decimal.min(principal.mul(decision.ratio!).minus(used.tier), cap.minus(used.total));
    const ledger = await ledgerMap(db, ctx.scope);
    const holders = frozen ? frozen.shares.map((s) => s.holder) : ["owner"];
    const bookCash = holders.reduce((s, h) => s.plus(ledger.get(h)?.available ?? "0"), new Decimal(0));
    const cash = Decimal.min(bookCash, market.balances.usdcFree ?? "0");
    const version = frozen ? await currentLockVersion(db, ctx.scope) : null;
    const feeReserve = ctx.rules.money.feeReservePerOrder;
    let quantity = new Decimal(buyQuantity(Decimal.max(Decimal.min(remaining, cash), 0), limit, market.step, feeReserve));
    // 每个人的预留都不能超过他自己的可用：舍入多分到的那一股放不下时整单少一个步长。
    while (quantity.gt(0)) {
      const parts = await buyReservations(db, ctx.scope, limit, quantity.toFixed(), feeReserve, version);
      if (parts.every((p) => new Decimal(p.amount).lte(ledger.get(p.holder)?.available ?? "0"))) break;
      quantity = quantity.minus(market.step);
    }
    // 连授权和这一档剩下的钱都买不了一单，这一笔才算结束；只是现金没到账的，等钱到了再买。
    const done = tooSmall(buyQuantity(Decimal.max(remaining, 0), limit, market.step, feeReserve), limit, market.rules);
    return { quantity: quantity.toFixed(), version, done };
  }, { readOnly: true });

  if (tooSmall(sized.quantity, limit, market.rules)) {
    const reason = sized.done ? "below-minimum-order" : "not-enough-cash";
    if (sized.done && !dry) await ctx.db((db) => finishRound(db, ctx, decision, reason));
    return skipped(reason);
  }
  if (dry) return { status: "ok", reason: `mode-${gate.mode}`, details: { wouldPlace: { side: "BUY", limitPrice: limit, quantity: sized.quantity } } };

  const order = await ctx.db((db) => createIntent(db, ctx, JOB.buy, { key: tier, side: "BUY", purpose: "buy", price: limit, quantity: sized.quantity, decisionId: decision.id, lockVersion: sized.version }));
  const after = await submit(ctx, JOB.buy, order);
  return { status: "ok", details: { order: after.status } };
}
