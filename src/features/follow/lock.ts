import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { addTradingDays, easternDate, isTradingDay, ZONE } from "@/lib/calendar";
import { getAddress, isAddress } from "viem";
import { transferClaimedBy } from "@/lib/contracts/follow";
import type { Queryable } from "@/lib/db/types";
import { LedgerRejected, moveToPayable, openHolder } from "@/lib/ledger/holder-ledger";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { chainConfig, currentLock, ensureOpenLock, JOB, key, lockTransfer, notifyOwner, RetryLater, shareRow, transferRefunded, unattributedRefundKey, type LockRow } from "./store";

// follow.lock（plan 2.9"锁定与份额"第 3 项、"冻结时还没转进子账户的……生成退款付款单"）。
// 截止由 rules.decide 在写决策的同一个事务里经 closeLockOnFirstMet 做（docs/wiring.md"契约补充·跟投截止"），这里只做截止之后的事：
//   1. 已截止：等截止前到达发起人钱包的款转进子账户，最多等 1 个交易日；期满（或截止前到达的款都已有结果）写本金快照，改为已冻结。
//      等待期间重启不要紧：判断只看数据库里的截止时间和登记状态，不记内存里的计时。
//   2. 已冻结之后每轮：截止后才到的、冻结时还没转入的款，各生成一张退款付款单（每条登记一张，按唯一索引不重复）；
//      冻结后仍"待核实"的登记所列的候选转账（指定不了归属的款），经链上复核后原路退回（审查 F8）。
//   0. 范围里还没有任何锁定记录：建首条开放锁（审查 F3），登记入口要看到它才收登记。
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
const COUNTED = `c.status = 'moved_in' and d.id is not null and c.block_time < l.closed_at
  and (d.credited_at is null or d.credited_at <= coalesce(l.frozen_at, $2::timestamptz)) and coalesce(d.reason, '') not like 'redeemed:%'`;

/** 截止前到达、还在等转入（或等认领结果）的登记条数：有这样的就接着等。 */
async function waitingCount(db: Queryable, scope: string, lockId: string): Promise<number> {
  const r = (await db.query<{ n: string }>(
    `select count(*)::text as n from follow_claims c join follow_locks l on l.scope = c.scope and l.id = $2
      where c.scope = $1 and ((c.status = 'confirmed' and c.block_time < l.closed_at) or (c.status in ('searching', 'seen') and c.registered_at < l.closed_at))`,
    [scope, lockId],
  )).rows[0];
  return Number(r?.n ?? 0);
}

async function ownerPrincipal(db: Queryable, ctx: JobContext): Promise<Decimal> {
  // 与 W-26 lockedPrincipal 的"只有发起人"分支同一口径：授权预算 − 试单损耗，按原值，不提前取到分。
  const trial = (await db.query<{ loss_usdc: string | null }>("select loss_usdc::text as loss_usdc from trial_runs where scope = $1", [ctx.scope])).rows[0];
  return new Decimal(ctx.rules.authorization.ownerBudgetUsdc).minus(trial?.loss_usdc ?? "0");
}

export async function runLock(ctx: JobContext): Promise<JobResult> {
  const step: JobResult = await ctx.db(async (db) => {
    const lock = await currentLock(db, ctx.scope, true);
    if (!lock) {
      // 审查 F3：正常入口没有人建首条锁定记录，登记就落在"没有锁"的范围里，截止时 closeLockOnFirstMet 也找不到行。由 runner 幂等建开放锁。
      const created = await ensureOpenLock(db, ctx.scope, JOB.lock, ctx.now);
      return { status: "ok", details: { state: "open", created } };
    }
    if (lock.state === "open") return { status: "skipped", reason: "lock-open" };
    if (lock.state === "closed") return freezeIfDue(db, ctx, lock);
    return { status: "ok", details: { state: lock.state } };
  });
  if (step.status !== "ok" || step.details?.state === "open") return step;
  const late = await refundLate(ctx);
  const unattributed = await refundUnattributed(ctx);
  return { status: "ok", details: { ...step.details, refunds: late.made, unattributedRefunds: unattributed.made, ...(Object.keys({ ...late.issues, ...unattributed.issues }).length ? { issues: { ...late.issues, ...unattributed.issues } } : {}) } };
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

/** 冻结之后还留着的登记（已确认到账、已转入子账户），带"算不算进快照""是不是已被赎回拨走"两个判断（都在 SQL 里比时刻）。 */
async function refundCandidates(db: Queryable, scope: string, claimId: string | null): Promise<RefundCandidate[]> {
  return (await db.query<RefundCandidate>(
    `select c.id::text as id, c.follower_id::text as follower_id, c.chain_id, c.amount::text as amount, c.payout_address, c.status,
            d.id::text as dep_id, d.credited_amount::text as dep_amount,
            (${COUNTED}) as counted, coalesce(d.reason, '') like 'redeemed:%' as redeemed
       from follow_claims c
       join lateral (select * from follow_locks where scope = $1 and state = 'frozen' order by version limit 1) l on true
       left join follow_deposits d on d.scope = c.scope and d.claim_id = c.id and d.status = 'credited'
      where c.scope = $1 and c.status in ('confirmed', 'moved_in') and ($3::uuid is null or c.id = $3::uuid)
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

// ── 指定不了归属的款（plan 2.9"冻结时……指定不了归属的款……没有的原路退回"，审查 F8）──
// 冻结之后仍是"待核实"的登记：它的候选转账是真实到账、却没有归属的款。每笔候选经 W-24 transferByHash 在链上重新核对
// （最终确认、成功、原生 USDC、转到这条链的收款地址），按链上读到的转出地址原路退回、按链上金额退。
// 去重：退款单的 refund_deposit_id 取 unattributedRefundKey（范围 + 链 + 交易编号），唯一索引保证同一笔只有一张；refund_claim_id 记列出它的登记，便于追溯。
// 与认领互斥：生成退款单前在同一把转账咨询锁下核对没有登记认领过它；认领、指定归属也在这把锁下核对没有退款单（claims.ts、commands.ts）。
// 钱没进过子账户账本：退款单不带跟投人，核销时不经持有人账本。
async function refundUnattributed(ctx: JobContext): Promise<{ made: number; issues: Record<string, string> }> {
  const rows = await ctx.db(async (db) => {
    const frozen = (await db.query("select 1 from follow_locks where scope = $1 and state = 'frozen' limit 1", [ctx.scope])).rows.length > 0;
    if (!frozen) return [];
    return (await db.query<{ id: string; chain_id: number; candidates: unknown }>(
      "select id::text as id, chain_id, candidates from follow_claims where scope = $1 and status = 'pending_review' and jsonb_array_length(candidates) > 0 order by registered_at, id",
      [ctx.scope],
    )).rows;
  }, { readOnly: true });
  let made = 0;
  const issues: Record<string, string> = {};
  for (const r of rows) {
    const chainId = Number(r.chain_id);
    const conf = chainConfig(ctx.scope, chainId);
    if (!conf) continue;
    const txs = (Array.isArray(r.candidates) ? r.candidates : [])
      .map((x) => (x && typeof x === "object" ? String((x as Record<string, unknown>).txHash ?? "") : ""))
      .filter((x) => /^0x[0-9a-fA-F]{64}$/.test(x));
    for (const txHash of [...new Set(txs.map((t) => t.toLowerCase()))]) {
      const busy = await ctx.db(async (db) => (await transferRefunded(db, ctx.scope, chainId, txHash)) !== null || (await transferClaimedBy(db, ctx.scope, chainId, txHash, "")) !== null, { readOnly: true });
      if (busy) continue;
      const found = await ctx.adapters.chain.transferByHash({ chainId, txHash, usdc: conf.usdc });
      const k = `tx:${chainId}:${txHash}`;
      if (!found.ok) { issues[k] = `chain-${found.reason}`; continue; }
      const tx = found.value;
      if (!tx.found) { issues[k] = "not-found"; continue; }
      if (!tx.finalized) { issues[k] = "not-finalized"; continue; }
      if (!tx.success || tx.chainId !== chainId) { issues[k] = tx.success ? "wrong-chain" : "tx-failed"; continue; }
      const to = getAddress(conf.receiveAddress);
      const logs = tx.transfers.filter((l) => l.isUsdc && isAddress(l.contract) && getAddress(l.contract) === getAddress(conf.usdc) && isAddress(l.to) && getAddress(l.to) === to && l.value !== null);
      if (logs.length !== 1 || !isAddress(logs[0]!.from) || !new Decimal(logs[0]!.value as string).gt(0)) { issues[k] = "not-unique-transfer"; continue; }
      const log = logs[0]!;
      const amount = new Decimal(log.value as string).toFixed(6);
      const origin = getAddress(log.from).toLowerCase();
      const ok = await ctx.db(async (db) => {
        await lockTransfer(db, ctx.scope, chainId, txHash);
        if ((await transferRefunded(db, ctx.scope, chainId, txHash)) !== null) return false;
        if ((await transferClaimedBy(db, ctx.scope, chainId, txHash, "")) !== null) return false;
        const inserted = await db.query<{ id: string }>(
          `insert into payouts (scope, produced_by, created_at, follower_id, refund_deposit_id, refund_claim_id, payout_address, chain_id, usdc_contract, amount, status, kind)
           values ($1, $2, $3, null, $4, $5, $6, $7, $8, $9, 'pending', 'refund') on conflict do nothing returning id::text as id`,
          [ctx.scope, JOB.lock, ctx.now.toISOString(), unattributedRefundKey(ctx.scope, chainId, txHash), r.id, origin, chainId, conf.usdc, amount],
        );
        const payoutId = inserted.rows[0]?.id;
        if (!payoutId) return false;
        await notifyOwner(db, ctx, JOB.lock, key("refund-unattributed", String(chainId), txHash), "payable-ready", { kind: "refund", source: "unattributed", claimId: r.id, payoutId, txHash, amount: new Decimal(amount).toFixed(2), refundDays: ctx.rules.follow.refundDays });
        return true;
      });
      if (ok) made += 1;
    }
  }
  return { made, issues };
}
