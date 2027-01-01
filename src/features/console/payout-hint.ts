import type { Payout } from "@/lib/contracts/payout";
import type { CommandRecord } from "./command-status";
import { verifyLine } from "./command-status";
import { isInFlight } from "./tx-use";

// 付款单页上"凭证没核销、应付还在"时给发起人的下一步（审查 r4 F1，plan 2.9"算账与付款"，docs/decisions/console.md C20）。
// 原则：读不出、判断不了的，一律先请他核对原转账，不提示再转；只有确认原款没有按付款单到账，才提示补转（按付款单再转一笔，填新转账的交易编号）。
// 读不出金额或时间（unreadable）时原转账很可能是对的：先核对，核对无误就用同一个交易编号重新提交凭证，等链上再核对一次。
// 转账和付款单对不上（收款地址、链、币种不对，早于付款单生成）时，也可能只是填错了交易编号：先核对，填错的改填付这张单的那一笔。
export const MISMATCH_TEXT: Record<string, string> = {
  short: "少付，已按差额生成补付单",
  "wrong-address": "收款地址不对",
  "wrong-chain": "链不对",
  "wrong-token": "币种不对",
  "before-sheet": "转账早于付款单生成",
  unreadable: "金额或时间读不出",
};

const CHECK_FIRST = "请先在区块浏览器核对原转账：收款地址、链、币种、金额和转账时间。";
const TOP_UP_LAST = "只有确认原款没有按付款单到账，才按付款单补转，再填补转的交易编号。";

type ProofAttempt = Pick<CommandRecord, "kind" | "target" | "payload" | "verifyStatus" | "execStatus" | "reason">;

/** 这张付款单最近一次提交的付款凭证（commands 按提交时间倒序）。 */
export function lastProofFor(payoutId: string, commands: ReadonlyArray<ProofAttempt>): ProofAttempt | null {
  return commands.find((c) => c.kind === "payout-proof" && c.target === payoutId) ?? null;
}

const txOf = (c: ProofAttempt | null): string | null => (c && typeof c.payload.txHash === "string" && c.payload.txHash !== "" ? c.payload.txHash : null);

/**
 * 待付、或凭证没核销的"金额不符"付款单上的提示；不需要提示（正在核对、已有结果、从没提交过凭证）返回 null。
 * proofOpen：这张单收不收付款凭证（tx-use.ts#splitPayouts）；waiting：这张单有在途的凭证指令。
 */
export function payoutHint(p: Pick<Payout, "id" | "status" | "mismatchReason">, proofOpen: boolean, waiting: boolean, commands: ReadonlyArray<ProofAttempt>): string | null {
  if (!proofOpen || waiting) return null;
  const last = lastProofFor(p.id, commands);
  const tx = txOf(last);
  const original = tx ? `原转账的交易编号是 ${tx}。` : "";
  if (p.status === "mismatch") {
    if (p.mismatchReason === "unreadable") {
      return `链上读不出这笔转账的金额或时间，还判断不了钱到没到，这次凭证没有核销，应付金额还在。不要急着再转。${original}${CHECK_FIRST}核对无误的，稍后用同一个交易编号重新提交付款凭证，等链上再核对一次；${TOP_UP_LAST}`;
    }
    const why = (p.mismatchReason && MISMATCH_TEXT[p.mismatchReason]) || "转账和付款单对不上";
    return `这次凭证没有核销（${why}），应付金额还在。不要急着再转。${original}${CHECK_FIRST}填错交易编号的，改填付这张单的那一笔；原款已经到了这张单的收款地址的，不要再转；${TOP_UP_LAST}`;
  }
  // 待付、上次提交的凭证没通过（动态码没过、核验时复核不通过、执行方核对失败）：付款单还是待付，但钱可能已经转出。
  if (p.status === "pending" && last && !isInFlight(last) && !(last.verifyStatus === "verified" && last.execStatus === "done")) {
    const why = last.verifyStatus !== "verified" ? verifyLine(last).text : `链上核对没有通过（${last.reason ?? "没有记下原因"}）`;
    return `上次提交的付款凭证没有通过：${why}。付款单还是待付。已经转出的不要再转，${original}核对交易编号，输新的动态码重新提交即可；${TOP_UP_LAST}`;
  }
  return null;
}
