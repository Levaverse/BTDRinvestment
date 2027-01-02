import Decimal from "decimal.js";
import { getAddress, isAddress } from "viem";
import { judgePayoutDetail } from "@/lib/adapters/chain/parse";
import type { TxLookup } from "@/lib/adapters/chain";
import { withdrawReadiness } from "@/lib/adapters/exchange/parse";
import { markCommandExecuted, verifiedCommands, type Command } from "@/lib/contracts/command";
import { iso } from "@/lib/contracts/common";
import type { Queryable } from "@/lib/db/types";
import { LedgerRejected, PAYOUT_FEE_BEARER, payOutForPayoutSheet, redemptionSettlement, type PayoutSheetKind } from "@/lib/ledger/holder-ledger";
import { receiveConfigFor } from "@/lib/policy/receive";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { networkFor, payoutTarget, pinnedTarget, readBalances, readWithdrawConfig } from "./payout-target";
import { isUuid, JOB, key, notifyOwner, parseFreezeKey, RetryLater, type Row } from "./store";

// follow.payouts（plan 2.9"算账与付款"，docs/wiring.md W-29 契约补充）：付款单生成与链上核对。
// 付款单生成后不能修改；要改就作废旧版本、生成新版本（follow.commands 的"登记新收款地址"）。

export async function runPayouts(ctx: JobContext): Promise<JobResult> {
  const generated = await generate(ctx);
  const verified = await verifyProofs(ctx);
  // 冻结放在核对凭证之后：钱可能已经按旧地址转出去的单，先让凭证核销。
  const frozen = await applyFreezes(ctx);
  return { status: "ok", details: { generated, verified, ...(frozen.length ? { frozen } : {}) } };
}

// ── 生成付款单：卖出款交割、能提现之后（W-15 withdrawReadiness 两个条件分别判断）──
async function generate(ctx: JobContext): Promise<Record<string, string>> {
  const rows = await ctx.db(
    async (db) => (await db.query<Row>(
      `select r.id, r.follower_id, r.reason from redemptions r
        where r.scope = $1 and r.verify_status = 'verified' and r.exec_status = 'payable'
          and not exists (select 1 from payouts p where p.scope = r.scope and p.redemption_id = r.id and p.kind = 'redemption')
        order by r.submitted_at, r.id`,
      [ctx.scope],
    )).rows,
    { readOnly: true },
  );
  const out: Record<string, string> = {};
  if (rows.length === 0) return out;
  const config = await readWithdrawConfig(ctx);
  const balances = config ? await readBalances(ctx) : null;
  for (const r of rows) {
    const id = String(r.id);
    const follower = String(r.follower_id);
    out[id] = await ctx.db(async (db) => {
      // 审查 F7：用结算时定下的目标；结算之后新登记的链不改它。
      const pinned = pinnedTarget(ctx.scope, r.reason);
      const target = pinned === undefined ? await payoutTarget(db, ctx.scope, follower) : pinned;
      if (!target) return "no-payout-address";
      if (!config) return "withdraw-config-unavailable";
      const net = networkFor(ctx.scope, target.chainId, config);
      if (!net || net.withdrawFee === null || net.withdrawMultiple === null) return "network-unreadable";
      const settlement = await redemptionSettlement(db, ctx.scope, id);
      if (settlement.status !== "settled") return "not-settled-yet";
      const amount = settlement.payable;
      if (new Decimal(amount).lte(0)) return "nothing-to-pay";
      const ready = withdrawReadiness({ balances, network: net, amount });
      if (!ready.ready) return ready.reason;
      const inserted = await db.query(
        `insert into payouts (scope, produced_by, created_at, version, follower_id, redemption_id, payout_address, chain_id, usdc_contract, amount, status, kind)
         values ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9, 'pending', 'redemption') on conflict do nothing returning id`,
        [ctx.scope, JOB.payouts, ctx.now.toISOString(), follower, id, getAddress(target.payoutAddress).toLowerCase(), target.chainId, getAddress(target.usdc), amount],
      );
      const payoutId = inserted.rows[0] ? String((inserted.rows[0] as Row).id) : null;
      if (!payoutId) return "exists";
      await notifyOwner(db, ctx, JOB.payouts, key("payable-ready", payoutId), "payable-ready", { payoutId, amount, chainId: target.chainId });
      return "generated";
    });
  }
  return out;
}

// ── 跟投人的冻结请求（plan 2.9"例外"：换收款地址时付款单先冻结）──
// 网页角色改不了 live 的付款单（网页只写指令），所以冻结接口只写一行一次性请求（redeem_nonces，行级权限绑定跟投人本人），这里执行：
// 编号里带付款单版本，只冻结还是这个版本、是他本人、待付（或没核销的金额不符）、且没有在途付款凭证的单。重跑不重复。
async function applyFreezes(ctx: JobContext): Promise<string[]> {
  const requests = await ctx.db(
    async (db) => (await db.query<{ follower_id: string; nonce: string }>("select follower_id::text as follower_id, nonce from redeem_nonces where scope = $1 and nonce like 'freeze:%' order by used_at, id", [ctx.scope])).rows,
    { readOnly: true },
  );
  const out: string[] = [];
  for (const r of requests) {
    const parsed = parseFreezeKey(r.nonce);
    if (!parsed || parsed.followerId !== r.follower_id) continue;
    const done = await ctx.db(async (db) => {
      const proofs = await verifiedCommands(db, ctx.scope, ctx.now, ["payout-proof"]);
      if (proofs.some((c) => (typeof c.payload.payoutId === "string" ? c.payload.payoutId : c.target) === parsed.payoutId)) return false;
      const u = await db.query(
        `update payouts set status = 'frozen', mismatch_reason = null where scope = $1 and id = $2 and version = $3 and follower_id::text = $4
           and (status = 'pending' or (status = 'mismatch' and mismatch_reason <> 'short' and tx_hash is null))`,
        [ctx.scope, parsed.payoutId, parsed.version, parsed.followerId],
      );
      if ((u.rowCount ?? 0) !== 1) return false;
      await notifyOwner(db, ctx, JOB.payouts, key("payout-frozen", parsed.payoutId), "generic", { event: "follow-payout-frozen", payoutId: parsed.payoutId });
      return true;
    });
    if (done) out.push(parsed.payoutId);
  }
  return out;
}

// ── 付款凭证的链上核对（plan 2.9 Q8、follow:payout-verify）──
// 收款地址、链、币种对得上，金额正好等于应付，转账时间晚于付款单生成时间，交易编号没用过；一笔链上转账只能核销一张付款单。
// 判定用地基的 judgePayoutDetail：已付、多付、少付核销这笔转账（记交易编号）；少付另按差额生成补付单；其余"金额不符"不核销。
const APPLIED = ["awaiting_chain", "paid", "mismatch", "overpaid", "settled"];
// 能接新凭证的付款单（审查 F6）：待付、等待链上核对，以及没核销任何转账的"金额不符"（地址、链、币种不对，早于付款单，读不出）。
// 少付（short）已核销那笔转账、差额另有补付单，不再接凭证。旧的核对结果留在那条指令的执行记录和 payout-result 通知里。
const REPROOFABLE_SQL = "(status in ('pending', 'awaiting_chain') or (status = 'mismatch' and mismatch_reason <> 'short' and tx_hash is null))";
const reproofable = (p: Row): boolean =>
  ["pending", "awaiting_chain"].includes(String(p.status)) || (p.status === "mismatch" && p.mismatch_reason !== "short" && (p.tx_hash === null || p.tx_hash === undefined));
// 还欠着的付款单（审查 F5）：待付、等待链上核对、冻结，和没核销的"金额不符"。少付的单已核销实付部分，差额看它的补付单。
const OWED_SQL = "(status in ('pending', 'awaiting_chain', 'frozen') or (status = 'mismatch' and mismatch_reason <> 'short'))";

async function verifyProofs(ctx: JobContext): Promise<Record<string, string>> {
  const cmds = await ctx.db((db) => verifiedCommands(db, ctx.scope, ctx.now, ["payout-proof"]), { readOnly: true });
  const out: Record<string, string> = {};
  for (const cmd of cmds) out[cmd.id] = await verifyOne(ctx, cmd);
  return out;
}

/**
 * 指令记失败。带上付款单编号时（凭证确定不能用），同一事务把"等待链上核对"的单改回待付，控制台才肯收更正的凭证（审查 r2 F6）；
 * 原核验结果留在这条指令的执行记录里。
 */
async function failCommand(ctx: JobContext, cmd: Command, reason: string, reopenPayoutId?: string): Promise<string> {
  await ctx.db(async (db) => {
    await markCommandExecuted(db, { scope: ctx.scope, commandId: cmd.id, status: "failed", reason, at: ctx.now });
    if (reopenPayoutId) await db.query("update payouts set status = 'pending' where scope = $1 and id = $2 and status = 'awaiting_chain'", [ctx.scope, reopenPayoutId]);
  });
  return `failed:${reason}`;
}

async function lookupAnyChain(ctx: JobContext, chainId: number, usdc: string, txHash: string): Promise<{ ok: true; tx: TxLookup & { found: true } } | { ok: false; reason: string }> {
  const first = await ctx.adapters.chain.transferByHash({ chainId, txHash, usdc });
  if (!first.ok) return { ok: false, reason: `chain-${first.reason}` };
  if (first.value.found) return { ok: true, tx: first.value };
  // 这条链上没有：到别的配置的链上找，找到了就是"链不对"。
  for (const c of receiveConfigFor(ctx.scope).chains) {
    if (c.chainId === chainId) continue;
    const other = await ctx.adapters.chain.transferByHash({ chainId: c.chainId, txHash, usdc: c.usdc });
    if (other.ok && other.value.found) return { ok: true, tx: other.value };
  }
  return { ok: false, reason: "tx-not-found" };
}

async function verifyOne(ctx: JobContext, cmd: Command): Promise<string> {
  const payoutId = typeof cmd.payload.payoutId === "string" ? cmd.payload.payoutId : cmd.target;
  const txHash = typeof cmd.payload.txHash === "string" ? cmd.payload.txHash.trim() : "";
  if (!isUuid(payoutId) || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) return failCommand(ctx, cmd, "bad-payload");
  const p = await ctx.db(async (db) => (await db.query<Row>("select * from payouts where scope = $1 and id = $2", [ctx.scope, payoutId])).rows[0], { readOnly: true });
  if (!p) return failCommand(ctx, cmd, "no-payout");
  if (!reproofable(p)) return failCommand(ctx, cmd, `payout-${String(p.status)}`);
  const chainId = Number(p.chain_id);
  const used = await ctx.db(
    async (db) => (await db.query("select 1 from payouts where scope = $1 and chain_id = $2 and lower(tx_hash) = lower($3) and id <> $4 and status = any($5::text[])", [ctx.scope, chainId, txHash, payoutId, APPLIED])).rows.length > 0,
    { readOnly: true },
  );
  if (used) return failCommand(ctx, cmd, "tx-already-used", payoutId);
  const found = await lookupAnyChain(ctx, chainId, String(p.usdc_contract), txHash);
  if (!found.ok || !found.tx.finalized) {
    // 查不到、没最终确认：等下一轮，付款单显示"等待链上核对"。
    await ctx.db((db) => db.query("update payouts set status = 'awaiting_chain' where scope = $1 and id = $2 and status = 'pending'", [ctx.scope, payoutId]));
    return `wait:${found.ok ? "not-finalized" : found.reason}`;
  }
  const tx = found.tx;
  if (!tx.success) return failCommand(ctx, cmd, "tx-failed", payoutId);
  // 提现费由发起人承担的单（退款单、补付单），过账要带这条链这次的实际提现费（W-15）；读不到就等下一轮，状态与账本一起提交。
  let actualWithdrawFee = "0";
  if (PAYOUT_FEE_BEARER[String(p.kind) as PayoutSheetKind] === "owner" && inLedger(p)) {
    const config = await readWithdrawConfig(ctx);
    const fee = config ? networkFor(ctx.scope, chainId, config)?.withdrawFee ?? null : null;
    if (fee === null) {
      await ctx.db((db) => db.query("update payouts set status = 'awaiting_chain' where scope = $1 and id = $2 and status = 'pending'", [ctx.scope, payoutId]));
      return "wait:withdraw-config-unavailable";
    }
    actualWithdrawFee = new Decimal(fee).toFixed(6);
  }
  const to = getAddress(String(p.payout_address));
  const usdcLogs = tx.transfers.filter((l) => l.isUsdc);
  const log = usdcLogs.find((l) => isAddress(l.to) && getAddress(l.to) === to) ?? usdcLogs[0] ?? tx.transfers[0];
  if (!log) return failCommand(ctx, cmd, "no-transfer-in-tx", payoutId);
  const judged = judgePayoutDetail(
    { to, chainId, usdc: String(p.usdc_contract), amount: new Decimal(String(p.amount)).toFixed(), createdAt: iso(p.created_at) ?? "" },
    { to: log.to, chainId: tx.chainId, usdc: log.contract, value: log.value ?? "0", blockTime: tx.blockTime },
  );
  try {
    return await ctx.db(async (db) => {
      // 并发时由唯一索引 payouts_tx_applied_once 挡下；这里在同一事务里再核一次。
      if (judged.applies) {
        const again = (await db.query("select 1 from payouts where scope = $1 and chain_id = $2 and lower(tx_hash) = lower($3) and id <> $4 and status = any($5::text[])", [ctx.scope, chainId, txHash, payoutId, APPLIED])).rows.length > 0;
        if (again) {
          await markCommandExecuted(db, { scope: ctx.scope, commandId: cmd.id, status: "failed", reason: "tx-already-used", at: ctx.now });
          return "failed:tx-already-used";
        }
      }
      const status = judged.verdict;
      const updated = await db.query(
        `update payouts set status = $3, mismatch_reason = $4, tx_hash = $5 where scope = $1 and id = $2 and ${REPROOFABLE_SQL}`,
        [ctx.scope, payoutId, status, status === "mismatch" ? judged.reason : null, judged.applies ? txHash : null],
      );
      if ((updated.rowCount ?? 0) !== 1) {
        await markCommandExecuted(db, { scope: ctx.scope, commandId: cmd.id, status: "failed", reason: "payout-changed", at: ctx.now });
        return "failed:payout-changed";
      }
      // 审查 F2：账本拒绝过账时抛 RetryLater，付款单状态、交易编号、补付单、指令结果都随事务回滚，下一轮重试。
      if (judged.applies) await postToLedger(db, ctx, p, txHash, log.value ?? "0", actualWithdrawFee);
      if (judged.verdict === "mismatch" && judged.reason === "short" && judged.topup) {
        // 审查 F5：补付单按同一笔赎回（或退款）往上编版本，连续少付也能再生成下一张，不撞 payouts_one_current。
        const next = (await db.query<{ v: number }>(
          `select coalesce(max(version), 0) + 1 as v from payouts
            where scope = $1 and kind = 'topup' and coalesce(redemption_id, refund_deposit_id, refund_claim_id) = coalesce($2::uuid, $3::uuid, $4::uuid)`,
          [ctx.scope, p.redemption_id ?? null, p.refund_deposit_id ?? null, p.refund_claim_id ?? null],
        )).rows[0]?.v ?? 1;
        await db.query(
          `insert into payouts (scope, produced_by, created_at, version, previous_id, follower_id, redemption_id, refund_deposit_id, refund_claim_id, payout_address, chain_id, usdc_contract, amount, status, kind)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending', 'topup')`,
          [ctx.scope, JOB.payouts, ctx.now.toISOString(), Number(next), payoutId, p.follower_id ?? null, p.redemption_id ?? null, p.refund_deposit_id ?? null, p.refund_claim_id ?? null, String(p.payout_address), chainId, String(p.usdc_contract), new Decimal(judged.topup).toFixed(6)],
        );
      }
      if (judged.applies && p.redemption_id) {
        // 审查 F5：按这笔赎回的付款单链判断完结——没有还欠着的单（少付的原单由它的补付单接着欠）才改为已付。
        const owed = (await db.query(`select 1 from payouts where scope = $1 and redemption_id = $2 and ${OWED_SQL}`, [ctx.scope, p.redemption_id])).rows.length > 0;
        if (!owed) await db.query("update redemptions set exec_status = 'paid' where scope = $1 and id = $2 and exec_status = 'payable'", [ctx.scope, p.redemption_id]);
      }
      await notifyOwner(db, ctx, JOB.payouts, key("payout-result", payoutId, cmd.id), "payout-result", { payoutId, verdict: status, reason: judged.reason, ...(p.status === "mismatch" ? { previous: `mismatch:${String(p.mismatch_reason)}` } : {}) });
      await markCommandExecuted(db, { scope: ctx.scope, commandId: cmd.id, status: "done", at: ctx.now });
      return status === "mismatch" ? `mismatch:${judged.reason ?? ""}` : status;
    });
  } catch (error) {
    if (!(error instanceof RetryLater)) throw error;
    // 整笔已回滚：另起一个事务只写一条给发起人的通知（事件键按付款单与指令，重试不重复），指令留在待执行，下一轮再核。
    await ctx.db((db) => notifyOwner(db, ctx, JOB.payouts, key("payout-ledger-rejected", payoutId, cmd.id), "payout-result", { payoutId, verdict: "ledger-rejected", reason: error.reason }));
    return `retry:${error.reason}`;
  }
}

/**
 * 这张单的钱是不是记在跟投人账本的"赎回应付"里（审查 r2 F2）：赎回单（含补付）是；退款单（含补付）只有钱转进过子账户、生成时转成应付的才是
 * （带 refund_deposit_id 和跟投人）。还在发起人钱包里的退款、指定不了归属的原路退款都不经账本，链上交易去重由付款单的 tx_hash 唯一索引兜住。
 */
const inLedger = (p: Row): boolean => !!p.follower_id && !!(p.redemption_id || p.refund_deposit_id);

/**
 * 核销的付款过账（W-33 payOutForPayoutSheet：应付 → 已付出；提现费按付款单种类由跟投人或发起人承担）。
 * 审查 F2：账本拒绝就抛 RetryLater，由调用方整笔回滚（不再"账本对不上也照样核销"）。钱没进过账本的单不过账。
 */
async function postToLedger(db: Queryable, ctx: JobContext, p: Row, txHash: string, transferred: string, actualWithdrawFee: string): Promise<void> {
  if (!inLedger(p)) return;
  const settlement = p.redemption_id ? await redemptionSettlement(db, ctx.scope, String(p.redemption_id)) : null;
  try {
    await payOutForPayoutSheet(db, {
      scope: ctx.scope, holder: String(p.follower_id), payoutId: String(p.id), chainId: Number(p.chain_id), txHash, transferred: new Decimal(transferred).toFixed(6),
      actualWithdrawFee, lockVersion: settlement?.status === "settled" ? settlement.lockVersion : null, producedBy: JOB.payouts,
    });
  } catch (error) {
    if (error instanceof LedgerRejected) throw new RetryLater(`ledger-${error.code}`);
    throw error;
  }
}
