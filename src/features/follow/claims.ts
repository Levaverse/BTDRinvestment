import Decimal from "decimal.js";
import { iso } from "@/lib/contracts/common";
import type { Queryable } from "@/lib/db/types";
import { enqueueAt, FOLLOWER_TEMPLATE } from "@/lib/notify/outbox";
import type { ChainCheck } from "@/lib/policy/receive";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { chainConfig, JOB, key, lockTransfer, notifyOwner, transferRefunded, type Row } from "./store";

// follow.claims（plan 2.9"入金"，CR-003、CR-004、CR-005）：链上认领与"到账超过 24 小时还没转入子账户"的提醒。
// 认领条件：区块时间在认领窗口里、转到发起人收款地址、币种是配置的原生 USDC、金额正好等于登记金额、交易成功、还没被认领；不看转出方。
// 找转账用 W-24 usdcTransfersTo（按区块范围查、逐笔核对回执、标明是否最终确认、窗口是否已结束并全部最终确认）。

export async function readChecks(db: Queryable, scope: string): Promise<ChainCheck[]> {
  const rows = (await db.query<{ chain_id: number; available: boolean }>("select chain_id, available from chain_checks where scope = $1", [scope])).rows;
  return rows.map((r) => ({ chainId: Number(r.chain_id), available: r.available === true }));
}

export type ClaimRef = { id: string; followerId: string; chainId: number; amount: string; fromStatus: string };

/**
 * 认领到一笔转账（自动认领或发起人指定归属）：登记改为"已到账，等发起人转入子账户"，记下交易编号与区块时间；
 * 通知发起人转入子账户，并给跟投人的登录邮箱写"你的跟投款已确认到账"（金额、链、交易编号，不写地址，CR-005）。
 * 只从调用方看到的状态改一次；一笔链上转账只能被认领一次（唯一索引 follow_claims_tx_once）。改成了返回 true。
 */
export async function confirmClaim(db: Queryable, ctx: JobContext, producedBy: string, claim: ClaimRef, tx: { txHash: string; blockTime: string }): Promise<boolean> {
  // 审查 F8：与"指定不了归属"的原路退款互斥——同一把转账咨询锁下核对，已生成退款单的转账不能再被认领。
  await lockTransfer(db, ctx.scope, claim.chainId, tx.txHash);
  if (await transferTaken(db, ctx.scope, claim.chainId, tx.txHash, claim.id)) return false;
  const updated = await db.query(
    "update follow_claims set status = 'confirmed', tx_hash = $3, block_time = $4, reason = null where scope = $1 and id = $2 and status = $5",
    [ctx.scope, claim.id, tx.txHash, tx.blockTime, claim.fromStatus],
  );
  if ((updated.rowCount ?? 0) !== 1) return false;
  const chain = chainConfig(ctx.scope, claim.chainId);
  const amount = new Decimal(claim.amount).toFixed(2);
  await notifyOwner(db, ctx, producedBy, key("claim-confirmed", claim.id), "deposit-move-in", { claimId: claim.id, amount, chain: chain?.name ?? String(claim.chainId), txHash: tx.txHash });
  const follower = (await db.query<{ email: string }>("select email from followers where scope = $1 and id = $2", [ctx.scope, claim.followerId])).rows[0];
  if (follower?.email) {
    await enqueueAt(db, {
      scope: ctx.scope, producedBy, eventKey: key("deposit-confirmed", claim.id), level: "immediate", template: FOLLOWER_TEMPLATE,
      params: { amount, chain: chain?.name ?? String(claim.chainId), txHash: tx.txHash }, recipient: follower.email,
    }, ctx.now);
  }
  return true;
}

/** 这笔转账已被别的登记认领，或已作为指定不了归属的款生成了原路退款单。 */
export async function transferTaken(db: Queryable, scope: string, chainId: number, txHash: string, exceptClaimId: string): Promise<boolean> {
  const claimed = (await db.query("select 1 from follow_claims where scope = $1 and chain_id = $2 and lower(tx_hash) = lower($3) and id::text <> $4", [scope, chainId, txHash, exceptClaimId])).rows.length > 0;
  return claimed || (await transferRefunded(db, scope, chainId, txHash)) !== null;
}

type Candidate = { txHash: string; amount: string; blockTime: string };

export async function runClaims(ctx: JobContext): Promise<JobResult> {
  const before = ctx.rules.follow.claimWindowBeforeMinutes;
  const after = ctx.rules.follow.claimWindowAfterMinutes;
  const claims = await ctx.db(
    async (db) => (await db.query<Row>("select * from follow_claims where scope = $1 and status in ('searching', 'seen') order by registered_at, id", [ctx.scope])).rows,
    { readOnly: true },
  );
  const out: Record<string, string> = {};
  for (const c of claims) {
    const id = String(c.id);
    const chainId = Number(c.chain_id);
    const conf = chainConfig(ctx.scope, chainId);
    if (!conf) {
      out[id] = "chain-not-configured";
      continue;
    }
    const registered = new Date(String(c.registered_at)).getTime();
    const windowStart = iso(c.window_start) ?? new Date(registered - before * 60_000).toISOString();
    const windowEnd = iso(c.window_end) ?? new Date(registered + after * 60_000).toISOString();
    const amount = new Decimal(String(c.amount)).toFixed(6);
    const found = await ctx.adapters.chain.usdcTransfersTo({ chainId, to: conf.receiveAddress, usdc: conf.usdc, windowStart, windowEnd, amount });
    if (!found.ok) {
      out[id] = `chain-${found.reason}`;
      continue;
    }
    const matches = found.value.transfers.filter((t) => new Decimal(t.value).eq(amount));
    out[id] = await ctx.db(async (db) => {
      // 已被别的登记认领、或已原路退回的转账不算这条的（按"链编号 + 交易编号"唯一）。
      const free: typeof matches = [];
      for (const t of matches) {
        if (!(await transferTaken(db, ctx.scope, chainId, t.txHash, id))) free.push(t);
      }
      const ref: ClaimRef = { id, followerId: String(c.follower_id), chainId, amount, fromStatus: String(c.status) };
      const candidates: Candidate[] = free.map((t) => ({ txHash: t.txHash, amount: t.value, blockTime: t.blockTime }));
      if (free.length === 1 && free[0]?.finalized) {
        const ok = await confirmClaim(db, ctx, JOB.claims, ref, { txHash: free[0].txHash, blockTime: free[0].blockTime });
        return ok ? "confirmed" : "unchanged";
      }
      // 符合条件的只有别的登记已经认领的那一笔（都已最终确认）：这条记"待核实"，交给发起人指定（follow:claim-once）。
      if (free.length === 0 && matches.length > 0 && matches.every((t) => t.finalized)) return review(db, ctx, ref, [], "tx-claimed-by-other");
      if (found.value.windowFinalized && free.length !== 1) return review(db, ctx, ref, candidates, free.length === 0 ? "no-transfer" : "several-transfers");
      if (free.length > 0 && String(c.status) === "searching") {
        // 看到了、区块还没最终确认：只改状态，不发邮件，不往下走（CR-005）。
        await db.query("update follow_claims set status = 'seen', candidates = $3::jsonb where scope = $1 and id = $2 and status = 'searching'", [ctx.scope, id, JSON.stringify(candidates)]);
        return "seen";
      }
      return String(c.status);
    });
  }
  const reminders = await ctx.db((db) => remindMoveIn(db, ctx));
  return { status: "ok", details: { claims: out, reminders } };
}

/** 窗口固定，再查也不会多出转账：记"待核实"，只通知发起人一次（事件键按登记）。 */
async function review(db: Queryable, ctx: JobContext, claim: ClaimRef, candidates: Candidate[], reason: string): Promise<string> {
  const updated = await db.query(
    "update follow_claims set status = 'pending_review', candidates = $3::jsonb, reason = $4 where scope = $1 and id = $2 and status = $5",
    [ctx.scope, claim.id, JSON.stringify(candidates), reason, claim.fromStatus],
  );
  if ((updated.rowCount ?? 0) === 1) await notifyOwner(db, ctx, JOB.claims, key("claim-review", claim.id), "deposit-pending-review", { claimId: claim.id, reason, candidates: candidates.length });
  return "pending_review";
}

/**
 * 登记到账超过 24 小时还没转入子账户，提醒发起人一次（plan 2.9"入金"最后一条）。到账时刻按认领到的转账的区块时间（没有时按登记时间），
 * 提醒过的记 reminded_at，之后不再提醒。
 */
async function remindMoveIn(db: Queryable, ctx: JobContext): Promise<number> {
  const hours = ctx.rules.follow.moveInReminderHours;
  const due = (await db.query<{ id: string; amount: string }>(
    `select id, amount::text as amount from follow_claims
      where scope = $1 and status = 'confirmed' and reminded_at is null and coalesce(block_time, registered_at) <= $2::timestamptz - make_interval(hours => $3)`,
    [ctx.scope, ctx.now.toISOString(), hours],
  )).rows;
  for (const r of due) {
    await notifyOwner(db, ctx, JOB.claims, key("move-in-reminder", r.id), "deposit-move-in", { claimId: r.id, amount: new Decimal(r.amount).toFixed(2), reminder: true });
    await db.query("update follow_claims set reminded_at = $3 where scope = $1 and id = $2", [ctx.scope, r.id, ctx.now.toISOString()]);
  }
  return due.length;
}
