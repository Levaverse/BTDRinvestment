import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { verifiedCommands, markCommandExecuted } from "@/lib/contracts/command";
import type { Queryable } from "@/lib/db/types";
import type { RedeemMessage } from "@/lib/follow/eip712";
import { holderBoughtAfterLock, redemptionSellState } from "@/lib/contracts/follow";
import { lockFollowGate } from "@/lib/contracts/follow-gate";
import { latestReading } from "@/lib/contracts/price-reading";
import { LedgerRejected, moveToPayable, pendingSaleProceeds, readLedger, redemptionSettlement, settleOddLot, settleRedemptionLedger, type HolderLedgerRow } from "@/lib/ledger/holder-ledger";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { networkFor, payoutTarget, pinTarget, readWithdrawConfig } from "./payout-target";
import { checkRedeemSignature } from "./redeem-sign";
import { currentLock, followerById, JOB, key, lastLockWith, notifyOwner, RetryLater, shareRow, writeLockVersion, type Row } from "./store";

// follow.redemptions（plan 2.9"赎回""算账与付款"，docs/wiring.md"任务名"）：赎回核验、结束跟投、被动赎回、拨现、卖完转应付、算账。
// 卖出本身归 trading（trading.redeem-sell 经 W-27 pendingRedemptions 读已核验、处理中的赎回）；付款单归 follow.payouts。
// 一轮里的顺序：先核验网页收下的签名 → 已到"应付"的算账 → 卖完的转应付 → 结束跟投与被动赎回 → 处理新核验的赎回（拨现、写新快照）。
// 新转为应付的下一轮才算账，所以只有已经在应付里的赎回才去读币安的提现设置。

/** 2030-01-01 美东零点（plan 2.9"到期"）。 */
export const EXPIRY_AT = new Date("2030-01-01T05:00:00.000Z");

export async function runRedemptions(ctx: JobContext): Promise<JobResult> {
  const details: Record<string, string | number | Record<string, string>> = {};
  const issues: Record<string, string> = {};
  details.verified = await verifyPending(ctx);
  details.settled = await settlePayable(ctx, issues);
  details.toPayable = await finishSold(ctx, issues);
  details.ended = await endFollow(ctx);
  details.passive = await ctx.db((db) => passiveTriggers(db, ctx));
  details.processed = await eachRedemption(ctx, "pending", processOne, issues);
  if (Object.keys(issues).length > 0) details.issues = issues;
  return { status: "ok", details };
}

/**
 * 审查 F2、F4 同类：写钱的每条赎回各用一个事务。账本拒绝（RetryLater）时这一条整笔回滚、状态不动，下一轮再试，
 * 简短原因写进任务记录（details.issues），不拖住别的赎回。
 */
async function eachRedemption(ctx: JobContext, status: "pending" | "selling", fn: (db: Queryable, ctx: JobContext, id: string) => Promise<boolean>, issues: Record<string, string>): Promise<number> {
  const ids = await ctx.db(
    async (db) => (await db.query<{ id: string }>("select id::text as id from redemptions where scope = $1 and verify_status = 'verified' and exec_status = $2 order by submitted_at, id", [ctx.scope, status])).rows.map((r) => r.id),
    { readOnly: true },
  );
  let n = 0;
  for (const id of ids) {
    try {
      if (await ctx.db((db) => fn(db, ctx, id))) n++;
    } catch (error) {
      if (!(error instanceof RetryLater)) throw error;
      issues[`redemption:${id}`] = error.reason;
    }
  }
  return n;
}

async function toPayable(db: Queryable, m: Parameters<typeof moveToPayable>[1]): Promise<void> {
  try {
    await moveToPayable(db, m);
  } catch (error) {
    if (error instanceof LedgerRejected) throw new RetryLater(`ledger-${error.code}`);
    throw error;
  }
}

/**
 * 审查 F4："同一笔来款只进赎回或退款其中一条路径"。赎回拨走他可用里的现金时，把他名下还没算进本金快照、也没退款的已入账充值记录
 * 记为 redeemed:<赎回编号>（follow_deposits.reason），follow.lock 的冻结与迟到退款都跳过这样的款；算账时这些款的入账金额算作本金。
 * "算进快照"的判断和 follow.lock 同一口径（第一个已冻结版本的截止、冻结时刻，在 SQL 里比）。
 */
async function absorbDeposits(db: Queryable, scope: string, holder: string, redemptionId: string): Promise<void> {
  await db.query(
    `update follow_deposits d set reason = $3
      where d.scope = $1 and d.follower_id::text = $2 and d.status = 'credited' and (d.reason is null or d.reason = 'late-arrival')
        and (d.reason = 'late-arrival' or not exists (
          select 1 from follow_claims c
            join lateral (select closed_at, frozen_at from follow_locks where scope = d.scope and state = 'frozen' order by version limit 1) l on true
           where c.scope = d.scope and c.id = d.claim_id and c.status = 'moved_in' and c.block_time < l.closed_at
             and (d.credited_at is null or d.credited_at <= l.frozen_at)))`,
    [scope, holder, `redeemed:${redemptionId}`],
  );
}

/** 他还没付完的退款（钱在他的"赎回应付"里、付款单还没核销）：算赎回所得时要扣掉，免得同一笔款既退款又当赎回所得付出去。 */
async function refundOutstanding(db: Queryable, scope: string, holder: string): Promise<Decimal> {
  const r = (await db.query<{ total: string }>(
    `select coalesce(sum(amount), 0)::text as total from payouts
      where scope = $1 and follower_id::text = $2 and redemption_id is null and refund_deposit_id is not null
        and (status in ('pending', 'awaiting_chain', 'frozen') or (status = 'mismatch' and mismatch_reason <> 'short'))`,
    [scope, holder],
  )).rows[0];
  return new Decimal(r?.total ?? "0");
}

// ── 1. runner 独立核验网页收下的赎回签名（plan 2.9"签名"：用登记的签名钱包地址，看保存下来的签名时间和提交时间，不看处理时间）──
async function verifyPending(ctx: JobContext): Promise<number> {
  const rows = await ctx.db(
    async (db) => (await db.query<Row>("select * from redemptions where scope = $1 and verify_status = 'pending' and exec_status = 'pending' order by submitted_at, id", [ctx.scope])).rows,
    { readOnly: true },
  );
  let n = 0;
  for (const r of rows) {
    const id = String(r.id);
    const verdict = await ctx.db(async (db) => {
      const follower = await followerById(db, ctx.scope, String(r.follower_id));
      if (!follower || follower.status !== "approved") return { ok: false as const, reason: "not-approved" };
      if (r.trigger_kind !== "self") return { ok: false as const, reason: "not-self" };
      const message = r.typed_message as RedeemMessage | null;
      if (!message || typeof r.signature !== "string" || r.chain_id === null) return { ok: false as const, reason: "missing-signature" };
      return checkRedeemSignature({
        scope: ctx.scope, chainId: Number(r.chain_id), message, signature: r.signature, submittedAt: new Date(String(r.submitted_at)), signer: follower.signerAddress,
        maxAgeSeconds: ctx.rules.follow.signatureMaxAgeSeconds,
      });
    }, { readOnly: true });
    await ctx.db(async (db) => {
      if (verdict.ok) {
        const u = await db.query("update redemptions set verify_status = 'verified' where scope = $1 and id = $2 and verify_status = 'pending'", [ctx.scope, id]);
        if ((u.rowCount ?? 0) === 1) {
          n++;
          await notifyOwner(db, ctx, JOB.redemptions, key("redemption", id), "redemption", { redemptionId: id, trigger: "self" });
        }
      } else {
        await db.query("update redemptions set verify_status = 'rejected', exec_status = 'stopped', reason = $3 where scope = $1 and id = $2 and verify_status = 'pending'", [ctx.scope, id, `signature-${verdict.reason}`]);
        await notifyOwner(db, ctx, JOB.redemptions, key("redemption-rejected", id), "redemption", { redemptionId: id, rejected: verdict.reason });
      }
    });
  }
  return n;
}

const holderRow = (ledger: HolderLedgerRow[], holder: string) => ledger.find((x) => x.holder === holder) ?? null;

// ── 2. 算账（plan 2.9"算账与付款"；docs/wiring.md W-33 赎回结算记录）──
// 所得 = 他名下转到"赎回应付"的全部（卖出所得、拨出的现金、零头折现）。本金取他最后一次在快照里的本金原值。分成、应付、结算记录由
// W-33 settleRedemptionLedger 在一个保存点里算好记下（零分成、亏损也记）；付款单由 follow.payouts 读这条记录生成。
// 提现费与精度从币安读（W-15 depositConfig），读不到就等下一轮。
async function settlePayable(ctx: JobContext, issues: Record<string, string>): Promise<number> {
  const rows = await ctx.db(async (db) => (await db.query<Row>("select id, follower_id from redemptions where scope = $1 and verify_status = 'verified' and exec_status = 'payable' order by submitted_at, id", [ctx.scope])).rows, { readOnly: true });
  if (rows.length === 0) return 0;
  const config = await readWithdrawConfig(ctx);
  let n = 0;
  for (const r of rows) {
    // 之前已经算过账、应付为零的：直接结束（审查 r2 F7），不用读提现设置。
    await ctx.db((db) => closeZeroPayable(db, ctx.scope, String(r.id)));
    const id = String(r.id);
    const follower = String(r.follower_id);
    let done = false;
    try {
      done = await ctx.db(async (db) => {
        if ((await redemptionSettlement(db, ctx.scope, id)).status !== "unsettled") return false;
        const target = await payoutTarget(db, ctx.scope, follower);
        if (!target || !config) return false;
        const net = networkFor(ctx.scope, target.chainId, config);
        if (!net || net.withdrawFee === null || net.withdrawMultiple === null) return false;
        await db.query("select 1 from holder_ledger where scope = $1 and holder = $2 for update", [ctx.scope, follower]);
        const ledger = holderRow(await readLedger(db, ctx.scope), follower);
        if (!ledger) return false;
        // 审查 F4：本金 = 他最后一次在快照里的本金原值 + 这次赎回拨走的、没进过快照的已入账充值（没冻结就赎回时只有后一项）。
        const basis = await lastLockWith(db, ctx.scope, follower);
        const absorbed = new Decimal((await db.query<{ total: string }>(
          "select coalesce(sum(credited_amount), 0)::text as total from follow_deposits where scope = $1 and follower_id::text = $2 and status = 'credited' and reason = $3",
          [ctx.scope, follower, `redeemed:${id}`],
        )).rows[0]?.total ?? "0");
        const principal = new Decimal(basis?.share.principal ?? "0").plus(absorbed);
        const lock = await currentLock(db, ctx.scope);
        // 零头折现（plan 2.9，W-33）在结算前、同一事务里：发起人按当天收盘价买下名下剩的股数，现金进他的赎回应付；结算失败一起回滚。
        const payable = new Decimal(ledger.shares).gt(0) ? await buyOddLot(db, ctx, { follower, redemptionId: id, shares: ledger.shares, lockVersion: lock?.version ?? null }) : ledger.payable;
        // 所得只算这次赎回的：他应付里还没付完的退款不算（同一笔款只走一条路径）。
        const proceeds = new Decimal(payable).minus(await refundOutstanding(db, ctx.scope, follower));
        if (proceeds.lt(0)) throw new RetryLater("payable-below-refunds");
        if (!basis && absorbed.lte(0)) {
          // 没进过快照、也没拨走任何充值：他名下的钱都在退款路径上，这笔赎回没有可付的，结束它，不生成付款单。
          if (proceeds.lte(0)) {
            await db.query("update redemptions set exec_status = 'done', reason = 'nothing-to-redeem' where scope = $1 and id = $2 and exec_status = 'payable'", [ctx.scope, id]);
            return false;
          }
          throw new RetryLater("no-principal-basis");
        }
        try {
          const res = await settleRedemptionLedger(db, {
            scope: ctx.scope, follower, redemptionId: id, proceeds: proceeds.toFixed(6), principal: principal.toFixed(6), withdrawFee: net.withdrawFee, withdrawMultiple: net.withdrawMultiple,
            lockVersion: lock?.version ?? null, producedBy: JOB.redemptions, at: ctx.now,
          });
          // 审查 F7：按哪条链、哪个地址算的费用和精度，同一事务里记下来，出单复用。
          if (res.applied) await db.query("update redemptions set reason = $3 where scope = $1 and id = $2 and exec_status = 'payable'", [ctx.scope, id, pinTarget(target)]);
          await closeZeroPayable(db, ctx.scope, id);
          return res.applied;
        } catch (error) {
          if (error instanceof LedgerRejected) throw new RetryLater(`ledger-${error.code}`);
          throw error;
        }
      });
    } catch (error) {
      if (!(error instanceof RetryLater)) throw error;
      issues[`redemption:${id}`] = error.reason;
    }
    if (done) n++;
  }
  return n;
}

/**
 * 算完账应付为零（提现费或链上精度吃掉了全部所得，审查 r2 F7）：不会有付款单，赎回到此结束。
 * 费用与付不出去的余额照旧留在账本和结算记录里可查。
 */
async function closeZeroPayable(db: Queryable, scope: string, redemptionId: string): Promise<void> {
  const s = await redemptionSettlement(db, scope, redemptionId);
  if (s.status !== "settled" || new Decimal(s.payable).gt(0)) return;
  await db.query("update redemptions set exec_status = 'done', reason = 'nothing-to-pay' where scope = $1 and id = $2 and exec_status = 'payable'", [scope, redemptionId]);
}

/** 用当天（美东）的收盘价折现零头，返回过账后的赎回应付。当天读数还没有或不可用就等下一轮。 */
async function buyOddLot(db: Queryable, ctx: JobContext, m: { follower: string; redemptionId: string; shares: string; lockVersion: number | null }): Promise<string> {
  const today = DateTime.fromJSDate(ctx.now).setZone("America/New_York").toISODate();
  const reading = await latestReading(db, ctx.scope, today ?? undefined);
  if (!("closePrimary" in reading) || reading.closePrimary === null || reading.tradingDay !== today) throw new RetryLater("odd-lot-waiting-close");
  try {
    await settleOddLot(db, { scope: ctx.scope, ...m, closePrice: reading.closePrimary, tradingDay: reading.tradingDay, producedBy: JOB.redemptions });
  } catch (error) {
    if (error instanceof LedgerRejected) throw new RetryLater(`ledger-${error.code}`);
    throw error;
  }
  return holderRow(await readLedger(db, ctx.scope), m.follower)?.payable ?? "0";
}

/** 币安的最小下单量；读不到返回 null（这时只按股数步长判零头）。 */
async function minOrderQty(ctx: JobContext): Promise<string | null> {
  try {
    const r = await ctx.adapters.exchange.rules();
    return r.ok && r.value ? r.value.minQty : null;
  } catch {
    return null;
  }
}

/**
 * 名下剩下的股数还能不能卖（plan 2.9"取整剩下、或低于币安最小下单量的零头"）：不足一个股数步长，或低于币安最小下单量，就是零头。
 * 只有确实剩着不少于一个步长时才去问币安。
 */
async function unsellable(ctx: JobContext, shares: Decimal): Promise<boolean> {
  if (shares.lt(ctx.rules.money.defaultShareStep)) return true;
  const min = await minOrderQty(ctx);
  return min !== null && shares.lt(min);
}

// ── 3. 卖完转应付：名下只剩零头或为 0、卖单都到了终态、卖出所得都已到账，把还留在可用里的钱转为"赎回应付"；零头在算账时折现 ──
async function finishSold(ctx: JobContext, issues: Record<string, string>): Promise<number> {
  const held = await ctx.db(async (db) => {
    const ledger = await readLedger(db, ctx.scope);
    const rows = (await db.query<{ id: string; follower_id: string }>(
      "select id::text as id, follower_id::text as follower_id from redemptions where scope = $1 and verify_status = 'verified' and exec_status = 'selling'", [ctx.scope],
    )).rows;
    return rows.map((r) => ({ id: r.id, shares: new Decimal(holderRow(ledger, r.follower_id)?.shares ?? "0") }));
  }, { readOnly: true });
  // 最小下单量在写事务之外读；写事务里再核对股数没有超过这次判过的数。
  const sellable = new Map<string, Decimal>();
  for (const h of held) if (h.shares.eq(0) || (await unsellable(ctx, h.shares))) sellable.set(h.id, h.shares);
  return eachRedemption(ctx, "selling", (db, c, id) => finishOne(db, c, id, sellable.get(id) ?? new Decimal(0)), issues);
}

async function finishOne(db: Queryable, ctx: JobContext, id: string, oddLot: Decimal): Promise<boolean> {
  const r = (await db.query<Row>("select id, follower_id from redemptions where scope = $1 and id = $2 and verify_status = 'verified' and exec_status = 'selling' for update", [ctx.scope, id])).rows[0];
  if (!r) return false;
  const holder = String(r.follower_id);
  await db.query("select 1 from holder_ledger where scope = $1 and holder = $2 for update", [ctx.scope, holder]);
  const row = holderRow(await readLedger(db, ctx.scope), holder);
  if (!row || new Decimal(row.shares).gt(oddLot)) return false;
  // 审查 r3 F1：买单还占着他的预留时，成交或释放的股数、现金都还属于这次赎回，落定了再转应付。
  if (new Decimal(row.reserved).gt(0)) return false;
  if ((await redemptionSellState(db, ctx.scope, id)).status === "open") return false;
  // 成交了、股数扣了，但钱还没交割到账：等到账再算账（plan 2.8"未到账"）。
  if ((await pendingSaleProceeds(db, ctx.scope)).some((s) => s.holder === holder)) return false;
  const lock = await currentLock(db, ctx.scope);
  if (new Decimal(row.available).gt(0)) {
    await absorbDeposits(db, ctx.scope, holder, id);
    await toPayable(db, { scope: ctx.scope, holder, ref: `redeem-proceeds:${id}`, reason: "赎回卖完：卖出所得转为赎回应付", lockVersion: lock?.version ?? null, producedBy: JOB.redemptions, amount: new Decimal(row.available).toFixed(6) });
  }
  await db.query("update redemptions set exec_status = 'payable' where scope = $1 and id = $2 and exec_status = 'selling'", [ctx.scope, id]);
  return true;
}

// ── 4. 结束跟投（plan 2.9 表里"结束跟投"，Q9）：已核验的指令对全部跟投人生效，同一事务里把锁定状态改为不再开放 ──
// 已冻结的快照保持"已冻结"：赎回卖出要按它分摊（W-26）；开放或已截止的改为"已结束"。
async function endFollow(ctx: JobContext): Promise<number> {
  const cmds = await ctx.db((db) => verifiedCommands(db, ctx.scope, ctx.now, ["end-follow"]), { readOnly: true });
  let n = 0;
  for (const cmd of cmds) {
    n += await ctx.db(async (db) => {
      // 改锁定状态前先取跟投门禁的排他锁，和网页登记串行（docs/wiring.md"跟投登记门禁"）。
      await lockFollowGate(db, ctx.scope);
      const lock = await currentLock(db, ctx.scope, true);
      // closed_at 同时固定结束时刻（已截止的保留截止时间），来款扫描的期限从它起算。
      if (lock && (lock.state === "open" || lock.state === "closed")) await db.query("update follow_locks set state = 'ended', closed_at = coalesce(closed_at, $4), produced_by = $3 where scope = $1 and id = $2", [ctx.scope, lock.id, JOB.redemptions, ctx.now.toISOString()]);
      const created = await createPassive(db, ctx, "end_follow");
      await markCommandExecuted(db, { scope: ctx.scope, commandId: cmd.id, status: "done", at: ctx.now });
      return created;
    });
  }
  return n;
}

/** 还有权益的跟投人：账本里有可用、预留、应付或股数。 */
async function holdersWithEquity(db: Queryable, scope: string): Promise<Array<{ id: string; shares: Decimal }>> {
  const followers = (await db.query<{ id: string }>("select id from followers where scope = $1 order by approved_at, id", [scope])).rows.map((r) => String(r.id));
  const ledger = await readLedger(db, scope);
  const out: Array<{ id: string; shares: Decimal }> = [];
  for (const id of followers) {
    const row = holderRow(ledger, id);
    if (!row) continue;
    const equity = new Decimal(row.available).plus(row.reserved).plus(row.shares);
    if (equity.gt(0)) out.push({ id, shares: new Decimal(row.shares) });
  }
  return out;
}

async function hasOpenRedemption(db: Queryable, scope: string, followerId: string): Promise<boolean> {
  return (await db.query("select 1 from redemptions where scope = $1 and follower_id = $2 and exec_status in ('pending', 'selling', 'payable')", [scope, followerId])).rows.length > 0;
}

async function insertPassive(db: Queryable, ctx: JobContext, followerId: string, trigger: "cleared" | "expiry" | "end_follow"): Promise<boolean> {
  // 每位跟投人同一时间只有一条处理中的赎回（唯一索引 redemptions_one_open）：已有一条时被动触发直接跳过。
  if (await hasOpenRedemption(db, ctx.scope, followerId)) return false;
  const r = await db.query(
    `insert into redemptions (scope, produced_by, created_at, follower_id, trigger_kind, submitted_at, verify_status, exec_status)
     values ($1, $2, $3, $4, $5, $3, 'verified', 'pending') on conflict do nothing returning id`,
    [ctx.scope, JOB.redemptions, ctx.now.toISOString(), followerId, trigger],
  );
  const id = r.rows[0] ? String((r.rows[0] as Row).id) : null;
  if (id) await notifyOwner(db, ctx, JOB.redemptions, key("redemption", id), "redemption", { redemptionId: id, trigger });
  return id !== null;
}

async function createPassive(db: Queryable, ctx: JobContext, trigger: "expiry" | "end_follow"): Promise<number> {
  let n = 0;
  for (const h of await holdersWithEquity(db, ctx.scope)) if (await insertPassive(db, ctx, h.id, trigger)) n++;
  return n;
}

// ── 5. 被动赎回：已清仓（名下股数为 0，且锁定后已经买过）、到期（2030-01-01 美东零点起）──
async function passiveTriggers(db: Queryable, ctx: JobContext): Promise<number> {
  const lock = await currentLock(db, ctx.scope);
  if (!lock || lock.state !== "frozen") {
    // 没有冻结的快照：没投出去过，谈不上"已清仓"；到期照样赎回。
    return ctx.now.getTime() >= EXPIRY_AT.getTime() ? createPassive(db, ctx, "expiry") : 0;
  }
  if (ctx.now.getTime() >= EXPIRY_AT.getTime()) return createPassive(db, ctx, "expiry");
  let n = 0;
  for (const h of await holdersWithEquity(db, ctx.scope)) {
    if (h.shares.gt(0)) continue;
    // "锁定后已经买过"（W-28 holderBoughtAfterLock）。
    if ((await holderBoughtAfterLock(db, ctx.scope, h.id)) && (await insertPassive(db, ctx, h.id, "cleared"))) n++;
  }
  return n;
}

// ── 6. 处理已核验的赎回（plan 2.9"赎回"处理第一句）：没投出去的现金经持有人账本转为"赎回应付"，写一个不含他的新快照版本，
// 之后各档按剩余的锁定总本金重算（trading 经 W-26 读当前快照）；名下还有股数的交给 trading.redeem-sell，没有的直接转应付。──
// 审查 F4：拨现的同一事务里把没进快照的已入账充值记为被这次赎回拨走（absorbDeposits），冻结与退款不再用它们。
async function processOne(db: Queryable, ctx: JobContext, id: string): Promise<boolean> {
  const r = (await db.query<Row>("select id, follower_id from redemptions where scope = $1 and id = $2 and verify_status = 'verified' and exec_status = 'pending' for update", [ctx.scope, id])).rows[0];
  if (!r) return false;
  const holder = String(r.follower_id);
  const lock = await currentLock(db, ctx.scope, true);
  let version = lock?.version ?? null;
  if (lock && lock.state === "frozen" && lock.shares.some((s) => s.holder === holder)) {
    const rest = lock.shares.filter((s) => s.holder !== holder);
    const total = rest.reduce((acc, s) => acc.plus(s.principal), new Decimal(0));
    const shares = rest.map((s) => shareRow(s.holder, new Decimal(s.principal), total));
    const owner = rest.find((s) => s.holder === "owner");
    version = await writeLockVersion(db, ctx.scope, JOB.redemptions, lock, {
      state: "frozen", ownerPrincipal: owner ? new Decimal(owner.principal).toFixed(6) : lock.ownerPrincipal, totalPrincipal: total.toFixed(6), shares, at: ctx.now,
    });
  }
  await db.query("select 1 from holder_ledger where scope = $1 and holder = $2 for update", [ctx.scope, holder]);
  await db.query("select 1 from follow_deposits where scope = $1 and follower_id::text = $2 for update", [ctx.scope, holder]);
  await absorbDeposits(db, ctx.scope, holder, id);
  const row = holderRow(await readLedger(db, ctx.scope), holder);
  if (row && new Decimal(row.available).gt(0)) {
    await toPayable(db, { scope: ctx.scope, holder, ref: `redeem-cash:${id}`, reason: "赎回：没投出去的现金转为赎回应付", lockVersion: version, producedBy: JOB.redemptions, amount: new Decimal(row.available).toFixed(6) });
  }
  // 名下还有股数、还有买单预留（审查 r3 F1）或卖出所得没到账的，留在"处理中"，由 finishOne 在全部落定后转应付。
  const selling = !!row && (new Decimal(row.shares).gt(0) || new Decimal(row.reserved).gt(0) || (await pendingSaleProceeds(db, ctx.scope)).some((s) => s.holder === holder));
  await db.query("update redemptions set exec_status = $3, reason = null where scope = $1 and id = $2 and exec_status = 'pending'", [ctx.scope, id, selling ? "selling" : "payable"]);
  return true;
}
