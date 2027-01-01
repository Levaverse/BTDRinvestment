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
import { networkFor, payoutTarget, readBalances, readWithdrawConfig } from "./payout-target";
import { isUuid, JOB, key, notifyOwner, type Row } from "./store";

// follow.payouts（plan 2.9"算账与付款"，docs/wiring.md W-29 契约补充）：付款单生成与链上核对。
// 付款单生成后不能修改；要改就作废旧版本、生成新版本（follow.commands 的"登记新收款地址"）。

export async function runPayouts(ctx: JobContext): Promise<JobResult> {
  const generated = await generate(ctx);
  const verified = await verifyProofs(ctx);
  return { status: "ok", details: { generated, verified } };
}

// ── 生成付款单：卖出款交割、能提现之后（W-15 withdrawReadiness 两个条件分别判断）──
async function generate(ctx: JobContext): Promise<Record<string, string>> {
  const rows = await ctx.db(
    async (db) => (await db.query<Row>(
      `select r.id, r.follower_id from redemptions r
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
      const target = await payoutTarget(db, ctx.scope, follower);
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

// ── 付款凭证的链上核对（plan 2.9 Q8、follow:payout-verify）──
// 收款地址、链、币种对得上，金额正好等于应付，转账时间晚于付款单生成时间，交易编号没用过；一笔链上转账只能核销一张付款单。
// 判定用地基的 judgePayoutDetail：已付、多付、少付核销这笔转账（记交易编号）；少付另按差额生成补付单；其余"金额不符"不核销。
const APPLIED = ["awaiting_chain", "paid", "mismatch", "overpaid", "settled"];

async function verifyProofs(ctx: JobContext): Promise<Record<string, string>> {
  const cmds = await ctx.db((db) => verifiedCommands(db, ctx.scope, ctx.now, ["payout-proof"]), { readOnly: true });
  const out: Record<string, string> = {};
  for (const cmd of cmds) out[cmd.id] = await verifyOne(ctx, cmd);
  return out;
}

async function failCommand(ctx: JobContext, cmd: Command, reason: string): Promise<string> {
  await ctx.db((db) => markCommandExecuted(db, { scope: ctx.scope, commandId: cmd.id, status: "failed", reason, at: ctx.now }));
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
  if (!["pending", "awaiting_chain"].includes(String(p.status))) return failCommand(ctx, cmd, `payout-${String(p.status)}`);
  const chainId = Number(p.chain_id);
  const used = await ctx.db(
    async (db) => (await db.query("select 1 from payouts where scope = $1 and chain_id = $2 and lower(tx_hash) = lower($3) and id <> $4 and status = any($5::text[])", [ctx.scope, chainId, txHash, payoutId, APPLIED])).rows.length > 0,
    { readOnly: true },
  );
  if (used) return failCommand(ctx, cmd, "tx-already-used");
  const found = await lookupAnyChain(ctx, chainId, String(p.usdc_contract), txHash);
  if (!found.ok || !found.tx.finalized) {
    // 查不到、没最终确认：等下一轮，付款单显示"等待链上核对"。
    await ctx.db((db) => db.query("update payouts set status = 'awaiting_chain' where scope = $1 and id = $2 and status = 'pending'", [ctx.scope, payoutId]));
    return `wait:${found.ok ? "not-finalized" : found.reason}`;
  }
  const tx = found.tx;
  if (!tx.success) return failCommand(ctx, cmd, "tx-failed");
  // 提现费由发起人承担的单（退款单、补付单），过账要带这条链这次的实际提现费（W-15）；读不到就等下一轮，状态与账本一起提交。
  let actualWithdrawFee = "0";
  if (PAYOUT_FEE_BEARER[String(p.kind) as PayoutSheetKind] === "owner" && p.follower_id) {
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
  if (!log) return failCommand(ctx, cmd, "no-transfer-in-tx");
  const judged = judgePayoutDetail(
    { to, chainId, usdc: String(p.usdc_contract), amount: new Decimal(String(p.amount)).toFixed(), createdAt: iso(p.created_at) ?? "" },
    { to: log.to, chainId: tx.chainId, usdc: log.contract, value: log.value ?? "0", blockTime: tx.blockTime },
  );
  return ctx.db(async (db) => {
    // 并发时由唯一索引 payouts_tx_applied_once 挡下；这里在同一事务里再核一次。
    if (judged.applies) {
      const again = (await db.query("select 1 from payouts where scope = $1 and chain_id = $2 and lower(tx_hash) = lower($3) and id <> $4 and status = any($5::text[])", [ctx.scope, chainId, txHash, payoutId, APPLIED])).rows.length > 0;
      if (again) {
        await markCommandExecuted(db, { scope: ctx.scope, commandId: cmd.id, status: "failed", reason: "tx-already-used", at: ctx.now });
        return "failed:tx-already-used";
      }
    }
    const status = judged.verdict;
    await db.query(
      "update payouts set status = $3, mismatch_reason = $4, tx_hash = $5 where scope = $1 and id = $2 and status in ('pending', 'awaiting_chain')",
      [ctx.scope, payoutId, status, status === "mismatch" ? judged.reason : null, judged.applies ? txHash : null],
    );
    const ledgerNote = judged.applies ? await postToLedger(db, ctx, p, txHash, log.value ?? "0", actualWithdrawFee) : null;
    if (judged.verdict === "mismatch" && judged.reason === "short" && judged.topup) {
      await db.query(
        `insert into payouts (scope, produced_by, created_at, version, previous_id, follower_id, redemption_id, refund_deposit_id, refund_claim_id, payout_address, chain_id, usdc_contract, amount, status, kind)
         values ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pending', 'topup')`,
        [ctx.scope, JOB.payouts, ctx.now.toISOString(), payoutId, p.follower_id ?? null, p.redemption_id ?? null, p.refund_deposit_id ?? null, p.refund_claim_id ?? null, String(p.payout_address), chainId, String(p.usdc_contract), new Decimal(judged.topup).toFixed(6)],
      );
    }
    if (judged.verdict !== "mismatch" && p.redemption_id) {
      const openLeft = (await db.query("select 1 from payouts where scope = $1 and redemption_id = $2 and status not in ('paid', 'overpaid', 'settled', 'void')", [ctx.scope, p.redemption_id])).rows.length > 0;
      if (!openLeft) await db.query("update redemptions set exec_status = 'paid' where scope = $1 and id = $2 and exec_status = 'payable'", [ctx.scope, p.redemption_id]);
    }
    await notifyOwner(db, ctx, JOB.payouts, key("payout-result", payoutId, cmd.id), "payout-result", { payoutId, verdict: status, reason: judged.reason, ledger: ledgerNote });
    await markCommandExecuted(db, { scope: ctx.scope, commandId: cmd.id, status: "done", at: ctx.now });
    return status === "mismatch" ? `mismatch:${judged.reason ?? ""}` : status;
  });
}

/**
 * 核销的付款过账（W-33 payOutForPayoutSheet：应付 → 已付出；提现费按付款单种类由跟投人或发起人承担）。
 * 账本对不上不挡核对结果，记进通知由发起人处理。没有归属跟投人的单不经账本。
 */
async function postToLedger(db: Queryable, ctx: JobContext, p: Row, txHash: string, transferred: string, actualWithdrawFee: string): Promise<string | null> {
  if (!p.follower_id) return null;
  const settlement = p.redemption_id ? await redemptionSettlement(db, ctx.scope, String(p.redemption_id)) : null;
  try {
    await payOutForPayoutSheet(db, {
      scope: ctx.scope, holder: String(p.follower_id), payoutId: String(p.id), chainId: Number(p.chain_id), txHash, transferred: new Decimal(transferred).toFixed(6),
      actualWithdrawFee, lockVersion: settlement?.status === "settled" ? settlement.lockVersion : null, producedBy: JOB.payouts,
    });
    return null;
  } catch (error) {
    if (error instanceof LedgerRejected) return `ledger-${error.code}`;
    throw error;
  }
}
