import Decimal from "decimal.js";
import type { ConditionState } from "@/lib/contracts/decision";
import type { z } from "zod";
import type { LabelKey } from "@/lib/ui/labels";

/** USDC 按两位小数显示（向下取，不多显示没有的钱）。读不出时原样给出。 */
export function usd2(v: unknown): string {
  try {
    return new Decimal(String(v)).toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2);
  } catch {
    return String(v ?? "");
  }
}

export function plainNumber(v: unknown): string {
  try {
    return new Decimal(String(v)).toFixed();
  } catch {
    return String(v ?? "");
  }
}

export const CONDITION_LABEL: Record<z.infer<typeof ConditionState>, LabelKey> = {
  met: "condition.met",
  unmet: "condition.unmet",
  pending: "condition.pending",
  unknown: "condition.unknown",
};

export const PAUSE_LABEL: Record<"none" | "buy" | "all", LabelKey> = { none: "status.pauseNone", buy: "status.pauseBuy", all: "status.pauseAll" };

export const CONCLUSION_TEXT: Record<string, string> = { buy: "买入", "no-buy": "不买", "sell-proposal": "卖出建议", paused: "暂停中" };

export const CLAIM_STATUS_TEXT: Record<string, string> = {
  searching: "查找中",
  seen: "已看到，等待确认",
  pending_review: "待核实",
  confirmed: "已到账，等发起人转入子账户",
  moved_in: "已转入子账户",
  refunded: "已退回",
};
