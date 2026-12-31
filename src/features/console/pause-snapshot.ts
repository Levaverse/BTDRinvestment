import type { SystemState } from "@/lib/contracts/system-state";

// 恢复指令里的暂停快照用地基的写法（W-03，src/lib/contracts/pause-snapshot.ts，地基修订 5 #69）：恢复页把它带进提交，
// 提交时 submit.ts 比一次；后台执行时由 W-03 transition 锁住状态行后统一核对，console 不再自己重复比（docs/decisions/console.md C17 F7）。
export { pauseSnapshot } from "@/lib/contracts/pause-snapshot";

/** 页面列出的最新一条暂停原因的时刻（原值，W-10 payload.pauseSeenAt）；没有原因为 null。 */
export function latestPauseAt(state: Pick<SystemState, "pauseReasons">): string | null {
  return state.pauseReasons.reduce<string | null>((acc, r) => (acc === null || new Date(r.at).getTime() > new Date(acc).getTime() ? r.at : acc), null);
}
