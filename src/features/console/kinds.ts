import type { z } from "zod";
import type { CommandKind } from "@/lib/contracts/command";

export type Kind = z.infer<typeof CommandKind>;

// 哪些指令要动态码（plan 4.6、2.9）："稍后""拒绝""暂停全部交易"不要，其余都要：用地基的 W-36 补充（G-g3-02）。
export { needsCode } from "@/lib/contracts/command";

// console.commands 自己执行的指令；其余由 trading（卖出、主动卖出生成的确认）、follow（跟投类）执行（docs/wiring.md 任务名表）。
export const CONSOLE_EXECUTES: ReadonlyArray<Kind> = ["pause", "resume", "later", "reject", "sell", "manual-sell"];

export const KIND_TEXT: Record<Kind, string> = {
  sell: "同意卖出",
  later: "稍后",
  reject: "拒绝",
  pause: "暂停全部交易",
  resume: "恢复",
  "manual-sell": "主动卖出",
  "approve-follower": "批准跟投",
  "revoke-follower": "撤销批准",
  "end-follow": "结束跟投",
  "assign-transfer": "指定转账归属",
  "moved-in": "已转入子账户",
  "payout-proof": "提交付款凭证",
  "payout-readdress": "登记新收款地址",
  "settle-manually": "人工结清",
};

export const FOLLOWER_KINDS: ReadonlyArray<Kind> = ["approve-follower", "revoke-follower", "end-follow", "assign-transfer", "moved-in"];
export const PAYOUT_KINDS: ReadonlyArray<Kind> = ["payout-proof", "payout-readdress", "settle-manually"];
