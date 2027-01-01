import type { Command } from "@/lib/contracts/command";
import type { Payout } from "@/lib/contracts/payout";

// 付款凭证的交易编号能不能再提交（plan 4.6 console:payout-mark；docs/decisions/console.md C12 F3、C14 F2）。
// 按"链编号 + 小写交易编号"认一笔转账（plan 2.9、W-29）：不同链上编号相同的是两笔。凭证指令的链编号取它那张付款单的。
// 只看付款单上占着的编号（W-29：核对中、已付、少付、多付、已结清），和还没处理完的凭证指令；
// 核对没通过、没有核销的凭证不占编号，可以改交到正确的付款单上。
const APPLIED: ReadonlyArray<Payout["status"]> = ["paid", "mismatch", "overpaid", "settled"];
export type TxUse = "free" | "used" | "in-flight";
export type Occupied = { used: string[]; inFlight: string[] };

const keyOf = (chainId: number, tx: string): string => `${chainId}:${tx.toLowerCase()}`;

/**
 * 这张付款单（本身的状态）收不收付款凭证（审查 r2 F1，W-29）：待付的收；"金额不符"里凭证没核销的（收款地址、链、币种不对，早于付款单，读不出）
 * 付款单上没记交易编号、应付余额还在，也收——发起人更正凭证。少付（short）已核销这笔转账，差额走补付单，不收。
 * 有没有被新版本取代由调用方另查（submit.ts#payoutOpenFor）。
 */
export const acceptsProof = (p: Pick<Payout, "status" | "mismatchReason" | "txHash">): boolean =>
  p.status === "pending" || (p.status === "mismatch" && p.mismatchReason !== null && p.mismatchReason !== "short" && p.txHash === null);

/** 还没处理完的指令：待核验，或已核验、等后台执行。 */
export const isInFlight = (c: Pick<Command, "verifyStatus" | "execStatus">): boolean => c.verifyStatus === "pending" || (c.verifyStatus === "verified" && c.execStatus === "pending");

/** payouts 要传全部版本（payoutHistory）：在途指令可能指向已作废的旧版本。 */
export function occupiedTx(
  payouts: ReadonlyArray<Pick<Payout, "id" | "chainId" | "status" | "txHash">>,
  commands: ReadonlyArray<Pick<Command, "kind" | "target" | "payload" | "verifyStatus" | "execStatus">>,
): Occupied {
  const keys = (status: (s: Payout["status"]) => boolean) => payouts.flatMap((p) => (p.txHash && status(p.status) ? [keyOf(p.chainId, p.txHash)] : []));
  const chains = new Map(payouts.map((p) => [p.id, p.chainId]));
  const submitted = commands.flatMap((c) => {
    const chainId = chains.get(c.target ?? "");
    return c.kind === "payout-proof" && isInFlight(c) && chainId !== undefined && typeof c.payload.txHash === "string" ? [keyOf(chainId, c.payload.txHash)] : [];
  });
  return { used: keys((s) => APPLIED.includes(s)), inFlight: [...keys((s) => s === "awaiting_chain"), ...submitted] };
}

export function txUse(chainId: number, tx: string, occupied: Occupied): TxUse {
  const k = keyOf(chainId, tx);
  return occupied.used.includes(k) ? "used" : occupied.inFlight.includes(k) ? "in-flight" : "free";
}
