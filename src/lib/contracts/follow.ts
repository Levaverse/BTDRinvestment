import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { plain } from "@/lib/money";
import { followOpenTo, readFollowSwitch } from "@/lib/state/system-state";
import { FollowGateClosed, lockFollowGate, lockFollowGateShared, requireReadCommitted } from "./follow-gate";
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
  constructor(readonly code: "decision-not-found" | "not-first-scout-buy" | "cutoff-not-held") {
    super(`不能按这条决策截止跟投：${code}`);
    this.name = "LockCloseRejected";
  }
}

// 地基修订 8 返修（PR #92 r1 F5）：截止时间要在跟投门禁的排他锁之内定。
// 原来 rules 先按任务时钟写决策、closeLockOnFirstMet 才取锁：等锁的时候提交的跟投登记，登记时间晚于记下的截止时间，却照样收下了。
// 现在分两步，都在 rules.decide 写决策的同一个事务里：
//   1. beginFollowCutoff(tx, scope, now)：先取门禁排他锁（src/lib/contracts/follow-gate.ts，要 read committed），拿到锁之后才调 now() 取截止时间，
//      并在事务本地设置 app.follow_cutoff 记下"这个范围、这一刻"。rules 用返回的 at 作为这条决策的 created_at。
//      拿到锁时，先前持有共享锁的登记都已提交（登记时间都早于 at）；之后的登记要等这个事务结束，读到已截止，被拒。
//   2. 写决策，再调 closeLockOnFirstMet(tx, scope, 决策编号, producedBy)。
const CUTOFF_SETTING = "app.follow_cutoff";
export type FollowCutoff = { readonly scope: string; readonly at: Date };

/** 数据库此刻（clock_timestamp()，不是事务开始时间），向上取到毫秒：只会比真实时刻晚不到 1 毫秒，不会早。 */
async function databaseCutoffClock(tx: Queryable): Promise<Date> {
  const r = (await tx.query<{ at: string }>(
    `select to_char((case when t = date_trunc('milliseconds', t) then t else date_trunc('milliseconds', t) + interval '1 millisecond' end) at time zone 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
       from (select clock_timestamp() as t) s`,
  )).rows[0];
  if (!r) throw new Error("读不到数据库时间");
  return new Date(r.at);
}

/**
 * 截止第 1 步：先取门禁排他锁，再取时钟（拿到锁之后才取）。返回的 at 就是决策的写入时间，也就是截止时间。
 * 地基修订 8 返修第 2 轮 F6：截止时间和登记时间（claimRegisteredAt）用同一个时钟来源——
 *   - claimRegisteredAt 返回 null 时（live，或 e2e- 范围还没跑过场景），登记时间是数据库 now()，截止也取数据库时间：
 *     拿到锁之后的 clock_timestamp()，向上取到毫秒（决策的 created_at 要和这个 Date 逐毫秒相等）。不调传入的 now（任务进程时钟可能和数据库有偏差）。
 *     先收下的登记都已在锁之前提交，登记时间（它的事务开始时刻）早于提交、早于这一刻，所以 registered_at < closed_at 不受进程时钟偏差影响。
 *   - 运行记了场景时钟时（e2e- 范围），登记时间取场景时钟，截止也取传入的任务时钟（场景里的假时钟），照旧调 now()。
 */
export async function beginFollowCutoff(tx: Queryable, scope: string, now: () => Date): Promise<FollowCutoff> {
  await lockFollowGate(tx, scope);
  await requireReadCommitted(tx);
  const scenario = await claimRegisteredAt(tx, scope);
  const at = scenario !== null ? now() : await databaseCutoffClock(tx);
  if (Number.isNaN(at.getTime())) throw new Error("截止时间不是合法时刻");
  await tx.query("select set_config($1, $2, true)", [CUTOFF_SETTING, `${scope}|${at.toISOString()}`]);
  return Object.freeze({ scope, at });
}

/**
 * 截止跟投（plan 2.9 第 2 项）：先锋仓第一笔的条件第一次全部满足的决策写入时，由 `rules.decide` 在写这条决策的同一个事务里调用（`tx` 就是那个事务）。
 * 截止时间取这条决策行自己的 `created_at`（"截止时间就是这条决策的写入时间"），不由调用方传。
 * 真要从开放改为已截止时，这个事务必须先调过 beginFollowCutoff（同一范围），且决策的 created_at 正好是它给的时刻：截止时间是在锁内定的；
 * 否则抛 `LockCloseRejected("cutoff-not-held")`，什么都不改，调用方事务随之回滚（地基修订 8 返修 F5）。
 * 只改当前那一行（`is_current`）：开放 → 已截止，记下 `decision_id`，不写新版本（版本号只给本金快照用，2.9"有人赎回后写新版本"）。
 * 已经按同一条决策截止过：照样返回已截止（可以重跑，不要求再取一次截止时间）；已截止、已冻结、已结束或没有当前行：不动，返回原因。
 * 决策不在这个范围、或不是"先锋仓第一笔、结论买入"：抛 `LockCloseRejected`，什么都不改，调用方的事务随之回滚。
 */
export async function closeLockOnFirstMet(tx: Queryable, scope: string, decisionId: string, producedBy: string): Promise<LockCloseResult> {
  // 门禁锁最先取（同一事务里已由 beginFollowCutoff 取过时可重入），再读决策、锁 follow_locks 行。
  await lockFollowGate(tx, scope);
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
  const held = (await tx.query<{ v: string | null }>("select current_setting($1, true) as v", [CUTOFF_SETTING])).rows[0]?.v ?? "";
  const sep = held.lastIndexOf("|");
  const heldAt = sep > 0 ? new Date(held.slice(sep + 1)).getTime() : Number.NaN;
  if (sep <= 0 || held.slice(0, sep) !== scope || Number.isNaN(heldAt) || heldAt !== new Date(iso(d.created_at) as string).getTime()) {
    throw new LockCloseRejected("cutoff-not-held");
  }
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
  const rows = (await db.query<{ id: string; signer_address: string; credited: string; registered: boolean; deposited: boolean }>(
    `select f.id, f.signer_address,
            coalesce((select sum(d.credited_amount) from follow_deposits d where d.scope = f.scope and d.follower_id = f.id and d.status = 'credited'), 0)::text as credited,
            exists (select 1 from follow_claims c where c.scope = f.scope and c.follower_id = f.id) as registered,
            exists (select 1 from follow_deposits d where d.scope = f.scope and d.follower_id = f.id) as deposited
       from followers f where f.scope = $1 and f.status = 'approved' order by f.approved_at, f.id`,
    [scope],
  )).rows;
  // E1b 第二轮返修（l1）：G2-g3-04。revocable 改为和 revocationCheck 同一口径（W-36 契约补充早已写明"有过登记或已计入本金"都不能撤销）：
  // 原来只看登记，迁移又不保证每条充值都挂着现存的登记，"有本金、没登记"的人会被判成可撤销。返回形状不变。
  return rows.map((r) => ({
    followerId: r.id, signerAddress: r.signer_address, creditedPrincipal: plain(new Decimal(r.credited)), everRegistered: r.registered === true,
    revocable: revocationBasis({ registered: r.registered === true, credited: r.credited, deposited: r.deposited === true }).length === 0,
  }));
}

// ── E1b 第二轮返修（l1）：G2-g3-04 ──
// W-31 补充：撤销批准的判定（plan 2.9"还没登记跟投的人，发起人可以撤销批准"；W-36 撤销被拒 409 follower-has-claims）。
// 三种依据任一成立都不能撤销，basis 逐项列出：claims（有过任何一条 follow_claims，不论状态）、principal（follow_deposits 里 credited 的合计大于 0）、
// deposits（有充值记录，不论状态——迁移不保证 follow_deposits.claim_id 指向现存登记，有钱进出过的人一律不撤）。
// reason 对外只有一个：follower-has-claims（W-36 的 409 原因不变）；不在批准名单（没有这个人或已撤销）为 not-approved。
// console 的 POST /api/commands 在写指令前、follow.commands 在执行撤销的同一个事务里各判一次；follow.commands 传 forUpdate: true，
// 先锁住这位跟投人的 followers 行再判，判完在同一事务里改为 revoked。
export type RevocationBasis = "claims" | "principal" | "deposits";
export type RevocationCheck =
  | { revocable: true; followerId: string }
  | { revocable: false; followerId: string; reason: "follower-has-claims"; basis: RevocationBasis[] }
  | { revocable: false; followerId: string; reason: "not-approved"; basis: [] };

function revocationBasis(x: { registered: boolean; credited: string; deposited: boolean }): RevocationBasis[] {
  const out: RevocationBasis[] = [];
  if (x.registered) out.push("claims");
  if (new Decimal(x.credited).gt(0)) out.push("principal");
  if (x.deposited) out.push("deposits");
  return out;
}

export async function revocationCheck(db: Queryable, scope: string, followerId: string, opts: { forUpdate?: boolean } = {}): Promise<RevocationCheck> {
  // 地基修订 8（F12）：执行撤销（forUpdate）时先取跟投门禁的排他锁，再锁 followers 行、判断有没有登记：
  // 正在写的登记提交之前这里等着，之后用新快照读得到那条登记，判为不能撤销；撤销提交之前新的登记等着，之后读到已撤销，被拒。
  if (opts.forUpdate) {
    await lockFollowGate(db, scope);
    await requireReadCommitted(db);
  }
  const f = (await db.query<{ id: string }>(
    `select id from followers where scope = $1 and id::text = $2 and status = 'approved'${opts.forUpdate ? " for update" : ""}`,
    [scope, followerId],
  )).rows[0];
  if (!f) return { revocable: false, followerId, reason: "not-approved", basis: [] };
  const r = (await db.query<{ credited: string; registered: boolean; deposited: boolean }>(
    `select coalesce((select sum(d.credited_amount) from follow_deposits d where d.scope = $1 and d.follower_id::text = $2 and d.status = 'credited'), 0)::text as credited,
            exists (select 1 from follow_claims c where c.scope = $1 and c.follower_id::text = $2) as registered,
            exists (select 1 from follow_deposits d where d.scope = $1 and d.follower_id::text = $2) as deposited`,
    [scope, followerId],
  )).rows[0];
  const basis = revocationBasis({ registered: r?.registered === true, credited: r?.credited ?? "0", deposited: r?.deposited === true });
  return basis.length === 0 ? { revocable: true, followerId } : { revocable: false, followerId, reason: "follower-has-claims", basis };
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

// ── E1b 第二轮返修（l1）：G2-g2-01（发起人照推荐答复：保留候选限制，候选为空时按交易编号指定，执行前逐项核对链上证据）──
// W-31 补充：人工指定归属（follow:claim 的 none#assigned、console:assign-transfer）。
// assignmentPath：提交（console 的 POST /api/commands，kind assign-transfer）和执行（follow.commands）都先用它定走哪条路：
//   - 这条待核实登记有候选（窗口里不止一笔）：所选交易编号必须是候选之一（原 W-31 契约不变），否则 not-a-candidate；
//   - 候选为空（窗口里一笔都没有）：允许按交易编号指定（by-hash），交易编号要是 0x + 64 位十六进制；
//   - 登记读不到、不是待核实、候选读不出：claim-unavailable，原因照 claimCandidates。
// 两条路都要经发起人动态码核验（W-36、W-10），执行时都要用 judgeAssignedTransfer 按 W-24 transferByHash 的结果逐项核对，不看认领窗口：
//   这条链开放（W-25 enabledChainsFor，null 为 chain-not-open）；这条链上查得到（found = false 为 not-found，别的链上查得到时调用方可记 wrong-chain）；
//   链编号等于登记的链（wrong-chain）；交易成功（tx-failed）；已最终确认（not-finalized，retryable：还没最终确认，指令留到下一轮再执行，不判失败）；
//   恰好一条日志满足"合约是配置的原生 USDC、收款方是发起人收款地址、金额（6 位小数）等于登记金额"（没有：按最接近的一项记 wrong-token、wrong-address、
//   amount-mismatch 或 no-transfer；不止一条：ambiguous）；这笔交易没被同范围同链的别的登记认领过（already-claimed，transferClaimedBy 查）。
// 通过才把登记改为 confirmed 并发"你的跟投款已确认到账"（同一事件键，重跑不重复）；不通过记 exec_status = failed、reason 写上面的原因（retryable 的除外）。
export type AssignmentPath =
  | { path: "candidate" }
  | { path: "by-hash" }
  | { path: "rejected"; reason: "not-a-candidate" | "bad-tx-hash" | "claim-unavailable"; detail?: string };

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

export function assignmentPath(found: Awaited<ReturnType<typeof claimCandidates>>, txHash: string): AssignmentPath {
  if (!("candidates" in found)) return { path: "rejected", reason: "claim-unavailable", detail: found.reason };
  if (typeof txHash !== "string" || !TX_HASH.test(txHash)) return { path: "rejected", reason: "bad-tx-hash" };
  if (found.candidates.length === 0) return { path: "by-hash" };
  return isCandidate(found, txHash) ? { path: "candidate" } : { path: "rejected", reason: "not-a-candidate" };
}

/** W-24 transferByHash 的结果（结构同 src/lib/adapters/chain#TxLookup；这里只列判定要用的字段）。 */
export type AssignedTxLookup =
  | { found: false; chainId: number; txHash: string }
  | { found: true; chainId: number; txHash: string; blockTime: string; finalized: boolean; success: boolean; transfers: Array<{ logIndex: number; contract: string; to: string; isUsdc: boolean; value: string | null }> };

export type AssignedTransferVerdict =
  | { ok: true; txHash: string; chainId: number; amount: string; blockTime: string; logIndex: number }
  | { ok: false; reason: "chain-not-open" | "not-found" | "wrong-chain" | "tx-failed" | "wrong-token" | "wrong-address" | "amount-mismatch" | "no-transfer" | "ambiguous" | "already-claimed"; retryable: false }
  | { ok: false; reason: "not-finalized"; retryable: true };

export function judgeAssignedTransfer(input: {
  claim: { chainId: number; amount: string };
  lookup: AssignedTxLookup;
  chain: { chainId: number; usdc: string; receiveAddress: string } | null;
  claimedBy: string | null;
}): AssignedTransferVerdict {
  const no = (reason: Exclude<AssignedTransferVerdict, { ok: true } | { retryable: true }>["reason"]) => ({ ok: false as const, reason, retryable: false as const });
  const { claim, lookup, chain } = input;
  if (!chain || chain.chainId !== claim.chainId) return no("chain-not-open");
  if (!lookup.found) return no("not-found");
  if (lookup.chainId !== claim.chainId) return no("wrong-chain");
  if (!lookup.success) return no("tx-failed");
  if (!lookup.finalized) return { ok: false, reason: "not-finalized", retryable: true };
  const usdc = chain.usdc.toLowerCase();
  const to = chain.receiveAddress.toLowerCase();
  let want: Decimal;
  try {
    want = new Decimal(claim.amount);
  } catch {
    return no("amount-mismatch");
  }
  const isOurUsdc = (t: { contract: string; isUsdc: boolean }) => t.isUsdc && t.contract.toLowerCase() === usdc;
  const matches = lookup.transfers.filter((t) => isOurUsdc(t) && t.to.toLowerCase() === to && t.value !== null && new Decimal(t.value).eq(want));
  if (matches.length > 1) return no("ambiguous");
  if (matches.length === 0) {
    if (lookup.transfers.some((t) => isOurUsdc(t) && t.to.toLowerCase() === to)) return no("amount-mismatch");
    if (lookup.transfers.some((t) => t.to.toLowerCase() === to)) return no("wrong-token");
    if (lookup.transfers.some((t) => isOurUsdc(t))) return no("wrong-address");
    return no("no-transfer");
  }
  if (input.claimedBy !== null) return no("already-claimed");
  const m = matches[0]!;
  return { ok: true, txHash: lookup.txHash, chainId: lookup.chainId, amount: want.toFixed(6), blockTime: new Date(lookup.blockTime).toISOString(), logIndex: m.logIndex };
}

/** 同范围、同链上已经认领了这笔交易的另一条登记（交易编号大小写不敏感）；没有为 null。follow_claims_tx_once 唯一索引是最后一道防线。 */
export async function transferClaimedBy(db: Queryable, scope: string, chainId: number, txHash: string, exceptClaimId: string): Promise<string | null> {
  const r = (await db.query<{ id: string }>(
    "select id::text as id from follow_claims where scope = $1 and chain_id = $2 and lower(tx_hash) = lower($3) and id::text <> $4 order by registered_at, id limit 1",
    [scope, chainId, txHash, exceptClaimId],
  )).rows[0];
  return r?.id ?? null;
}

// ---- E1b 第二轮收尾：E1c follow 参考实现发现的缺口（docs/contract-gaps.md G-e1c-08、G-e1c-09；W-28 补充） ----
// order_intents、follow_allocations 由 trading 写（W-28 的提供者），follow 不直接读这两张表，经下面两个只读出口。

export type RedemptionSellState = {
  redemptionId: string;
  /** none：这条赎回还没有卖单；open：有卖单没到终态（含 unknown，查不清不算结束）；done：有卖单且都到了终态。 */
  status: "none" | "open" | "done";
  intents: number;
  open: number;
  /** 这条赎回所有卖单的成交股数合计（成交数量为正），没有成交为 "0"。 */
  filledShares: string;
};

/**
 * 某条赎回的卖单是否都已结束（G-e1c-08；消费者 follow.redemptions：卖完才把卖出所得转为应付）。
 * 只看 purpose = 'redeem-sell'、redemption_id 等于这条赎回的意向；终态同 holderAllocation（filled、partial_canceled、canceled、rejected、expired）。
 */
export async function redemptionSellState(db: Queryable, scope: string, redemptionId: string): Promise<RedemptionSellState> {
  const r = (await db.query<{ intents: string; open: string; filled: string | null }>(
    `select count(*)::text as intents,
            count(*) filter (where not (o.status = any($3::text[])))::text as open,
            (select coalesce(sum(f.quantity), 0)::text from fills f
               where f.scope = $1 and f.order_intent_id in (select id from order_intents where scope = $1 and purpose = 'redeem-sell' and redemption_id = $2)) as filled
       from order_intents o where o.scope = $1 and o.purpose = 'redeem-sell' and o.redemption_id = $2`,
    [scope, redemptionId, TERMINAL],
  )).rows[0];
  const intents = Number(r?.intents ?? 0);
  const open = Number(r?.open ?? 0);
  return { redemptionId, status: intents === 0 ? "none" : open > 0 ? "open" : "done", intents, open, filledShares: new Decimal(r?.filled ?? "0").toFixed() };
}

/**
 * 某位持有人锁定后是否分到过买入的股数（G-e1c-09；消费者 follow.redemptions 判被动赎回的"已清仓"：名下为 0 且锁定后买过）。
 * 分摊只在冻结快照之后、按快照写（W-28），所以"有一条股数为正的分摊"就是"锁定后买过"；给了 lockVersion 只看这一版及以后的。
 */
export async function holderBoughtAfterLock(db: Queryable, scope: string, holder: string, lockVersion?: number): Promise<boolean> {
  const r = await db.query(
    "select 1 from follow_allocations where scope = $1 and holder = $2 and shares > 0 and ($3::integer is null or lock_version >= $3::integer) limit 1",
    [scope, holder, lockVersion ?? null],
  );
  return r.rows.length > 0;
}

// ── 地基修订 8（follow 审查 r1 F12）：W-35 登记的门禁判断 ──
// 在调用方的网页事务里（要绑定 system 身份：follow_locks 对跟投人不可见）先取跟投门禁的共享锁，再判断：
//   这位跟投人仍是 approved（revoked 或没有 → not-approved）；跟投开关对他开放（followOpenTo：on，或 test 且是测试账号，否则 follow-switch-off）；
//   当前锁定存在且为 open（没有当前锁定 → lock-missing，follow 审查 F3"登记要求已有开放锁"；closed、frozen、ended → lock-<状态>）。
// 任一不满足抛 FollowGateClosed(reason)，调用方事务随之回滚。通过时只返回开关、锁定版本和测试账号标记，不返回快照里的本金和份额。
// 网页只经 src/lib/auth/session.ts#withFollowClaimGate 调用（它在判断之后把身份改绑为会话的跟投人，再执行写登记的回调）。
export type FollowGatePass = { followSwitch: "on" | "test"; lockVersion: number; testAccount: boolean };

export async function checkFollowGateTx(db: Queryable, scope: string, followerId: string): Promise<FollowGatePass> {
  await lockFollowGateShared(db, scope);
  const f = (await db.query<{ status: string; test_account: boolean }>("select status, test_account from followers where scope = $1 and id::text = $2", [scope, followerId])).rows[0];
  if (!f || f.status !== "approved") throw new FollowGateClosed("not-approved");
  const { followSwitch } = await readFollowSwitch(db, scope);
  if (followSwitch === "off" || !followOpenTo(followSwitch, { testAccount: f.test_account === true })) throw new FollowGateClosed("follow-switch-off");
  const lock = (await db.query<{ state: string; version: number }>("select state, version from follow_locks where scope = $1 and is_current", [scope])).rows[0];
  if (!lock) throw new FollowGateClosed("lock-missing");
  if (lock.state !== "open") throw new FollowGateClosed(lock.state === "closed" ? "lock-closed" : lock.state === "frozen" ? "lock-frozen" : "lock-ended");
  return { followSwitch, lockVersion: Number(lock.version), testAccount: f.test_account === true };
}
