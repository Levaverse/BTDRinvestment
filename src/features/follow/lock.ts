import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { addTradingDays, easternDate, isTradingDay, ZONE } from "@/lib/calendar";
import { getAddress, isAddress } from "viem";
import { transferClaimedBy } from "@/lib/contracts/follow";
import { lockFollowGate } from "@/lib/contracts/follow-gate";
import type { Queryable } from "@/lib/db/types";
import { LedgerRejected, moveToPayable, openHolder } from "@/lib/ledger/holder-ledger";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { receiveConfigFor, type ChainConfig } from "@/lib/policy/receive";
import { chainConfig, currentLock, ensureOpenLock, JOB, key, lockTransfer, notifyOwner, RetryLater, shareRow, transferRefunded, unattributedRefundKey, type LockRow } from "./store";

// follow.lock（plan 2.9"锁定与份额"第 3 项、"冻结时还没转进子账户的……生成退款付款单"）。
// 截止由 rules.decide 在写决策的同一个事务里经 closeLockOnFirstMet 做（docs/wiring.md"契约补充·跟投截止"），这里只做截止之后的事：
//   1. 已截止：等截止前到达发起人钱包的款转进子账户，最多等 1 个交易日；期满（或截止前到达的款都已有结果）写本金快照，改为已冻结。
//      等待期间重启不要紧：判断只看数据库里的截止时间和登记状态，不记内存里的计时。
//   2. 已冻结之后每轮：截止后才到的、冻结时还没转入的款，各生成一张退款付款单（每条登记一张，按唯一索引不重复）；
//      冻结后仍"待核实"的登记所列的候选转账（指定不了归属的款），经链上复核后原路退回（审查 F8）。
//   0. 范围里还没有任何锁定记录：建首条锁（审查 F3），登记入口要看到它才收登记；已有首个先锋仓买入决策时直接建"已截止"。
// 快照里的本金按原值存：分子 = 本金，分母 = 锁定总本金（shareRow）。发起人本金 = 授权预算 − 试单损耗（Q11，与 W-26 lockedPrincipal 同一口径）。

/** 冻结的期限：截止时刻往后数 1 个交易日的同一美东时刻（截止日不是交易日时，从它之后的第一个交易日起算）。 */
export function freezeDueAt(closedAt: Date): Date {
  const at = DateTime.fromJSDate(closedAt, { zone: ZONE });
  const day = easternDate(closedAt);
  const base = isTradingDay(day) ? day : addTradingDays(day, 1);
  const target = DateTime.fromISO(addTradingDays(base, 1), { zone: ZONE });
  return target.set({ hour: at.hour, minute: at.minute, second: at.second, millisecond: at.millisecond }).toJSDate();
}


// 时刻一律在 SQL 里比（审查 F1 同类）：截止、冻结时刻读自锁定行本身，不经 JavaScript Date 往返（数据库时间有微秒，Date 只到毫秒）。
// "算进快照"：登记已转进子账户、认领到的区块时间早于截止、充值入账不晚于冻结时刻，且这笔款没被冻结前的赎回拨走（reason 以 redeemed: 开头）。
// "已认领到链上转账、还没转进子账户"按认领凭证判断，不只看状态：入账核对没通过的登记改成"待核实"，款仍在发起人钱包里（审查 r2 F3）。
const UNMOVED = `(c.status = 'confirmed' or (c.status = 'pending_review' and c.tx_hash is not null and c.block_time is not null))`;

const COUNTED = `c.status = 'moved_in' and d.id is not null and c.block_time < l.closed_at
  and (d.credited_at is null or d.credited_at <= coalesce(l.frozen_at, $2::timestamptz)) and coalesce(d.reason, '') not like 'redeemed:%'`;

/** 截止前到达、还在等转入（或等认领结果）的登记条数：有这样的就接着等。 */
async function waitingCount(db: Queryable, scope: string, lockId: string): Promise<number> {
  const r = (await db.query<{ n: string }>(
    `select count(*)::text as n from follow_claims c join follow_locks l on l.scope = c.scope and l.id = $2
      where c.scope = $1 and ((${UNMOVED} and c.block_time < l.closed_at) or (c.status in ('searching', 'seen') and c.registered_at < l.closed_at))`,
    [scope, lockId],
  )).rows[0];
  return Number(r?.n ?? 0);
}

async function ownerPrincipal(db: Queryable, ctx: JobContext): Promise<Decimal> {
  // 与 W-26 lockedPrincipal 的"只有发起人"分支同一口径：授权预算 − 试单损耗，按原值，不提前取到分。
  const trial = (await db.query<{ loss_usdc: string | null }>("select loss_usdc::text as loss_usdc from trial_runs where scope = $1", [ctx.scope])).rows[0];
  return new Decimal(ctx.rules.authorization.ownerBudgetUsdc).minus(trial?.loss_usdc ?? "0");
}

/**
 * 建首条锁（审查 r1 F3、r2 F1）。先取门禁排他锁（rules.decide 写首个买入决策前取的是同一把），再看本范围有没有"先锋仓第一笔、结论买入"的决策：
 * 决策早于任何锁定记录时 closeLockOnFirstMet 找不到行（no-current-lock），这里不能再建开放锁，直接建"已截止"，截止时间取最早那条决策的写入时间。
 * 没有锁的期间登记一律拒收（lock-missing），所以中间收不进登记。
 */
async function createFirstLock(db: Queryable, ctx: JobContext): Promise<JobResult> {
  await lockFollowGate(db, ctx.scope);
  const closed = await db.query(
    `insert into follow_locks (scope, produced_by, created_at, version, is_current, state, closed_at, decision_id)
     select $1, $2, $3, 1, true, 'closed', d.created_at, d.id from decisions d
      where d.scope = $1 and d.conclusion = 'buy' and d.tier = 'scout-1' and d.tranche = 1
        and not exists (select 1 from follow_locks where scope = $1)
      order by d.created_at, d.id limit 1
     on conflict do nothing`,
    [ctx.scope, JOB.lock, ctx.now.toISOString()],
  );
  if ((closed.rowCount ?? 0) === 1) return { status: "ok", details: { state: "closed", created: true } };
  const created = await ensureOpenLock(db, ctx.scope, JOB.lock, ctx.now);
  return { status: "ok", details: { state: "open", created } };
}

export async function runLock(ctx: JobContext): Promise<JobResult> {
  const step: JobResult = await ctx.db(async (db) => {
    const lock = await currentLock(db, ctx.scope, true);
    // 审查 F3：正常入口没有人建首条锁定记录，由 runner 幂等建。
    if (!lock) return createFirstLock(db, ctx);
    if (lock.state === "open") return { status: "skipped", reason: "lock-open" };
    if (lock.state === "closed") return freezeIfDue(db, ctx, lock);
    return { status: "ok", details: { state: lock.state } };
  });
  if (step.status !== "ok" || step.details?.created !== undefined) return step;
  const late = await refundLate(ctx);
  const unattributed = await refundUnattributed(ctx);
  const unregistered = await refundUnregistered(ctx);
  return { status: "ok", details: { ...step.details, refunds: late.made, unattributedRefunds: unattributed.made + unregistered.made, ...(Object.keys({ ...late.issues, ...unattributed.issues, ...unregistered.issues }).length ? { issues: { ...late.issues, ...unattributed.issues, ...unregistered.issues } } : {}) } };
}

async function freezeIfDue(db: Queryable, ctx: JobContext, lock: LockRow): Promise<JobResult> {
  if (!lock.closedAt) return { status: "failed", reason: "closed-without-time" };
  const due = freezeDueAt(new Date(lock.closedAt));
  const waiting = await waitingCount(db, ctx.scope, lock.id);
  if (ctx.now.getTime() < due.getTime() && waiting > 0) {
    return { status: "skipped", reason: "waiting-move-in", details: { waiting, dueAt: due.toISOString() } };
  }
  const frozenAt = ctx.now.toISOString();
  const counted = (await db.query<{ follower_id: string; amount: string }>(
    `select d.follower_id::text as follower_id, d.credited_amount::text as amount
       from follow_claims c join follow_locks l on l.scope = c.scope and l.id = $3
       left join follow_deposits d on d.scope = c.scope and d.claim_id = c.id and d.status = 'credited'
      where c.scope = $1 and ${COUNTED}
      order by c.registered_at, c.id`,
    [ctx.scope, frozenAt, lock.id],
  )).rows;
  const perFollower = new Map<string, Decimal>();
  for (const r of counted) perFollower.set(r.follower_id, (perFollower.get(r.follower_id) ?? new Decimal(0)).plus(r.amount));
  const owner = await ownerPrincipal(db, ctx);
  const total = [...perFollower.values()].reduce((s, v) => s.plus(v), owner);
  const shares = [shareRow("owner", owner, total), ...[...perFollower.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([holder, p]) => shareRow(holder, p, total))];
  // 截止与冻结是同一个锁定（plan 2.9 的三个状态），不另起版本：当前行由已截止改为已冻结、写上快照；版本号只在赎回后重算时往上加。
  await db.query(
    `update follow_locks set state = 'frozen', frozen_at = $3, owner_principal = $4, total_principal = $5, shares = $6::jsonb, produced_by = $7
      where scope = $1 and id = $2 and state = 'closed'`,
    [ctx.scope, lock.id, frozenAt, owner.toFixed(6), total.toFixed(6), JSON.stringify(shares), JOB.lock],
  );
  await notifyOwner(db, ctx, JOB.lock, key("lock-frozen", String(lock.version)), "generic", { event: "follow-lock-frozen", holders: shares.length, total: total.toFixed(2) });
  return { status: "ok", details: { frozen: true, version: lock.version, holders: shares.length, total: total.toFixed(6) } };
}

type RefundCandidate = {
  id: string; follower_id: string; chain_id: number; amount: string; payout_address: string; status: string;
  dep_id: string | null; dep_amount: string | null; counted: boolean; redeemed: boolean;
};

/** 不再进任何快照的两种情形：已冻结；冻结前就"结束跟投"（审查 r2 F5）。 */
const SHUT = `state = 'frozen' or (state = 'ended' and is_current)`;

/** 冻结（或结束）之后还留着的登记（已认领未转入、已转入子账户），带"算不算进快照""是不是已被赎回拨走"两个判断（都在 SQL 里比时刻）。 */
async function refundCandidates(db: Queryable, scope: string, claimId: string | null): Promise<RefundCandidate[]> {
  return (await db.query<RefundCandidate>(
    `select c.id::text as id, c.follower_id::text as follower_id, c.chain_id, c.amount::text as amount, c.payout_address, c.status,
            d.id::text as dep_id, d.credited_amount::text as dep_amount,
            (${COUNTED}) as counted, coalesce(d.reason, '') like 'redeemed:%' as redeemed
       from follow_claims c
       join lateral (select * from follow_locks where scope = $1 and (${SHUT}) order by (state = 'frozen') desc, version limit 1) l on true
       left join follow_deposits d on d.scope = c.scope and d.claim_id = c.id and d.status = 'credited'
      where c.scope = $1 and (${UNMOVED} or (c.status = 'moved_in' and l.state = 'frozen')) and ($3::uuid is null or c.id = $3::uuid)
      order by c.registered_at, c.id`,
    [scope, null, claimId],
  )).rows;
}

/**
 * 截止后才到的、冻结时还没转进子账户的款：各生成一张退款付款单（退到登记的赎回收款地址，同一条链、同一个 USDC 合约），
 * 登记与充值记录改为"已退回"。已经转进子账户、入了他账本的，同一事务里经持有人账本从可用转为"赎回应付"，之后按付款单核销。
 * 审查 F2、F4：每条登记一个事务，先锁住登记和充值记录再重新判断；账本拒绝（例如这笔现金已被赎回拨走）整条回滚，原因写进任务记录，下一轮再试，
 * 不影响别的登记。已被赎回拨走（redeemed:）的款只走赎回，不再退款。
 */
async function refundLate(ctx: JobContext): Promise<{ made: number; issues: Record<string, string> }> {
  const list = await ctx.db((db) => refundCandidates(db, ctx.scope, null), { readOnly: true });
  let made = 0;
  const issues: Record<string, string> = {};
  for (const c of list) {
    if (c.counted || c.redeemed) continue;
    try {
      if (await ctx.db((db) => refundOne(db, ctx, c.id))) made += 1;
    } catch (error) {
      if (!(error instanceof RetryLater)) throw error;
      issues[`claim:${c.id}`] = error.reason;
    }
  }
  return { made, issues };
}

async function refundOne(db: Queryable, ctx: JobContext, claimId: string): Promise<boolean> {
  await db.query("select 1 from follow_claims where scope = $1 and id = $2 for update", [ctx.scope, claimId]);
  await db.query("select 1 from follow_deposits where scope = $1 and claim_id = $2 for update", [ctx.scope, claimId]);
  const c = (await refundCandidates(db, ctx.scope, claimId))[0];
  if (!c || c.counted || c.redeemed) return false;
  const conf = chainConfig(ctx.scope, Number(c.chain_id));
  if (!conf) return false;
  const inLedger = c.status === "moved_in" && c.dep_id !== null;
  const amount = new Decimal(inLedger ? (c.dep_amount as string) : c.amount);
  if (amount.lte(0)) return false;
  const inserted = await db.query(
    `insert into payouts (scope, produced_by, created_at, follower_id, refund_deposit_id, refund_claim_id, payout_address, chain_id, usdc_contract, amount, status, kind)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', 'refund') on conflict do nothing`,
    [ctx.scope, JOB.lock, ctx.now.toISOString(), c.follower_id, inLedger ? c.dep_id : null, c.id, c.payout_address, Number(c.chain_id), conf.usdc, amount.toFixed(6)],
  );
  if ((inserted.rowCount ?? 0) !== 1) return false;
  if (inLedger) {
    try {
      await openHolder(db, ctx.scope, c.follower_id, JOB.lock);
      await moveToPayable(db, { scope: ctx.scope, holder: c.follower_id, ref: `refund:${c.id}`, reason: "没算进本金快照的款转为应退", lockVersion: null, producedBy: JOB.lock, amount: amount.toFixed(6) });
    } catch (error) {
      if (error instanceof LedgerRejected) throw new RetryLater(`ledger-${error.code}`);
      throw error;
    }
    await db.query("update follow_deposits set status = 'refunded', reason = 'not-in-snapshot' where scope = $1 and id = $2", [ctx.scope, c.dep_id]);
  }
  await db.query("update follow_claims set status = 'refunded', reason = 'not-in-snapshot' where scope = $1 and id = $2", [ctx.scope, c.id]);
  await notifyOwner(db, ctx, JOB.lock, key("refund-sheet", c.id), "payable-ready", { kind: "refund", claimId: c.id, amount: amount.toFixed(2), refundDays: ctx.rules.follow.refundDays });
  return true;
}

// ── 指定不了归属的款（plan 2.9"冻结时……指定不了归属的款……没有的原路退回"，审查 r1 F8、r2 F4）──
// 两个来源：冻结后仍"待核实"的登记所列的候选转账；完全没有登记的来款（扫收款地址的入账）。
// 每笔都经 W-24 transferByHash 在链上重新核对（最终确认、成功、原生 USDC、转到这条链的收款地址），按链上读到的转出地址原路退回、按链上金额退。
// 去重：退款单的 refund_deposit_id 取 unattributedRefundKey（范围 + 链 + 交易编号），唯一索引保证同一笔只有一张；refund_claim_id 记列出它的登记（没有就空）。
// 与认领互斥：生成退款单前在同一把转账咨询锁下核对没有登记认领过它；认领、指定归属也在这把锁下核对没有退款单（claims.ts、commands.ts）。
// 钱没进过子账户账本：退款单不带跟投人，核销时不经持有人账本。
type Issues = Record<string, string>;

async function isShut(db: Queryable, scope: string): Promise<boolean> {
  return (await db.query(`select 1 from follow_locks where scope = $1 and (${SHUT}) limit 1`, [scope])).rows.length > 0;
}

/** 核对一笔来款并生成原路退款单；已认领或已退过的直接跳过。生成了返回 true，核对不过的原因写进 issues。 */
async function refundTransfer(ctx: JobContext, conf: ChainConfig, rawTxHash: string, claimId: string | null, issues: Issues): Promise<boolean> {
  const chainId = conf.chainId;
  const txHash = rawTxHash.toLowerCase();
  const taken = async (db: Queryable) => (await transferRefunded(db, ctx.scope, chainId, txHash)) !== null || (await transferClaimedBy(db, ctx.scope, chainId, txHash, "")) !== null;
  if (await ctx.db(taken, { readOnly: true })) return false;
  const found = await ctx.adapters.chain.transferByHash({ chainId, txHash, usdc: conf.usdc });
  const k = `tx:${chainId}:${txHash}`;
  const skip = (reason: string) => {
    issues[k] = reason;
    return false;
  };
  if (!found.ok) return skip(`chain-${found.reason}`);
  const tx = found.value;
  if (!tx.found) return skip("not-found");
  if (!tx.finalized) return skip("not-finalized");
  if (!tx.success || tx.chainId !== chainId) return skip(tx.success ? "wrong-chain" : "tx-failed");
  const to = getAddress(conf.receiveAddress);
  const logs = tx.transfers.filter((l) => l.isUsdc && isAddress(l.contract) && getAddress(l.contract) === getAddress(conf.usdc) && isAddress(l.to) && getAddress(l.to) === to && l.value !== null);
  if (logs.length !== 1 || !isAddress(logs[0]!.from) || !new Decimal(logs[0]!.value as string).gt(0)) return skip("not-unique-transfer");
  const log = logs[0]!;
  const amount = new Decimal(log.value as string).toFixed(6);
  const origin = getAddress(log.from).toLowerCase();
  return ctx.db(async (db) => {
    await lockTransfer(db, ctx.scope, chainId, txHash);
    if (await taken(db)) return false;
    const inserted = await db.query<{ id: string }>(
      `insert into payouts (scope, produced_by, created_at, follower_id, refund_deposit_id, refund_claim_id, payout_address, chain_id, usdc_contract, amount, status, kind)
       values ($1, $2, $3, null, $4, $5, $6, $7, $8, $9, 'pending', 'refund') on conflict do nothing returning id::text as id`,
      [ctx.scope, JOB.lock, ctx.now.toISOString(), unattributedRefundKey(ctx.scope, chainId, txHash), claimId, origin, chainId, conf.usdc, amount],
    );
    const payoutId = inserted.rows[0]?.id;
    if (!payoutId) return false;
    await notifyOwner(db, ctx, JOB.lock, key("refund-unattributed", String(chainId), txHash), "payable-ready", { kind: "refund", source: "unattributed", claimId, payoutId, txHash, amount: new Decimal(amount).toFixed(2), refundDays: ctx.rules.follow.refundDays });
    return true;
  });
}

const isTxHash = (x: string): boolean => /^0x[0-9a-fA-F]{64}$/.test(x);

async function refundUnattributed(ctx: JobContext): Promise<{ made: number; issues: Issues }> {
  const rows = await ctx.db(async (db) => {
    if (!(await isShut(db, ctx.scope))) return [];
    return (await db.query<{ id: string; chain_id: number; candidates: unknown }>(
      "select id::text as id, chain_id, candidates from follow_claims where scope = $1 and status = 'pending_review' and jsonb_array_length(candidates) > 0 order by registered_at, id",
      [ctx.scope],
    )).rows;
  }, { readOnly: true });
  let made = 0;
  const issues: Issues = {};
  for (const r of rows) {
    const conf = chainConfig(ctx.scope, Number(r.chain_id));
    if (!conf) continue;
    const txs = (Array.isArray(r.candidates) ? r.candidates : [])
      .map((x) => (x && typeof x === "object" ? String((x as Record<string, unknown>).txHash ?? "") : ""))
      .filter(isTxHash);
    for (const txHash of [...new Set(txs.map((t) => t.toLowerCase()))]) {
      if (await refundTransfer(ctx, conf, txHash, r.id, issues)) made += 1;
    }
  }
  return { made, issues };
}

/** 扫描无登记来款的期限：冻结（或结束）之后的天数。收款地址是发起人自己的钱包，不设期限会把他日后的普通入账也生成退款单。 */
export const UNREGISTERED_SCAN_DAYS = 30;
/** 低于 1 分的来款不生成退款单（提现最小精度付不出去，多半是撒尘地址）。 */
const UNREGISTERED_MIN_USDC = "0.01";

/**
 * 完全没有登记的来款（审查 r2 F4）：冻结或结束之后，扫每条配置链上转到收款地址的 USDC。起点是第一位跟投人的批准时刻（地址从那时起才发给别人）。
 * 还可能被认领或指定归属的不动：同链同额还有"查找中、已看到"或没认领到转账的"待核实"登记时，等它有结果。
 */
async function refundUnregistered(ctx: JobContext): Promise<{ made: number; issues: Issues }> {
  const issues: Issues = {};
  const range = await ctx.db(async (db) => {
    const r = (await db.query<{ since: string | null; shut_at: string | null }>(
      `select (select min(approved_at) from followers where scope = $1) as since,
              (select coalesce(frozen_at, $2::timestamptz) from follow_locks where scope = $1 and (${SHUT}) order by (state = 'frozen') desc, version limit 1) as shut_at`,
      [ctx.scope, ctx.now.toISOString()],
    )).rows[0];
    return r?.since && r.shut_at ? { since: new Date(r.since), shutAt: new Date(r.shut_at) } : null;
  }, { readOnly: true });
  if (!range) return { made: 0, issues };
  const windowEnd = new Date(Math.min(ctx.now.getTime(), range.shutAt.getTime() + UNREGISTERED_SCAN_DAYS * 86_400_000));
  if (windowEnd.getTime() <= range.since.getTime()) return { made: 0, issues };
  let made = 0;
  for (const conf of receiveConfigFor(ctx.scope).chains) {
    // 扫描是冻结之后的附带步骤：一条链查不动（包括适配器抛错）只记原因、下一轮再扫，不让整个任务失败。
    const found = await ctx.adapters.chain
      .usdcTransfersTo({ chainId: conf.chainId, to: conf.receiveAddress, usdc: conf.usdc, windowStart: range.since.toISOString(), windowEnd: windowEnd.toISOString() })
      .catch(() => ({ ok: false as const, reason: "unavailable" }));
    if (!found.ok) {
      issues[`scan:${conf.chainId}`] = `chain-${found.reason}`;
      continue;
    }
    for (const t of found.value.transfers) {
      if (!t.finalized || !isTxHash(t.txHash) || new Decimal(t.value).lt(UNREGISTERED_MIN_USDC)) continue;
      const claimable = await ctx.db(async (db) => (await db.query(
        `select 1 from follow_claims where scope = $1 and chain_id = $2 and amount = $3::numeric
           and (status in ('searching', 'seen') or (status = 'pending_review' and tx_hash is null))`,
        [ctx.scope, conf.chainId, t.value],
      )).rows.length > 0, { readOnly: true });
      if (claimable) continue;
      if (await refundTransfer(ctx, conf, t.txHash, null, issues)) made += 1;
    }
  }
  return { made, issues };
}
