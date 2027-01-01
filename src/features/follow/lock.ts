import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { addTradingDays, easternDate, isTradingDay, ZONE } from "@/lib/calendar";
import { iso } from "@/lib/contracts/common";
import type { Queryable } from "@/lib/db/types";
import { LedgerRejected, moveToPayable, openHolder } from "@/lib/ledger/holder-ledger";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { chainConfig, currentLock, JOB, key, notifyOwner, shareRow, type LockRow, type Row } from "./store";

// follow.lock（plan 2.9"锁定与份额"第 3 项、"冻结时还没转进子账户的……生成退款付款单"）。
// 截止由 rules.decide 在写决策的同一个事务里经 closeLockOnFirstMet 做（docs/wiring.md"契约补充·跟投截止"），这里只做截止之后的事：
//   1. 已截止：等截止前到达发起人钱包的款转进子账户，最多等 1 个交易日；期满（或截止前到达的款都已有结果）写本金快照，改为已冻结。
//      等待期间重启不要紧：判断只看数据库里的截止时间和登记状态，不记内存里的计时。
//   2. 已冻结之后每轮：截止后才到的、冻结时还没转入的款，各生成一张退款付款单（每条登记一张，按唯一索引不重复）。
// 快照里的本金按原值存：分子 = 本金，分母 = 锁定总本金（shareRow）。发起人本金 = 授权预算 − 试单损耗（Q11，与 W-26 lockedPrincipal 同一口径）。

/** 冻结的期限：截止时刻往后数 1 个交易日的同一美东时刻（截止日不是交易日时，从它之后的第一个交易日起算）。 */
export function freezeDueAt(closedAt: Date): Date {
  const at = DateTime.fromJSDate(closedAt, { zone: ZONE });
  const day = easternDate(closedAt);
  const base = isTradingDay(day) ? day : addTradingDays(day, 1);
  const target = DateTime.fromISO(addTradingDays(base, 1), { zone: ZONE });
  return target.set({ hour: at.hour, minute: at.minute, second: at.second, millisecond: at.millisecond }).toJSDate();
}

type ClaimRow = { id: string; followerId: string; chainId: number; amount: string; payoutAddress: string; status: string; blockTime: string | null; registeredAt: string };
type DepositRow = { id: string; claimId: string; followerId: string; amount: string; creditedAt: string | null };

const toClaim = (r: Row): ClaimRow => ({
  id: String(r.id), followerId: String(r.follower_id), chainId: Number(r.chain_id), amount: String(r.amount), payoutAddress: String(r.payout_address),
  status: String(r.status), blockTime: iso(r.block_time), registeredAt: iso(r.registered_at) as string,
});

async function claimsAndDeposits(db: Queryable, scope: string): Promise<{ claims: ClaimRow[]; deposits: Map<string, DepositRow> }> {
  const claims = (await db.query<Row>("select * from follow_claims where scope = $1 order by registered_at, id", [scope])).rows.map(toClaim);
  const deposits = new Map<string, DepositRow>();
  for (const r of (await db.query<Row>("select * from follow_deposits where scope = $1 and status = 'credited'", [scope])).rows) {
    deposits.set(String(r.claim_id), { id: String(r.id), claimId: String(r.claim_id), followerId: String(r.follower_id), amount: String(r.credited_amount), creditedAt: iso(r.credited_at) });
  }
  return { claims, deposits };
}

const before = (t: string | null, limit: string): boolean => t !== null && Date.parse(t) < Date.parse(limit);

/** 这条登记的款算不算进快照：区块时间早于截止、已转进子账户、入账不晚于冻结时刻。 */
function counts(c: ClaimRow, dep: DepositRow | undefined, closedAt: string, frozenAt: string): dep is DepositRow {
  return c.status === "moved_in" && dep !== undefined && before(c.blockTime, closedAt) && (dep.creditedAt === null || Date.parse(dep.creditedAt) <= Date.parse(frozenAt));
}

/** 截止前到达、还在等转入（或等认领结果）的登记：有这样的就接着等。 */
function stillWaiting(c: ClaimRow, closedAt: string): boolean {
  if (c.status === "confirmed") return before(c.blockTime, closedAt);
  // 截止前点了"已跟投"、还在找或刚看到的：转账可能在截止前，等认领有结果。
  if (c.status === "searching" || c.status === "seen") return before(c.registeredAt, closedAt);
  return false;
}

async function ownerPrincipal(db: Queryable, ctx: JobContext): Promise<Decimal> {
  // 与 W-26 lockedPrincipal 的"只有发起人"分支同一口径：授权预算 − 试单损耗，按原值，不提前取到分。
  const trial = (await db.query<{ loss_usdc: string | null }>("select loss_usdc::text as loss_usdc from trial_runs where scope = $1", [ctx.scope])).rows[0];
  return new Decimal(ctx.rules.authorization.ownerBudgetUsdc).minus(trial?.loss_usdc ?? "0");
}

export async function runLock(ctx: JobContext): Promise<JobResult> {
  const step: JobResult = await ctx.db(async (db) => {
    const lock = await currentLock(db, ctx.scope, true);
    if (!lock) return { status: "skipped", reason: "no-lock" };
    if (lock.state === "open") return { status: "skipped", reason: "lock-open" };
    if (lock.state === "closed") return freezeIfDue(db, ctx, lock);
    return { status: "ok", details: { state: lock.state } };
  });
  if (step.status !== "ok") return step;
  const refunds = await ctx.db((db) => refundLate(db, ctx));
  return { status: "ok", details: { ...step.details, refunds } };
}

async function freezeIfDue(db: Queryable, ctx: JobContext, lock: LockRow): Promise<JobResult> {
  if (!lock.closedAt) return { status: "failed", reason: "closed-without-time" };
  const { claims, deposits } = await claimsAndDeposits(db, ctx.scope);
  const due = freezeDueAt(new Date(lock.closedAt));
  const waiting = claims.filter((c) => stillWaiting(c, lock.closedAt as string)).length;
  if (ctx.now.getTime() < due.getTime() && waiting > 0) {
    return { status: "skipped", reason: "waiting-move-in", details: { waiting, dueAt: due.toISOString() } };
  }
  const frozenAt = ctx.now.toISOString();
  const perFollower = new Map<string, Decimal>();
  for (const c of claims) {
    const dep = deposits.get(c.id);
    if (!counts(c, dep, lock.closedAt, frozenAt)) continue;
    perFollower.set(dep.followerId, (perFollower.get(dep.followerId) ?? new Decimal(0)).plus(dep.amount));
  }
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

/**
 * 截止后才到的、冻结时还没转进子账户的款：各生成一张退款付款单（退到登记的赎回收款地址，同一条链、同一个 USDC 合约），
 * 登记与充值记录改为"已退回"。已经转进子账户、入了他账本的，同一事务里经持有人账本从可用转为"赎回应付"，之后按付款单核销。
 */
async function refundLate(db: Queryable, ctx: JobContext): Promise<number> {
  const frozen = (await db.query<Row>("select * from follow_locks where scope = $1 and state = 'frozen' order by version limit 1", [ctx.scope])).rows[0];
  if (!frozen) return 0;
  const closedAt = iso(frozen.closed_at);
  const frozenAt = iso(frozen.frozen_at);
  if (!closedAt || !frozenAt) return 0;
  const { claims, deposits } = await claimsAndDeposits(db, ctx.scope);
  let made = 0;
  for (const c of claims) {
    if (c.status !== "confirmed" && c.status !== "moved_in") continue;
    const dep = deposits.get(c.id);
    if (counts(c, dep, closedAt, frozenAt)) continue;
    const conf = chainConfig(ctx.scope, c.chainId);
    if (!conf) continue;
    const amount = c.status === "moved_in" && dep ? new Decimal(dep.amount) : new Decimal(c.amount);
    if (amount.lte(0)) continue;
    const inserted = await db.query(
      `insert into payouts (scope, produced_by, created_at, follower_id, refund_deposit_id, refund_claim_id, payout_address, chain_id, usdc_contract, amount, status, kind)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', 'refund') on conflict do nothing`,
      [ctx.scope, JOB.lock, ctx.now.toISOString(), c.followerId, c.status === "moved_in" && dep ? dep.id : null, c.id, c.payoutAddress, c.chainId, conf.usdc, amount.toFixed(6)],
    );
    if ((inserted.rowCount ?? 0) !== 1) continue;
    if (c.status === "moved_in" && dep) {
      try {
        await openHolder(db, ctx.scope, c.followerId, JOB.lock);
        await moveToPayable(db, { scope: ctx.scope, holder: c.followerId, ref: `refund:${c.id}`, reason: "没算进本金快照的款转为应退", lockVersion: null, producedBy: JOB.lock, amount: amount.toFixed(6) });
      } catch (error) {
        if (error instanceof LedgerRejected) throw new Error(`账本拒绝转为应退：${error.code}`);
        throw error;
      }
      await db.query("update follow_deposits set status = 'refunded', reason = 'not-in-snapshot' where scope = $1 and id = $2", [ctx.scope, dep.id]);
    }
    await db.query("update follow_claims set status = 'refunded', reason = 'not-in-snapshot' where scope = $1 and id = $2", [ctx.scope, c.id]);
    await notifyOwner(db, ctx, JOB.lock, key("refund-sheet", c.id), "payable-ready", { kind: "refund", claimId: c.id, amount: amount.toFixed(2), refundDays: ctx.rules.follow.refundDays });
    made += 1;
  }
  return made;
}
