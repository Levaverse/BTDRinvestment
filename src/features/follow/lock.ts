import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { addTradingDays, easternDate, isTradingDay, ZONE } from "@/lib/calendar";
import { verifiedCommands, type Command } from "@/lib/contracts/command";
import { transferClaimedBy } from "@/lib/contracts/follow";
import { lockFollowGate } from "@/lib/contracts/follow-gate";
import type { Queryable } from "@/lib/db/types";
import { LedgerRejected, moveToPayable, openHolder } from "@/lib/ledger/holder-ledger";
import type { Deposit } from "@/lib/adapters/exchange/parse";
import { depositDestinationFor, matchesDestination } from "@/lib/policy/deposit";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { receiveConfigFor } from "@/lib/policy/receive";
import { chainConfig, currentLock, ensureOpenLock, JOB, key, notifyOwner, RetryLater, shareRow, type LockRow } from "./store";

// follow.lock（plan 2.9"锁定与份额"第 3 项、"冻结时还没转进子账户的……生成退款付款单"）。
// 截止由 rules.decide 在写决策的同一个事务里经 closeLockOnFirstMet 做（docs/wiring.md"契约补充·跟投截止"），这里只做截止之后的事：
//   1. 已截止：等截止前到达发起人钱包的款转进子账户，最多等 1 个交易日；期满（或截止前到达的款都已有结果）写本金快照，改为已冻结。
//      期限是固定的：任务晚跑也不放宽，期限之后才到子账户的款由 follow.commands 记 late-arrival，不算本金、走退款。
//      等待期间重启不要紧：判断只看数据库里的截止时间和登记状态，不记内存里的计时。
//   2. 已冻结之后每轮：截止后才到的、冻结时还没转入的款，各生成一张退款付款单（每条登记一张，按唯一索引不重复）；
//      没有任何登记认领的来款只记任务记录、通知发起人"待核实"，不开单。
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
// "算进快照"：登记已转进子账户、认领到的区块时间早于截止、款在等待期限内到达子账户（不是 late-arrival）、充值入账不晚于冻结时刻，且这笔款没被冻结前的赎回拨走（reason 以 redeemed: 开头）。
// "已认领到链上转账、还没转进子账户"按认领凭证判断，不只看状态：入账核对没通过的登记改成"待核实"，款仍在发起人钱包里（审查 r2 F3）。
const UNMOVED = `(c.status = 'confirmed' or (c.status = 'pending_review' and c.tx_hash is not null and c.block_time is not null))`;

const COUNTED = `c.status = 'moved_in' and d.id is not null and c.block_time < l.closed_at
  and (d.credited_at is null or d.credited_at <= coalesce(l.frozen_at, $2::timestamptz)) and coalesce(d.reason, '') not like 'redeemed:%' and coalesce(d.reason, '') <> 'late-arrival'`;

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
  const scan = await reportUnclaimed(ctx);
  const issues = { ...late.issues, ...scan.issues };
  return {
    status: "ok",
    details: { ...step.details, refunds: late.made, ...(Object.keys(scan.unclaimed).length ? { unclaimed: scan.unclaimed } : {}), ...(Object.keys(issues).length ? { issues } : {}) },
  };
}

async function freezeIfDue(db: Queryable, ctx: JobContext, lock: LockRow): Promise<JobResult> {
  if (!lock.closedAt) return { status: "failed", reason: "closed-without-time" };
  const due = freezeDueAt(new Date(lock.closedAt));
  const waiting = await waitingCount(db, ctx.scope, lock.id);
  if (ctx.now.getTime() < due.getTime() && waiting > 0) {
    return { status: "skipped", reason: "waiting-move-in", details: { waiting, dueAt: due.toISOString() } };
  }
  // 审查 F4：截止前到达的款有已核验、还没执行完的"已转入子账户"指令（查不到到账时间、账本拒绝等）：钱到没到、何时到还没核实，
  // 先不写快照（买单在冻结前一律不发），免得按时到账的款被当成没转入。
  const pending = await verifyingMoveIns(db, ctx, lock.id);
  if (pending > 0) return { status: "skipped", reason: "verifying-move-in", details: { pending, dueAt: due.toISOString() } };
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

/** 指向"截止前到达、还没转进子账户"的登记的、已核验未执行的"已转入子账户"指令有几条。 */
async function verifyingMoveIns(db: Queryable, ctx: JobContext, lockId: string): Promise<number> {
  const ids = (await verifiedCommands(db, ctx.scope, ctx.now, ["moved-in"])).map(claimOf);
  if (ids.length === 0) return 0;
  const r = (await db.query<{ n: string }>(
    `select count(*)::text as n from follow_claims c join follow_locks l on l.scope = c.scope and l.id = $2
      where c.scope = $1 and c.id::text = any($3::text[]) and ${UNMOVED} and c.block_time < l.closed_at`,
    [ctx.scope, lockId, ids],
  )).rows[0];
  return Number(r?.n ?? 0);
}

const claimOf = (c: Command): string => (typeof c.payload.claimId === "string" ? c.payload.claimId : (c.target ?? ""));

type RefundCandidate = {
  id: string; follower_id: string; chain_id: number; amount: string; payout_address: string; status: string;
  dep_id: string | null; dep_amount: string | null; counted: boolean; redeemed: boolean; reason: string | null; block_time: unknown; registered_at: unknown;
};

/** 不再进任何快照的两种情形：已冻结；冻结前就"结束跟投"（审查 r2 F5）。 */
const SHUT = `state = 'frozen' or (state = 'ended' and is_current)`;

/**
 * 冻结（或结束）之后还留着的登记（已认领未转入、已转入子账户；includeMoved 时结束跟投后刚转入的也算），带"算不算进快照""是不是已被赎回拨走"两个判断（都在 SQL 里比时刻）。 */
// 结束跟投（没冻结）后，发起人说已经转了、但入账核对没通过的款（有没被更正的"待核实"充值记录）钱在哪里还没定，先不开退款单；
// 已经核对成功转入的登记不受旧记录影响（审查第四轮 F2）。
async function refundCandidates(db: Queryable, scope: string, claimId: string | null, includeMoved = false): Promise<RefundCandidate[]> {
  return (await db.query<RefundCandidate>(
    `select c.id::text as id, c.follower_id::text as follower_id, c.chain_id, c.amount::text as amount, c.payout_address, c.status,
            d.id::text as dep_id, d.credited_amount::text as dep_amount, c.reason, c.block_time, c.registered_at,
            (${COUNTED}) as counted, coalesce(d.reason, '') like 'redeemed:%' as redeemed
       from follow_claims c
       join lateral (select * from follow_locks where scope = $1 and (${SHUT}) order by (state = 'frozen') desc, version limit 1) l on true
       left join follow_deposits d on d.scope = c.scope and d.claim_id = c.id and d.status = 'credited'
      where c.scope = $1 and (${UNMOVED} or (c.status = 'moved_in' and (l.state = 'frozen' or $4::boolean))) and ($3::uuid is null or c.id = $3::uuid)
        and not (l.state = 'ended' and c.status <> 'moved_in' and exists (select 1 from follow_deposits p where p.scope = c.scope and p.claim_id = c.id and p.status = 'pending_review' and coalesce(p.reason, '') not like 'superseded:%'))
      order by c.registered_at, c.id`,
    [scope, null, claimId, includeMoved],
  )).rows;
}

/**
 * 截止后才到的、冻结时还没转进子账户的款：各生成一张退款付款单（退到登记的赎回收款地址，同一条链、同一个 USDC 合约），
 * 登记与充值记录改为"已退回"。已经转进子账户、入了他账本的，同一事务里经持有人账本从可用转为"赎回应付"，之后按付款单核销。
 * 审查 F2、F4：每条登记一个事务，先锁住登记和充值记录再重新判断；账本拒绝（例如这笔现金已被赎回拨走）整条回滚，原因写进任务记录，下一轮再试，
 * 不影响别的登记。已被赎回拨走（redeemed:）的款只走赎回，不再退款。
 */
async function refundLate(ctx: JobContext): Promise<{ made: number; issues: Record<string, string> }> {
  // 有还没执行的"已转入子账户"指令的登记，钱在哪里要等 follow.commands 核对完（结束跟投后转入的由它入账并退款）。
  const { list, movingIn } = await ctx.db(async (db) => {
    const cmds = await verifiedCommands(db, ctx.scope, ctx.now, ["moved-in"]);
    return { list: await refundCandidates(db, ctx.scope, null), movingIn: new Set(cmds.map(claimOf)) };
  }, { readOnly: true });
  let made = 0;
  const issues: Record<string, string> = {};
  for (const c of list) {
    if (c.counted || c.redeemed || movingIn.has(c.id)) continue;
    // 审查第四轮 F1：还记在"没转入"的款，开单前看子账户充值记录里有没有可能就是它的那一笔（网络请求放在事务外）。
    const history = c.status === "moved_in" ? null : await subAccountDeposits(ctx, c);
    try {
      if (await ctx.db((db) => refundOne(db, ctx, c.id, false, history))) made += 1;
    } catch (error) {
      if (!(error instanceof RetryLater)) throw error;
      issues[`claim:${c.id}`] = error.reason;
      // 钱可能已经在子账户：请发起人提交（或更正）"已转入子账户"，每条登记提醒一次。
      if (error.reason === "money-maybe-moved" || error.reason === "moved-in-unverified") {
        await ctx.db((db) => notifyOwner(db, ctx, JOB.lock, key("refund-held", c.id), "deposit-pending-review", { claimId: c.id, reason: error.reason }));
      }
    }
  }
  return { made, issues };
}

const instant = (v: unknown): number => new Date(String(v instanceof Date ? v.toISOString() : v)).getTime();

/** 这笔款到发起人钱包之后，币安子账户收到的 USDC 充值；读不到返回 null。 */
async function subAccountDeposits(ctx: JobContext, c: RefundCandidate): Promise<Deposit[] | null> {
  const since = instant(c.block_time ?? c.registered_at);
  const r = await ctx.adapters.exchange.withPriority("deposit").depositHistory(since, ctx.now.getTime()).catch(() => null);
  return r?.ok ? r.value : null;
}

/** 转账费由跟投人承担，子账户到账可能比登记金额少一点；少得超过这个比例的充值不当作这笔款（docs/decisions/follow.md，AI 代决）。 */
export const MOVED_MIN_RATIO = "0.9";

/** 还记在"没转入"的款能不能开退款单：不能就抛 RetryLater（原因写进任务记录），登记原样留着，之后的"已转入子账户"照常能入账。 */
async function assertStillOutside(db: Queryable, scope: string, c: RefundCandidate, history: Deposit[] | null): Promise<void> {
  // 发起人说已经转了、但币安还查不到：不能当作钱还在原钱包。
  if (c.reason === "deposit-not-found") throw new RetryLater("moved-in-unverified");
  if (history === null) throw new RetryLater("money-position-unknown");
  const claimAmount = new Decimal(c.amount);
  const destination = depositDestinationFor(scope, Number(c.chain_id));
  for (const d of history) {
    if (d.verdict === "ignore" || d.coin !== "USDC" || !matchesDestination(d, destination)) continue;
    if (d.amount !== null && (new Decimal(d.amount).gt(claimAmount) || new Decimal(d.amount).lt(claimAmount.times(MOVED_MIN_RATIO)))) continue;
    const used = (await db.query("select 1 from follow_deposits where scope = $1 and binance_deposit_id = $2 and (claim_id::text <> $3 or status <> 'pending_review')", [scope, d.id, c.id])).rows.length > 0;
    if (!used) throw new RetryLater("money-maybe-moved");
  }
}

/** history 是这笔款可能对应的子账户充值记录（只有还没转入的登记用得到）；给不出就不开单。 */
export async function refundOne(db: Queryable, ctx: JobContext, claimId: string, includeMoved = false, history: Deposit[] | null = null): Promise<boolean> {
  await db.query("select 1 from follow_claims where scope = $1 and id = $2 for update", [ctx.scope, claimId]);
  await db.query("select 1 from follow_deposits where scope = $1 and claim_id = $2 for update", [ctx.scope, claimId]);
  const c = (await refundCandidates(db, ctx.scope, claimId, includeMoved))[0];
  if (!c || c.counted || c.redeemed) return false;
  // 审查第四轮 F1：开单的同一事务里确认资金位置。
  if (c.status !== "moved_in") await assertStillOutside(db, ctx.scope, c, history);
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

// ── 没有任何登记认领的来款（plan 2.9"指定不了归属的款"；维护者处理，docs/decisions/follow.md）──
// 不自动开退款单、不动账本：收款地址是发起人自己的钱包，系统分不清是不是跟投款。只写进任务记录，并给发起人发"待核实"通知（每笔一次）。
// 发起人确认后开退款单的入口是推迟项。

/** 扫描期限：冻结（或结束跟投）之后的天数。收款地址是发起人自己的钱包，不设期限会把他日后的普通入账一直报出来。 */
export const UNCLAIMED_SCAN_DAYS = 30;
/** 低于 1 分的来款不通知（多半是撒尘地址）。 */
const UNCLAIMED_MIN_USDC = "0.01";

const isTxHash = (x: string): boolean => /^0x[0-9a-fA-F]{64}$/.test(x);

type Issues = Record<string, string>;

/** 冻结或结束之后，扫每条配置链上转到收款地址的 USDC。起点是第一位跟投人的批准时刻（地址从那时起才发给别人），终点从结束时刻起固定。 */
async function reportUnclaimed(ctx: JobContext): Promise<{ unclaimed: Record<string, string>; issues: Issues }> {
  const unclaimed: Record<string, string> = {};
  const issues: Issues = {};
  const range = await ctx.db(async (db) => {
    const r = (await db.query<{ since: string | null; shut_at: string | null }>(
      `select (select min(approved_at) from followers where scope = $1) as since,
              (select coalesce(frozen_at, closed_at, created_at) from follow_locks where scope = $1 and (${SHUT}) order by (state = 'frozen') desc, version limit 1) as shut_at`,
      [ctx.scope],
    )).rows[0];
    return r?.since && r.shut_at ? { since: new Date(r.since), shutAt: new Date(r.shut_at) } : null;
  }, { readOnly: true });
  if (!range) return { unclaimed, issues };
  const windowEnd = new Date(Math.min(ctx.now.getTime(), range.shutAt.getTime() + UNCLAIMED_SCAN_DAYS * 86_400_000));
  if (windowEnd.getTime() <= range.since.getTime()) return { unclaimed, issues };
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
      if (!t.finalized || !isTxHash(t.txHash) || new Decimal(t.value).lt(UNCLAIMED_MIN_USDC)) continue;
      const txHash = t.txHash.toLowerCase();
      const reported = await ctx.db(async (db) => {
        if ((await transferClaimedBy(db, ctx.scope, conf.chainId, txHash, "")) !== null) return false;
        // 同链同额的认领还在查找中：等它有结果再说。
        const searching = (await db.query("select 1 from follow_claims where scope = $1 and chain_id = $2 and amount = $3::numeric and status in ('searching', 'seen')", [ctx.scope, conf.chainId, t.value])).rows.length > 0;
        if (searching) return false;
        await notifyOwner(db, ctx, JOB.lock, key("unclaimed-transfer", String(conf.chainId), txHash), "deposit-pending-review", { source: "unclaimed", chainId: conf.chainId, txHash, amount: new Decimal(t.value).toFixed(2) });
        return true;
      });
      if (reported) unclaimed[`tx:${conf.chainId}:${txHash}`] = new Decimal(t.value).toFixed(6);
    }
  }
  return { unclaimed, issues };
}
