import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { Address, dec, DecimalString, iso, IsoTime, PrivyUserId, Scope } from "./common";

// 跟投相关契约（CR-002、CR-003）：函数由地基交付，数据分别由 follow、trading 写。
export const FollowerSchema = z.object({
  scope: Scope,
  id: z.string().uuid(),
  privyUserId: PrivyUserId,
  signerAddress: Address,
  email: z.string().email(),
  approvedAt: IsoTime,
  status: z.enum(["approved", "revoked"]),
  testAccount: z.boolean(),
});
export const FollowClaimSchema = z.object({
  scope: Scope,
  id: z.string().uuid(),
  followerId: z.string().uuid(),
  chainId: z.number().int(),
  amount: DecimalString,
  payoutAddress: z.string(),
  registeredAt: IsoTime,
  windowStart: IsoTime.nullable(),
  windowEnd: IsoTime.nullable(),
  txHash: z.string().nullable(),
  status: z.enum(["searching", "seen", "pending_review", "confirmed", "moved_in", "refunded"]),
  reason: z.string().nullable(),
});
export const FollowDepositSchema = z.object({
  scope: Scope, id: z.string().uuid(), claimId: z.string().uuid(), binanceDepositId: z.string(), creditedAmount: DecimalString.nullable(), creditedAt: IsoTime.nullable(),
  status: z.enum(["credited", "pending_review", "refunded"]), reason: z.string().nullable(),
});
export const LockShare = z.object({ holder: z.string(), principal: DecimalString, numerator: DecimalString, denominator: DecimalString, share: z.string() });
export const FollowLockSchema = z.object({
  scope: Scope, version: z.number().int().min(1), state: z.enum(["open", "closed", "frozen", "ended"]), closedAt: IsoTime.nullable(), frozenAt: IsoTime.nullable(),
  ownerPrincipal: DecimalString.nullable(), totalPrincipal: DecimalString.nullable(), shares: z.array(LockShare),
});
export const FollowAllocationSchema = z.object({ scope: Scope, fillId: z.string(), holder: z.string(), shares: DecimalString, amount: DecimalString, fee: DecimalString, lockVersion: z.number().int() });
export type Follower = z.infer<typeof FollowerSchema>;
export type FollowClaim = z.infer<typeof FollowClaimSchema>;
export type FollowLock = z.infer<typeof FollowLockSchema>;
export type FollowAllocation = z.infer<typeof FollowAllocationSchema>;

type Row = Record<string, unknown>;

export async function approvedFollowers(db: Queryable, scope: string): Promise<Follower[]> {
  const found = await db.query<Row>("select * from followers where scope = $1 and status = 'approved' order by approved_at, id", [scope]);
  return found.rows.map((r) =>
    FollowerSchema.parse({ scope, id: r.id, privyUserId: r.privy_user_id, signerAddress: r.signer_address, email: r.email, approvedAt: iso(r.approved_at), status: r.status, testAccount: r.test_account === true }),
  );
}

const OPEN_CLAIM = ["searching", "seen", "pending_review", "confirmed"];
export async function openClaims(db: Queryable, scope: string): Promise<FollowClaim[]> {
  const found = await db.query<Row>("select * from follow_claims where scope = $1 and status = any($2::text[]) order by registered_at, id", [scope, OPEN_CLAIM]);
  return found.rows.map((r) =>
    FollowClaimSchema.parse({
      scope, id: r.id, followerId: r.follower_id, chainId: Number(r.chain_id), amount: dec(r.amount), payoutAddress: r.payout_address, registeredAt: iso(r.registered_at),
      windowStart: iso(r.window_start), windowEnd: iso(r.window_end), txHash: r.tx_hash ?? null, status: r.status, reason: r.reason ?? null,
    }),
  );
}

export type LockedPrincipal =
  | { kind: "frozen"; lock: FollowLock }
  | { kind: "owner-only"; ownerPrincipal: string }
  | { kind: "not-tradeable"; reason: "lock-closed" | "lock-open-with-followers" | "no-snapshot" | "snapshot-unreadable" };

/**
 * 锁定本金（W-26）：状态为"已冻结"才返回快照；"已截止"或读不到时返回"不可下单"；
 * 只有从来没有批准过跟投人、开关从来没打开过时，返回"只有发起人本金"（1000 − 试单损耗）。
 */
export async function lockedPrincipal(db: Queryable, scope: string, ownerBudget = "1000"): Promise<LockedPrincipal> {
  const lock = (await db.query<Row>("select * from follow_locks where scope = $1 and is_current", [scope])).rows[0];
  if (lock) {
    if (lock.state === "closed") return { kind: "not-tradeable", reason: "lock-closed" };
    if (lock.state === "frozen" || lock.state === "ended") {
      const parsed = FollowLockSchema.safeParse({
        scope, version: Number(lock.version), state: lock.state, closedAt: iso(lock.closed_at), frozenAt: iso(lock.frozen_at),
        ownerPrincipal: dec(lock.owner_principal), totalPrincipal: dec(lock.total_principal), shares: lock.shares ?? [],
      });
      return parsed.success && parsed.data.totalPrincipal ? { kind: "frozen", lock: parsed.data } : { kind: "not-tradeable", reason: "snapshot-unreadable" };
    }
  }
  const everApproved = await db.query("select 1 from followers where scope = $1 limit 1", [scope]);
  const state = (await db.query<{ follow_ever_on: boolean }>("select follow_ever_on from system_state where scope = $1", [scope])).rows[0];
  if (everApproved.rows.length > 0 || state?.follow_ever_on === true) return { kind: "not-tradeable", reason: lock ? "lock-open-with-followers" : "no-snapshot" };
  const trial = (await db.query<{ loss_usdc: string | null }>("select loss_usdc::text as loss_usdc from trial_runs where scope = $1", [scope])).rows[0];
  const loss = trial?.loss_usdc ?? "0";
  return { kind: "owner-only", ownerPrincipal: new Decimal(ownerBudget).minus(loss).toFixed(2) };
}

export class AllocationMismatchError extends Error {}

/** 一笔成交在各持有人之间的分摊（W-28）；股数与手续费的合计和成交对不上时抛错。 */
export async function holderAllocation(db: Queryable, scope: string, fillId: string): Promise<FollowAllocation[]> {
  const rows = (await db.query<Row>("select * from follow_allocations where scope = $1 and fill_id = $2 order by holder", [scope, fillId])).rows;
  const fill = (await db.query<{ quantity: string }>("select quantity::text as quantity from fills where scope = $1 and execution_id = $2", [scope, fillId])).rows[0];
  const out = rows.map((r) => FollowAllocationSchema.parse({ scope, fillId, holder: r.holder, shares: dec(r.shares), amount: dec(r.amount), fee: dec(r.fee), lockVersion: Number(r.lock_version) }));
  if (fill && out.length > 0) {
    const sum = out.reduce((acc, a) => acc.plus(a.shares), new Decimal(0));
    if (!sum.eq(fill.quantity)) throw new AllocationMismatchError(`成交 ${fillId} 的分摊股数合计 ${sum.toFixed()} 不等于成交 ${fill.quantity}`);
  }
  return out;
}
