import type { Command } from "@/lib/contracts/command";
import { text } from "@/lib/ui/labels";

// 指令历史里每一条分两行说（审查 r4 F3，docs/decisions/console.md C20）：核验状态（动态码过没过），和执行结果（后台做没做成）。
// 主动卖出通过核验之后，还可能因为全停、持仓变了等被拒：这时核验仍是"已核验"，执行结果另写"执行失败"和能照着做的原因。
// 原因取 commands.reason（W-10 markCommandExecuted 写的简短原因代码；console 是这张表的提供者）。认不出的代码原样给出，再给通用的下一步。
export type CommandRecord = Command & { reason: string | null };
export type StatusLine = { text: string; alert: boolean };

const SELL_KINDS: ReadonlyArray<Command["kind"]> = ["sell", "manual-sell"];
const PAYOUT_KINDS: ReadonlyArray<Command["kind"]> = ["payout-proof", "payout-readdress", "settle-manually"];

// 核验没放行的原因（verify.ts）：动态码本身的，和核验时复核付款单、交易编号的（submit.ts#payoutCommandStale）。
const VERIFY_FAILED: Record<string, string> = {
  "code-reused": "这个动态码已经用过，没有通过核验",
  "tx-already-used": "提交之后这个交易编号已核销了别的付款单，没有放行",
  "tx-in-flight": "这个交易编号已有一条先提交的凭证在核对，没有放行",
  "payout-changed": "提交之后付款单的状态或版本变了，没有放行",
  "payout-not-found": "找不到这张付款单，没有放行",
  "payout-required": "指令里缺付款单，没有放行",
  "tx-required": "指令里缺交易编号，没有放行",
};

/** 核验状态。待核验、已核验用名称表的原文（锁定用例按原文找）。 */
export function verifyLine(c: Pick<CommandRecord, "verifyStatus" | "reason">): StatusLine {
  switch (c.verifyStatus) {
    case "pending":
      return { text: text("sell.submitted"), alert: false };
    case "verified":
      return { text: text("sell.verified"), alert: false };
    case "locked":
      return { text: "动态码连错次数过多，已锁定", alert: true };
    case "expired":
      return { text: "动态码在提交时已过期，没有通过核验", alert: true };
    default:
      return { text: (c.reason && VERIFY_FAILED[c.reason]) || "动态码没有通过核验", alert: true };
  }
}

const POSITION_CHANGED = "这一档的持仓变了，不够这次的股数，没有卖出。按卖出页上现在的持仓重新填股数再提交。";
const ALL_PAUSED = "当时全部交易已暂停（或系统不在正式运行），没有卖出。到“暂停与恢复”页恢复交易之后，需要卖出再重新提交。";
const MISMATCH = "确认的内容和建议对不上，没有执行。刷新页面看过最新的内容，需要的话重新提交。";
const PAUSE_CHANGED = "提交之后暂停原因或红线有变化，没有恢复。看过最新的暂停原因，需要的话重新提交恢复。";

// 执行失败的原因代码 → 能照着做的说明。代码来自 console 自己（execute.ts、W-21 createProposal 的 ProposalRejected）、W-03 transition、
// W-11 answerProposal，以及执行卖出、跟投指令的板块（trading、follow）写的常见代码。
const FAILED: Record<string, string> = {
  blocked: ALL_PAUSED,
  paused: ALL_PAUSED,
  "paused-all": ALL_PAUSED,
  "pause-all": ALL_PAUSED,
  "exceeds-position": POSITION_CHANGED,
  "position-changed": POSITION_CHANGED,
  expired: "确认已过有效期，没有执行。需要的话重新提交。",
  "not-confirmed": MISMATCH,
  "confirmation-mismatch": MISMATCH,
  "command-mismatch": MISMATCH,
  "proposal-invalid": "这条建议已失效，没有执行。",
  "not-open-or-confirmed": "这条建议已经处理过或失效，没有执行。",
  "duplicate-reason": "同一理由已有一条没处理完的卖出建议，没有重复建。先处理卖出页上的那一条。",
  "pause-changed": PAUSE_CHANGED,
  "resume-needs-pause-snapshot": PAUSE_CHANGED,
  "resume-older-than-pause": PAUSE_CHANGED,
  "follower-has-claims": "这位跟投人已经登记过跟投或已有本金，没有撤销批准。",
  "not-approved": "这位跟投人不在批准名单里，没有执行。",
};

/** 执行失败时给发起人看的原因和下一步。付款类指令额外提醒：付款单的应付还在时先核对原转账，不直接再转（审查 r4 F1）。 */
export function failureText(kind: Command["kind"], reason: string | null): string {
  const known = reason ? FAILED[reason] : undefined;
  if (known) return known;
  const code = reason ? `原因代码 ${reason}。` : "没有记下原因。";
  if (SELL_KINDS.includes(kind)) return `${code}没有卖出。先看状态页的问题列表和卖出页上现在的持仓、暂停状态，需要卖出再重新提交。`;
  if (PAYOUT_KINDS.includes(kind)) return `${code}付款单的应付还在时，不要直接再转：先核对原转账是否已经到账，只有确认原款没有按付款单到账，才按付款单补转。`;
  return `${code}先看状态页的问题列表，需要的话重新提交。`;
}

/** 执行结果。没通过核验的不执行（核验状态已经说明），不另起一行。 */
export function execLine(c: Pick<CommandRecord, "kind" | "verifyStatus" | "execStatus" | "reason">): StatusLine | null {
  if (c.verifyStatus !== "verified") return null;
  switch (c.execStatus) {
    case "pending":
      return { text: SELL_KINDS.includes(c.kind) ? "执行结果：等待卖出" : "执行结果：等后台处理", alert: false };
    case "done":
      return { text: "执行结果：已完成", alert: false };
    case "failed":
      return { text: `执行失败：${failureText(c.kind, c.reason)}`, alert: true };
    default:
      return { text: `执行结果：没有执行（${c.reason ?? "没有记下原因"}）`, alert: true };
  }
}
