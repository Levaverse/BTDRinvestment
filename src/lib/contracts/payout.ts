import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { Address, dec, DecimalString, iso, IsoTime, Scope } from "./common";

// Payout：follow 提供，console、notify 使用（W-29）。生成后不能修改：要改就作废旧版本、生成新版本，旧版本保留可查。
export const PayoutStatus = z.enum(["pending", "awaiting_chain", "paid", "mismatch", "overpaid", "frozen", "void", "settled"]);
/**
 * "金额不符"的原因（第六轮审查 F1，计划 4.8 follow:payout-verify、2.9 Q8），与 `src/lib/adapters/chain/parse.ts#judgePayoutDetail` 的 `reason` 一致：
 * 只有少付（short）核销这笔转账、按差额生成补付单；其余（收款地址、链、币种不对，转账早于付款单，金额或时间读不出）不核销、不生成补付单，
 * 付款单上不记交易编号。迁移里的检查保证：status 为 mismatch 时必须有原因，不是 mismatch 时为 null；原因不是 short 时 tx_hash 为 null。
 */
export const PayoutMismatchReason = z.enum(["short", "wrong-address", "wrong-chain", "wrong-token", "before-sheet", "unreadable"]);
export const PayoutSchema = z.object({
  scope: Scope,
  id: z.string().uuid(),
  version: z.number().int().min(1),
  previousId: z.string().uuid().nullable(),
  voidReason: z.string().nullable(),
  kind: z.enum(["redemption", "refund", "topup"]),
  redemptionId: z.string().uuid().nullable(),
  refundDepositId: z.string().uuid().nullable(),
  /** 退款单对应的跟投登记（还没转进子账户的款只有登记、没有充值记录，地基返修 a3：F21）。 */
  refundClaimId: z.string().uuid().nullable(),
  payoutAddress: Address,
  chainId: z.number().int(),
  usdcContract: Address,
  amount: DecimalString,
  status: PayoutStatus,
  mismatchReason: PayoutMismatchReason.nullable(),
  txHash: z.string().nullable(),
  createdAt: IsoTime,
}).refine((p) => (p.status === "mismatch") === (p.mismatchReason !== null), { message: "mismatch 必须带原因，其余状态不带", path: ["mismatchReason"] })
  .refine((p) => p.mismatchReason === null || p.mismatchReason === "short" || p.txHash === null, { message: "不核销的金额不符不记交易编号", path: ["txHash"] });
export type Payout = z.infer<typeof PayoutSchema>;

type Row = Record<string, unknown>;
const toPayout = (scope: string, r: Row): Payout =>
  PayoutSchema.parse({
    scope, id: r.id, version: Number(r.version), previousId: r.previous_id ?? null, voidReason: r.void_reason ?? null, kind: r.kind, redemptionId: r.redemption_id ?? null,
    refundDepositId: r.refund_deposit_id ?? null, refundClaimId: r.refund_claim_id ?? null, payoutAddress: r.payout_address, chainId: Number(r.chain_id), usdcContract: r.usdc_contract, amount: dec(r.amount), status: r.status, mismatchReason: r.mismatch_reason ?? null,
    txHash: r.tx_hash ?? null, createdAt: iso(r.created_at),
  });

/** 待付的付款单：不返回已付、已结清和已作废的。 */
export async function openPayouts(db: Queryable, scope: string): Promise<Payout[]> {
  const found = await db.query<Row>("select * from payouts where scope = $1 and status not in ('paid', 'void', 'settled') order by created_at, version", [scope]);
  return found.rows.map((r) => toPayout(scope, r));
}

/** 全部版本（含作废的），按生成时间。 */
export async function payoutHistory(db: Queryable, scope: string): Promise<Payout[]> {
  const found = await db.query<Row>("select * from payouts where scope = $1 order by created_at, version", [scope]);
  return found.rows.map((r) => toPayout(scope, r));
}
