import Decimal from "decimal.js";
import { verifiedCommands, markCommandExecuted } from "@/lib/contracts/command";
import type { Queryable } from "@/lib/db/types";
import type { RedeemMessage } from "@/lib/follow/eip712";
import { holderBoughtAfterLock, redemptionSellState } from "@/lib/contracts/follow";
import { moveToPayable, pendingSaleProceeds, readLedger, redemptionSettlement, settleRedemptionLedger, type HolderLedgerRow } from "@/lib/ledger/holder-ledger";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { networkFor, payoutTarget, readWithdrawConfig } from "./payout-target";
import { checkRedeemSignature } from "./redeem-sign";
import { currentLock, followerById, JOB, key, lastLockWith, notifyOwner, shareRow, writeLockVersion, type Row } from "./store";

// follow.redemptions（plan 2.9"赎回""算账与付款"，docs/wiring.md"任务名"）：赎回核验、结束跟投、被动赎回、拨现、卖完转应付、算账。
// 卖出本身归 trading（trading.redeem-sell 经 W-27 pendingRedemptions 读已核验、处理中的赎回）；付款单归 follow.payouts。
// 一轮里的顺序：先核验网页收下的签名 → 已到"应付"的算账 → 卖完的转应付 → 结束跟投与被动赎回 → 处理新核验的赎回（拨现、写新快照）。
// 新转为应付的下一轮才算账，所以只有已经在应付里的赎回才去读币安的提现设置。

/** 2030-01-01 美东零点（plan 2.9"到期"）。 */
export const EXPIRY_AT = new Date("2030-01-01T05:00:00.000Z");

export async function runRedemptions(ctx: JobContext): Promise<JobResult> {
  const details: Record<string, string | number> = {};
  details.verified = await verifyPending(ctx);
  details.settled = await settlePayable(ctx);
  details.toPayable = await ctx.db((db) => finishSelling(db, ctx));
  details.ended = await endFollow(ctx);
  details.passive = await ctx.db((db) => passiveTriggers(db, ctx));
  details.processed = await ctx.db((db) => processVerified(db, ctx));
  return { status: "ok", details };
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
async function settlePayable(ctx: JobContext): Promise<number> {
  const rows = await ctx.db(async (db) => (await db.query<Row>("select id, follower_id from redemptions where scope = $1 and verify_status = 'verified' and exec_status = 'payable' order by submitted_at, id", [ctx.scope])).rows, { readOnly: true });
  if (rows.length === 0) return 0;
  const config = await readWithdrawConfig(ctx);
  let n = 0;
  for (const r of rows) {
    const id = String(r.id);
    const follower = String(r.follower_id);
    const done = await ctx.db(async (db) => {
      if ((await redemptionSettlement(db, ctx.scope, id)).status !== "unsettled") return false;
      const target = await payoutTarget(db, ctx.scope, follower);
      if (!target || !config) return false;
      const net = networkFor(ctx.scope, target.chainId, config);
      if (!net || net.withdrawFee === null || net.withdrawMultiple === null) return false;
      const ledger = holderRow(await readLedger(db, ctx.scope), follower);
      const basis = await lastLockWith(db, ctx.scope, follower);
      if (!ledger || !basis) return false;
      const lock = await currentLock(db, ctx.scope);
      const res = await settleRedemptionLedger(db, {
        scope: ctx.scope, follower, redemptionId: id, proceeds: ledger.payable, principal: basis.share.principal, withdrawFee: net.withdrawFee, withdrawMultiple: net.withdrawMultiple,
        lockVersion: lock?.version ?? null, producedBy: JOB.redemptions, at: ctx.now,
      });
      return res.applied;
    });
    if (done) n++;
  }
  return n;
}

// ── 3. 卖完转应付：名下股数为 0、卖单都到了终态、卖出所得都已到账，把还留在可用里的钱转为"赎回应付" ──
async function finishSelling(db: Queryable, ctx: JobContext): Promise<number> {
  const rows = (await db.query<Row>("select id, follower_id from redemptions where scope = $1 and verify_status = 'verified' and exec_status = 'selling' order by submitted_at, id for update", [ctx.scope])).rows;
  let n = 0;
  const ledger = await readLedger(db, ctx.scope);
  const unsettledSales = await pendingSaleProceeds(db, ctx.scope);
  for (const r of rows) {
    const id = String(r.id);
    const holder = String(r.follower_id);
    const row = holderRow(ledger, holder);
    if (!row || new Decimal(row.shares).gt(0)) continue;
    if ((await redemptionSellState(db, ctx.scope, id)).status === "open") continue;
    // 成交了、股数扣了，但钱还没交割到账：等到账再算账（plan 2.8"未到账"）。
    if (unsettledSales.some((s) => s.holder === holder)) continue;
    const lock = await currentLock(db, ctx.scope);
    if (new Decimal(row.available).gt(0)) {
      await moveToPayable(db, { scope: ctx.scope, holder, ref: `redeem-proceeds:${id}`, reason: "赎回卖完：卖出所得转为赎回应付", lockVersion: lock?.version ?? null, producedBy: JOB.redemptions, amount: new Decimal(row.available).toFixed(6) });
    }
    await db.query("update redemptions set exec_status = 'payable' where scope = $1 and id = $2 and exec_status = 'selling'", [ctx.scope, id]);
    n++;
  }
  return n;
}

// ── 4. 结束跟投（plan 2.9 表里"结束跟投"，Q9）：已核验的指令对全部跟投人生效，同一事务里把锁定状态改为不再开放 ──
// 已冻结的快照保持"已冻结"：赎回卖出要按它分摊（W-26）；开放或已截止的改为"已结束"。
async function endFollow(ctx: JobContext): Promise<number> {
  const cmds = await ctx.db((db) => verifiedCommands(db, ctx.scope, ctx.now, ["end-follow"]), { readOnly: true });
  let n = 0;
  for (const cmd of cmds) {
    n += await ctx.db(async (db) => {
      const lock = await currentLock(db, ctx.scope, true);
      if (lock && (lock.state === "open" || lock.state === "closed")) await db.query("update follow_locks set state = 'ended', produced_by = $3 where scope = $1 and id = $2", [ctx.scope, lock.id, JOB.redemptions]);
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
async function processVerified(db: Queryable, ctx: JobContext): Promise<number> {
  const rows = (await db.query<Row>("select id, follower_id from redemptions where scope = $1 and verify_status = 'verified' and exec_status = 'pending' order by submitted_at, id for update", [ctx.scope])).rows;
  let n = 0;
  for (const r of rows) {
    const id = String(r.id);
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
    const row = holderRow(await readLedger(db, ctx.scope), holder);
    if (row && new Decimal(row.available).gt(0)) {
      await moveToPayable(db, { scope: ctx.scope, holder, ref: `redeem-cash:${id}`, reason: "赎回：没投出去的现金转为赎回应付", lockVersion: version, producedBy: JOB.redemptions, amount: new Decimal(row.available).toFixed(6) });
    }
    const selling = !!row && new Decimal(row.shares).gt(0);
    await db.query("update redemptions set exec_status = $3, reason = null where scope = $1 and id = $2 and exec_status = 'pending'", [ctx.scope, id, selling ? "selling" : "payable"]);
    n++;
  }
  return n;
}
