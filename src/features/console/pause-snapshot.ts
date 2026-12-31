import { createHash } from "node:crypto";
import type { SystemState } from "@/lib/contracts/system-state";

/**
 * 页面列出的暂停状态的指纹（级别，加每条原因的级别、文字、时刻、红线、依据）。恢复页把它带进提交，服务端提交时、后台执行前各比一次：
 * 发起人没看过的原因或红线，不能被这次恢复一起解除、也不能被记成已知晓（plan 1.5、4.6 console:resume；docs/decisions/console.md C12 F6）。
 */
export function pauseSnapshot(state: Pick<SystemState, "pauseLevel" | "pauseReasons">): string {
  const seen = [state.pauseLevel, ...state.pauseReasons.map((r) => [r.level, r.reason, r.at, r.flag ?? null, r.basis ?? null])];
  return createHash("sha256").update(JSON.stringify(seen)).digest("hex");
}

/** 页面列出的最新一条暂停原因的时刻（原值，W-10 payload.pauseSeenAt）；没有原因为 null。 */
export function latestPauseAt(state: Pick<SystemState, "pauseReasons">): string | null {
  return state.pauseReasons.reduce<string | null>((acc, r) => (acc === null || new Date(r.at).getTime() > new Date(acc).getTime() ? r.at : acc), null);
}
