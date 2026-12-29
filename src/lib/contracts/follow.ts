import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { plain } from "@/lib/money";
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
  | { kind: "not-tradeable"; reason: "lock-closed" | "lock-ended" | "lock-open-with-followers" | "no-snapshot" | "snapshot-unreadable" };

/**
 * 快照可读（plan 2.9"锁定与份额"）：有发起人一行；每行本金为正，分子等于本金、分母等于锁定总本金；
 * 本金合计等于锁定总本金；发起人本金一格（写了的话）等于发起人那一行；持有人不重复。任一条不满足就算读不到。
 */
export function snapshotReadable(lock: FollowLock): boolean {
  if (!lock.totalPrincipal || lock.shares.length === 0) return false;
  const total = new Decimal(lock.totalPrincipal);
  if (total.lte(0)) return false;
  const holders = new Set(lock.shares.map((x) => x.holder));
  if (holders.size !== lock.shares.length || !holders.has("owner")) return false;
  let sum = new Decimal(0);
  for (const x of lock.shares) {
    const principal = new Decimal(x.principal);
    if (principal.lte(0) || !principal.eq(x.numerator) || !total.eq(x.denominator)) return false;
    sum = sum.plus(principal);
  }
  if (!sum.eq(total)) return false;
  const owner = lock.shares.find((x) => x.holder === "owner");
  return !lock.ownerPrincipal || (!!owner && new Decimal(owner.principal).eq(lock.ownerPrincipal));
}

/**
 * 锁定本金（W-26）：只有状态为"已冻结"、且快照可读才返回快照；"已截止""已结束"或读不到时返回"不可下单"；
 * 只有从来没有批准过跟投人、开关从来没打开过时，返回"只有发起人本金"（1000 − 试单损耗）。
 */
export async function lockedPrincipal(db: Queryable, scope: string, ownerBudget = "1000"): Promise<LockedPrincipal> {
  const lock = (await db.query<Row>("select * from follow_locks where scope = $1 and is_current", [scope])).rows[0];
  if (lock) {
    if (lock.state === "closed") return { kind: "not-tradeable", reason: "lock-closed" };
    if (lock.state === "ended") return { kind: "not-tradeable", reason: "lock-ended" };
    if (lock.state === "frozen") {
      let parsed: ReturnType<typeof FollowLockSchema.safeParse>;
      try {
        parsed = FollowLockSchema.safeParse({
          scope, version: Number(lock.version), state: lock.state, closedAt: iso(lock.closed_at), frozenAt: iso(lock.frozen_at),
          ownerPrincipal: dec(lock.owner_principal), totalPrincipal: dec(lock.total_principal), shares: lock.shares ?? [],
        });
        if (parsed.success && snapshotReadable(parsed.data)) return { kind: "frozen", lock: parsed.data };
      } catch {
        // 金额不是合法数字（Decimal 抛错）同样算读不到。
      }
      return { kind: "not-tradeable", reason: "snapshot-unreadable" };
    }
  }
  const everApproved = await db.query("select 1 from followers where scope = $1 limit 1", [scope]);
  const state = (await db.query<{ follow_ever_on: boolean }>("select follow_ever_on from system_state where scope = $1", [scope])).rows[0];
  if (everApproved.rows.length > 0 || state?.follow_ever_on === true) return { kind: "not-tradeable", reason: lock ? "lock-open-with-followers" : "no-snapshot" };
  const trial = (await db.query<{ loss_usdc: string | null }>("select loss_usdc::text as loss_usdc from trial_runs where scope = $1", [scope])).rows[0];
  const loss = trial?.loss_usdc ?? "0";
  // 按原值算（plan 2.2、2.9），不提前取到分：损耗 0.000001 时是 999.999999，不是 1000.00（地基返修 a3：F11）。
  return { kind: "owner-only", ownerPrincipal: plain(new Decimal(ownerBudget).minus(loss)) };
}

export class AllocationMismatchError extends Error {}

type FillRow = { quantity: string; price: string; order_intent_id: string; side: string | null; fee: string | null; lock_version: number | null; order_found: boolean; status: string | null };

/** 订单的终态（plan 2.7）：到了终态才记订单级手续费，所有成交都该分摊完。 */
const TERMINAL = ["filled", "partial_canceled", "canceled", "rejected", "expired"];

/**
 * 一笔成交在各持有人之间的分摊（W-28）。和成交、订单对不上时抛错：
 * 成交找不到订单；订单用了快照（lock_version 不为空）却一行分摊都没有；分摊用的快照版本和订单不一样；
 * 股数合计不等于成交（卖出记负数）；任何一位持有人的金额不等于他自己的股数 × 成交价（地基返修 a3：F9，合计对上也不行）；
 * 订单已到终态、记了手续费，却有一笔成交还没分摊（F10）；这张订单所有成交的分摊手续费合计不等于订单手续费。
 * 只有发起人本金的订单（lock_version 为空）不写分摊，返回空数组。
 */
export async function holderAllocation(db: Queryable, scope: string, fillId: string): Promise<FollowAllocation[]> {
  const rows = (await db.query<Row>("select * from follow_allocations where scope = $1 and fill_id = $2 order by holder", [scope, fillId])).rows;
  const fill = (await db.query<FillRow>(
    `select f.quantity::text as quantity, f.price::text as price, f.order_intent_id, o.side, o.fee::text as fee, o.lock_version, o.status, o.id is not null as order_found
       from fills f left join order_intents o on o.id = f.order_intent_id and o.scope = f.scope where f.scope = $1 and f.execution_id = $2`,
    [scope, fillId],
  )).rows[0];
  const out = rows.map((r) => FollowAllocationSchema.parse({ scope, fillId, holder: r.holder, shares: dec(r.shares), amount: dec(r.amount), fee: dec(r.fee), lockVersion: Number(r.lock_version) }));
  if (!fill) {
    if (out.length > 0) throw new AllocationMismatchError(`分摊指向的成交 ${fillId} 不存在`);
    return out;
  }
  if (fill.order_found !== true) throw new AllocationMismatchError(`成交 ${fillId} 找不到对应的订单`);
  if (fill.lock_version === null || fill.lock_version === undefined) {
    if (out.length > 0) throw new AllocationMismatchError(`成交 ${fillId} 的订单没有用快照，却有分摊`);
    return out;
  }
  if (out.length === 0) throw new AllocationMismatchError(`成交 ${fillId} 用了快照版本 ${fill.lock_version}，却没有分摊`);
  if (out.some((a) => a.lockVersion !== Number(fill.lock_version))) throw new AllocationMismatchError(`成交 ${fillId} 的分摊快照版本和订单不一致`);
  const qty = new Decimal(fill.quantity).mul(fill.side === "SELL" ? -1 : 1);
  const sum = out.reduce((acc, a) => acc.plus(a.shares), new Decimal(0));
  if (!sum.eq(qty)) throw new AllocationMismatchError(`成交 ${fillId} 的分摊股数合计 ${sum.toFixed()} 不等于成交 ${qty.toFixed()}`);
  const amount = out.reduce((acc, a) => acc.plus(a.amount), new Decimal(0));
  const wantAmount = new Decimal(fill.quantity).mul(fill.price);
  if (!amount.toDecimalPlaces(6).eq(wantAmount.toDecimalPlaces(6))) throw new AllocationMismatchError(`成交 ${fillId} 的分摊金额合计 ${amount.toFixed(6)} 不等于 ${wantAmount.toFixed(6)}`);
  for (const a of out) {
    const want = new Decimal(a.shares).abs().mul(fill.price).toDecimalPlaces(6);
    if (!new Decimal(a.amount).toDecimalPlaces(6).eq(want)) throw new AllocationMismatchError(`成交 ${fillId} 分给 ${a.holder} 的金额 ${a.amount} 不等于他的股数 × 成交价 ${want.toFixed(6)}`);
  }
  if (fill.fee !== null && fill.fee !== undefined) {
    const siblings = (await db.query<{ execution_id: string; allocated: string | null; n: string }>(
      `select f.execution_id, sum(a.fee)::text as allocated, count(a.id)::text as n
         from fills f left join follow_allocations a on a.scope = f.scope and a.fill_id = f.execution_id
        where f.scope = $1 and f.order_intent_id = $2 group by f.execution_id`,
      [scope, fill.order_intent_id],
    )).rows;
    const missing = siblings.filter((x) => Number(x.n) === 0).map((x) => x.execution_id);
    if (missing.length > 0 && TERMINAL.includes(String(fill.status))) {
      throw new AllocationMismatchError(`订单已到终态并记了手续费，成交 ${missing.join("、")} 却没有分摊`);
    }
    if (missing.length === 0) {
      const fees = siblings.reduce((acc, x) => acc.plus(x.allocated ?? "0"), new Decimal(0));
      if (!fees.eq(fill.fee)) throw new AllocationMismatchError(`订单的分摊手续费合计 ${fees.toFixed(6)} 不等于订单手续费 ${new Decimal(fill.fee).toFixed(6)}`);
    }
  }
  return out;
}
