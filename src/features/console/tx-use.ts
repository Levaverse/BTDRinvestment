import type { Command } from "@/lib/contracts/command";
import type { Payout } from "@/lib/contracts/payout";

// 付款凭证的交易编号能不能再提交（plan 4.6 console:payout-mark；docs/decisions/console.md C12 F3）。
// 只看付款单上占着的编号（W-29：核对中、已付、少付、多付、已结清），和还没处理完的凭证指令；
// 核对没通过、没有核销的凭证不占编号，可以改交到正确的付款单上。
const APPLIED: ReadonlyArray<Payout["status"]> = ["paid", "mismatch", "overpaid", "settled"];
export type TxUse = "free" | "used" | "in-flight";

/** 还没处理完的指令：待核验，或已核验、等后台执行。 */
export const isInFlight = (c: Pick<Command, "verifyStatus" | "execStatus">): boolean => c.verifyStatus === "pending" || (c.verifyStatus === "verified" && c.execStatus === "pending");

export function occupiedTx(payouts: ReadonlyArray<Pick<Payout, "status" | "txHash">>, commands: ReadonlyArray<Pick<Command, "kind" | "payload" | "verifyStatus" | "execStatus">>): { used: string[]; inFlight: string[] } {
  const hashes = (status: (s: Payout["status"]) => boolean) => payouts.flatMap((p) => (p.txHash && status(p.status) ? [p.txHash.toLowerCase()] : []));
  const submitted = commands.flatMap((c) => (c.kind === "payout-proof" && isInFlight(c) && typeof c.payload.txHash === "string" ? [c.payload.txHash.toLowerCase()] : []));
  return { used: hashes((s) => APPLIED.includes(s)), inFlight: [...hashes((s) => s === "awaiting_chain"), ...submitted] };
}

export function txUse(tx: string, occupied: { used: string[]; inFlight: string[] }): TxUse {
  const t = tx.toLowerCase();
  return occupied.used.includes(t) ? "used" : occupied.inFlight.includes(t) ? "in-flight" : "free";
}
