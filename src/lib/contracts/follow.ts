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

/** e2e_runs.refs 里记场景时钟的键（src/lib/debug/run.ts 每次跑场景时写）。 */
export const SCENARIO_CLOCK_REF = "~clock";

/**
 * 跟投登记的登记时间（W-01 一带，发起人 2026-12-29 定，报告第 6 条）：`live` 返回 null，由数据库 `now()` 写
 * （live 的写入策略要求 `registered_at = now()`）；`e2e-` 范围取这次运行最近一次场景的时钟（`e2e_runs.refs` 的 "~clock"），
 * 这样"常规时段登记"之类的结果不取决于 CI 什么时候跑；运行没登记或没跑过场景也返回 null。
 * follow 的登记接口写 `registered_at = coalesce($n::timestamptz, now())`，页面上的预计时间也按同一个时刻算。
 */
export async function claimRegisteredAt(db: Queryable, scope: string): Promise<string | null> {
  if (!scope.startsWith("e2e-")) return null;
  const r = await db.query<{ clock: string | null }>("select refs ->> $2 as clock from e2e_runs where scope = $1", [scope, SCENARIO_CLOCK_REF]);
  const clock = r.rows[0]?.clock ?? null;
  if (clock === null) return null;
  const at = new Date(clock);
  if (Number.isNaN(at.getTime())) throw new Error("场景时钟读不出");
  return at.toISOString();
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

export type LockCloseResult =
  | { closed: true; closedAt: string; decisionId: string }
  | { closed: false; reason: "already-closed" | "not-open" | "no-current-lock" };
export class LockCloseRejected extends Error {
  constructor(readonly code: "decision-not-found" | "not-first-scout-buy") {
    super(`不能按这条决策截止跟投：${code}`);
    this.name = "LockCloseRejected";
  }
}

/**
 * 截止跟投（plan 2.9 第 2 项）：先锋仓第一笔的条件第一次全部满足的决策写入时，由 `rules.decide` 在写这条决策的同一个事务里调用（`tx` 就是那个事务）。
 * 截止时间取这条决策行自己的 `created_at`（"截止时间就是这条决策的写入时间"），不由调用方传。
 * 只改当前那一行（`is_current`）：开放 → 已截止，记下 `decision_id`，不写新版本（版本号只给本金快照用，2.9"有人赎回后写新版本"）。
 * 已经按同一条决策截止过：照样返回已截止（可以重跑）；已截止、已冻结、已结束或没有当前行：不动，返回原因。
 * 决策不在这个范围、或不是"先锋仓第一笔、结论买入"：抛 `LockCloseRejected`，什么都不改，调用方的事务随之回滚。
 */
export async function closeLockOnFirstMet(tx: Queryable, scope: string, decisionId: string, producedBy: string): Promise<LockCloseResult> {
  const d = (await tx.query<{ conclusion: string; tier: string | null; tranche: number | null; created_at: Date | string }>(
    "select conclusion, tier, tranche, created_at from decisions where scope = $1 and id = $2",
    [scope, decisionId],
  )).rows[0];
  if (!d) throw new LockCloseRejected("decision-not-found");
  if (d.conclusion !== "buy" || d.tier !== "scout-1" || Number(d.tranche) !== 1) throw new LockCloseRejected("not-first-scout-buy");
  const lock = (await tx.query<{ id: string; state: string; decision_id: string | null; closed_at: Date | string | null }>(
    "select id, state, decision_id, closed_at from follow_locks where scope = $1 and is_current for update",
    [scope],
  )).rows[0];
  if (!lock) return { closed: false, reason: "no-current-lock" };
  if (lock.state === "closed" && lock.decision_id === decisionId) return { closed: true, closedAt: iso(lock.closed_at) as string, decisionId };
  if (lock.state === "closed") return { closed: false, reason: "already-closed" };
  if (lock.state !== "open") return { closed: false, reason: "not-open" };
  const done = (await tx.query<{ closed_at: Date | string }>(
    "update follow_locks set state = 'closed', closed_at = $3, decision_id = $4, produced_by = $5 where scope = $1 and id = $2 and state = 'open' returning closed_at",
    [scope, lock.id, d.created_at, decisionId, producedBy],
  )).rows[0];
  if (!done) return { closed: false, reason: "not-open" };
  return { closed: true, closedAt: iso(done.closed_at) as string, decisionId };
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

// ── E1b 返修（l1）：G-g2-03 ──
// W-23 补充：跟投人会话能看的"锁状态和本人份额"投影（follow:approved-view、follow:switch-off、follow:receive-page、follow:claim）。
// follow_locks 的网页读策略只放行 owner、system（快照里有每个人的本金），跟投人会话直接读不到；这里在调用方绑定的 system 身份下读，
// 只交出长度固定的几项，而且只有这一位跟投人自己的：锁定状态、截止与冻结时间、快照版本；他在当前快照里的本金与份额分子分母
// （没冻结、或快照里没有他为 null）；已计入的本金合计（follow_deposits 里 credited 的，冻结前也看得到）。
// 不返回别的持有人、发起人本金、锁定总本金以外的明细。名下股数与现金照旧由跟投人会话经行级权限读自己的 holder_ledger（不在这里）。
// 网页只经 src/lib/auth/session.ts#readFollowerProjection 调用（它绑定 system、只读）；runner 不需要它。
export const FollowerProjectionSchema = z.object({
  scope: Scope,
  followerId: z.string().uuid(),
  lockState: z.enum(["open", "closed", "frozen", "ended"]).nullable(),
  closedAt: IsoTime.nullable(),
  frozenAt: IsoTime.nullable(),
  lockVersion: z.number().int().nullable(),
  principal: DecimalString.nullable(),
  shareNumerator: DecimalString.nullable(),
  shareDenominator: DecimalString.nullable(),
  creditedPrincipal: DecimalString,
});
export type FollowerProjection = z.infer<typeof FollowerProjectionSchema>;

export async function followerProjectionTx(db: Queryable, scope: string, followerId: string): Promise<FollowerProjection> {
  const lock = (await db.query<Row>("select version, state, closed_at, frozen_at, shares from follow_locks where scope = $1 and is_current", [scope])).rows[0];
  let mine: { principal?: unknown; numerator?: unknown; denominator?: unknown } | undefined;
  if (lock?.state === "frozen" && Array.isArray(lock.shares)) mine = (lock.shares as Array<Record<string, unknown>>).find((x) => x?.holder === followerId);
  const credited = (await db.query<{ total: string | null }>(
    "select coalesce(sum(credited_amount), 0)::text as total from follow_deposits where scope = $1 and follower_id = $2 and status = 'credited'",
    [scope, followerId],
  )).rows[0];
  return FollowerProjectionSchema.parse({
    scope, followerId, lockState: (lock?.state as string | undefined) ?? null, closedAt: iso(lock?.closed_at), frozenAt: iso(lock?.frozen_at),
    lockVersion: lock ? Number(lock.version) : null,
    principal: mine ? dec(mine.principal) : null, shareNumerator: mine ? dec(mine.numerator) : null, shareDenominator: mine ? dec(mine.denominator) : null,
    creditedPrincipal: plain(new Decimal(credited?.total ?? "0")),
  });
}

// ── E1b 返修（l1）：G-g3-04（只做读取导出那一半）──
// W-31 补充（console:follower-approve）：按跟投人读"已计入的本金"和"登记过跟投没有"，页面据此决定有没有"撤销批准"。
// plan 2.9"还没登记跟投的人，发起人可以撤销批准"：只要有过一条跟投登记（不论状态，查找中、待核实、已退回都算），就不能撤销；
// 已计入的本金是 follow_deposits 里 credited 的合计。只返回已批准（status approved）的人；在 owner 身份下读（follow_claims、follow_deposits 的网页读策略）。
export type FollowerFunding = { followerId: string; signerAddress: string; creditedPrincipal: string; everRegistered: boolean; revocable: boolean };

export async function followerFunding(db: Queryable, scope: string): Promise<FollowerFunding[]> {
  const rows = (await db.query<{ id: string; signer_address: string; credited: string; registered: boolean }>(
    `select f.id, f.signer_address,
            coalesce((select sum(d.credited_amount) from follow_deposits d where d.scope = f.scope and d.follower_id = f.id and d.status = 'credited'), 0)::text as credited,
            exists (select 1 from follow_claims c where c.scope = f.scope and c.follower_id = f.id) as registered
       from followers f where f.scope = $1 and f.status = 'approved' order by f.approved_at, f.id`,
    [scope],
  )).rows;
  return rows.map((r) => ({ followerId: r.id, signerAddress: r.signer_address, creditedPrincipal: plain(new Decimal(r.credited)), everRegistered: r.registered === true, revocable: r.registered !== true }));
}

// ── E1b 返修（l1）：G-g3-05 ──
// W-31 补充（console:assign-transfer）：读一条"待核实"跟投登记的候选链上转账（follow_claims.candidates，由 follow.claims 写），供发起人选择。
// openClaims 的返回不带候选；这里另给。每条候选要有交易编号（0x + 64 位十六进制）、金额（正的十进制）、区块时间（完整 ISO 时刻）；
// 任何一条读不出就整条登记的候选不可用（不给半份让人选）。登记不在这个范围、不是 pending_review：返回 unavailable。
// isCandidate 供 console 的提交接口和 follow.commands 核对：所选交易编号必须是这条登记的候选之一（大小写不敏感）。
export const ClaimCandidateSchema = z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/), amount: DecimalString, blockTime: IsoTime });
export type ClaimCandidate = z.infer<typeof ClaimCandidateSchema>;
export type ClaimCandidates = { claimId: string; followerId: string; chainId: number; amount: string; candidates: ClaimCandidate[] };

export async function claimCandidates(db: Queryable, scope: string, claimId: string): Promise<ClaimCandidates | { status: "unavailable"; reason: "no-claim" | "not-pending-review" | "candidates-unreadable" }> {
  const r = (await db.query<Row>("select id, follower_id, chain_id, amount, status, candidates from follow_claims where scope = $1 and id::text = $2", [scope, claimId])).rows[0];
  if (!r) return { status: "unavailable", reason: "no-claim" };
  if (r.status !== "pending_review") return { status: "unavailable", reason: "not-pending-review" };
  const raw = Array.isArray(r.candidates) ? (r.candidates as unknown[]) : null;
  if (raw === null) return { status: "unavailable", reason: "candidates-unreadable" };
  const out: ClaimCandidate[] = [];
  for (const c of raw) {
    const p = ClaimCandidateSchema.safeParse(c);
    if (!p.success || !new Decimal(p.data.amount).gt(0)) return { status: "unavailable", reason: "candidates-unreadable" };
    out.push({ ...p.data, blockTime: new Date(p.data.blockTime).toISOString() });
  }
  out.sort((a, b) => a.blockTime.localeCompare(b.blockTime) || a.txHash.localeCompare(b.txHash));
  return { claimId: String(r.id), followerId: String(r.follower_id), chainId: Number(r.chain_id), amount: dec(r.amount) as string, candidates: out };
}

export function isCandidate(found: Awaited<ReturnType<typeof claimCandidates>>, txHash: string): boolean {
  return "candidates" in found && found.candidates.some((c) => c.txHash.toLowerCase() === txHash.toLowerCase());
}
