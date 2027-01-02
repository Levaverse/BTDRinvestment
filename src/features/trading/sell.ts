import Decimal from "decimal.js";
import { addTradingDays, easternDate } from "@/lib/calendar";
import { markCommandExecuted, verifiedCommands } from "@/lib/contracts/command";
import { readPositions } from "@/lib/contracts/position";
import { pendingRedemptions } from "@/lib/contracts/redemption";
import { confirmedProposal, markProposalUsed, proposalByCommand, voidAndReask, voidProposal } from "@/lib/contracts/sell-proposal";
import { redeemSellLimitPrice, sellLimitPrice } from "@/lib/money";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { marketChecks, openOrderBlock, stateBlock, tooSmall, wholeShares, windowBlock } from "./checks";
import { createIntent, submit } from "./orders";
import { allocations, currentLockVersion, intents, JOB, ledgerMap, notify, sentToday } from "./store";

// trading.sell（确认过的卖出，plan 2.5、2.6）与 trading.redeem-sell（赎回卖出，plan 2.9）。没有有效确认或核验过的赎回，任何路径都不卖。

const skipped = (reason: string): JobResult => ({ status: "skipped", reason });

/** 卖出共用的几项：模式、暂停、时段、没有未了结订单。 */
async function sellGate(ctx: JobContext): Promise<string | null> {
  const gate = await stateBlock(ctx, "SELL");
  if (gate.mode !== "live") return `mode-${gate.mode}`;
  return gate.paused ?? windowBlock(ctx) ?? (await openOrderBlock(ctx));
}

/** 持仓里有跟投人的份额时，这张卖单按当前快照版本分摊。 */
const sharedLockVersion = async (ctx: JobContext) =>
  ctx.db(async (db) => {
    const followers = [...(await ledgerMap(db, ctx.scope)).values()].some((h) => h.holder !== "owner" && new Decimal(h.shares).gt(0));
    return followers ? currentLockVersion(db, ctx.scope) : null;
  }, { readOnly: true });

export async function runSell(ctx: JobContext): Promise<JobResult> {
  const commands = await ctx.db((db) => verifiedCommands(db, ctx.scope, ctx.now, ["sell", "manual-sell"]), { readOnly: true });
  if (commands.length === 0) return skipped("no-confirmed-sell");
  const gate = await sellGate(ctx);
  if (gate) return skipped(gate);
  let reason = "no-confirmed-sell";
  for (const command of commands) {
    const skip = async (why: string) => {
      reason = why;
      await ctx.db((db) => markCommandExecuted(db, { scope: ctx.scope, commandId: command.id, status: "skipped", reason: why, at: ctx.now }));
    };
    const proposal = await ctx.db(async (db) => {
      const id = command.kind === "manual-sell"
        ? (await proposalByCommand(db, ctx.scope, command.id))?.id
        : String(command.payload.proposalId ?? command.target ?? "");
      return id ? confirmedProposal(db, ctx.scope, id, ctx.now) : null;
    }, { readOnly: true });
    // 主动卖出的建议还没建出来（console.commands 下一轮建）：指令留着。
    if (!proposal) continue;
    if (proposal.status === "invalid") {
      await skip(`proposal-${proposal.reason}`);
      continue;
    }
    const market = await marketChecks(ctx, JOB.sell, "SELL");
    if (!market.ok) return skipped(market.reason);
    const floorOfConfirmed = new Decimal(proposal.confirmedPrice).mul(ctx.rules.money.sellFloorMultiplier);
    if (new Decimal(market.reference).lt(floorOfConfirmed)) {
      await ctx.db(async (db) => {
        const until = new Date(`${addTradingDays(easternDate(ctx.now), ctx.rules.rounds.validTradingDays)}T23:59:59Z`).toISOString();
        const { reasked } = await voidAndReask(db, { scope: ctx.scope, proposalId: proposal.id, producedBy: JOB.sell, validUntil: until }, ctx.now);
        await markCommandExecuted(db, { scope: ctx.scope, commandId: command.id, status: "skipped", reason: "price-below-floor", at: ctx.now });
        await notify(db, ctx, JOB.sell, `sell-reask:${reasked.id}`, "sell-proposal", { tier: reasked.tier, shares: reasked.shares, reason: "价格跌过确认价的 98%，请重新确认" });
      });
      reason = "price-below-floor";
      continue;
    }
    const held = await ctx.db(async (db) => (await readPositions(db, ctx.scope)).find((p) => p.tier === proposal.tier)?.shares ?? "0", { readOnly: true });
    const quantity = wholeShares(Decimal.min(proposal.shares, held), market.step);
    const limit = sellLimitPrice(market.reference, proposal.priceFloor ?? floorOfConfirmed, ctx.rules.money.sellLimitMultiplier);
    if (new Decimal(quantity).lte(0)) {
      await ctx.db((db) => voidProposal(db, { scope: ctx.scope, proposalId: proposal.id }));
      await skip("no-position");
      continue;
    }
    if (tooSmall(quantity, limit, market.rules)) {
      reason = "below-minimum-order";
      continue;
    }
    const version = await sharedLockVersion(ctx);
    const order = await ctx.db(async (db) => {
      const used = await markProposalUsed(db, { scope: ctx.scope, proposalId: proposal.id, commandId: command.id }, ctx.now);
      if (!used.applied) return used.reason;
      await markCommandExecuted(db, { scope: ctx.scope, commandId: command.id, status: "done", at: ctx.now });
      return createIntent(db, ctx, JOB.sell, { key: `${proposal.tier}-sell`, side: "SELL", purpose: "sell", price: limit, quantity, proposalId: proposal.id, lockVersion: version });
    });
    if (typeof order === "string") {
      reason = order;
      continue;
    }
    const after = await submit(ctx, JOB.sell, order);
    return { status: "ok", details: { order: after.status } };
  }
  return skipped(reason);
}

export async function runRedeemSell(ctx: JobContext): Promise<JobResult> {
  const redemptions = await ctx.db((db) => pendingRedemptions(db, ctx.scope), { readOnly: true });
  if (redemptions.length === 0) return skipped("no-verified-redemption");
  const gate = await sellGate(ctx);
  if (gate) return skipped(gate);
  let reason = "nothing-to-sell";
  for (const r of redemptions) {
    const state = await ctx.db(async (db) => {
      const shares = new Decimal((await ledgerMap(db, ctx.scope)).get(r.followerId)?.shares ?? "0");
      const allocated = (await allocations(db, ctx.scope)).filter((a) => a.holder === r.followerId).reduce((s, a) => s.plus(a.shares), new Decimal(0));
      const orders = (await intents(db, ctx.scope, ["redeem-sell"])).filter((o) => o.redemptionId === r.id);
      return { shares, allocated, orders };
    }, { readOnly: true });
    if (state.shares.lte(0)) continue;
    // 成交分给他的股数和账本里他名下的股数对不上：要卖的超过名下股数，不卖。
    if (state.allocated.gt(state.shares)) {
      reason = "exceeds-holding";
      continue;
    }
    const days = new Set(state.orders.map((o) => easternDate(o.createdAt))).size;
    if (sentToday(state.orders, ctx.now).length > 0) {
      reason = "one-redeem-order-per-day";
      continue;
    }
    // 最多 3 个交易日（开始卖的那天算第 1 天）；没下单的日子（全停、停牌、休市）不算。
    if (days >= ctx.rules.follow.redeemSellMaxDays) {
      await ctx.db((db) => notify(db, ctx, JOB.redeem, `redeem-stopped:${r.id}`, "redemption", { redemptionId: r.id, stopped: "3 个交易日仍没卖完，停下等处理" }));
      reason = "redeem-days-exhausted";
      continue;
    }
    const market = await marketChecks(ctx, JOB.redeem, "SELL");
    if (!market.ok) return skipped(market.reason);
    const quantity = wholeShares(state.shares, market.step);
    const limit = redeemSellLimitPrice(market.reference, ctx.rules.money.sellLimitMultiplier);
    // 取整剩下、低于最小下单量的零头由 follow 折现（plan 2.9）。
    if (tooSmall(quantity, limit, market.rules)) continue;
    const version = await ctx.db((db) => currentLockVersion(db, ctx.scope), { readOnly: true });
    if (version === null) {
      reason = "no-snapshot";
      continue;
    }
    const order = await ctx.db((db) => createIntent(db, ctx, JOB.redeem, { key: "redeem-sell", side: "SELL", purpose: "redeem-sell", price: limit, quantity, redemptionId: r.id, lockVersion: version }));
    const after = await submit(ctx, JOB.redeem, order);
    return { status: "ok", details: { order: after.status } };
  }
  return skipped(reason);
}
