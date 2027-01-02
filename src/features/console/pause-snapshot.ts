import { toSystemState, type SystemState } from "@/lib/contracts/system-state";
import type { Queryable } from "@/lib/db/types";

// 恢复指令里的暂停快照用地基的写法（W-03，src/lib/contracts/pause-snapshot.ts，地基修订 5 #69）：恢复页把它带进提交，
// 提交时 submit.ts 比一次；后台执行时由 W-03 transition 锁住状态行后统一核对，console 不再自己重复比（docs/decisions/console.md C17 F7）。
export { pauseSnapshot } from "@/lib/contracts/pause-snapshot";

/** 页面列出的最新一条暂停原因的时刻（原值，W-10 payload.pauseSeenAt）；没有原因为 null。 */
export function latestPauseAt(state: Pick<SystemState, "pauseReasons">): string | null {
  return state.pauseReasons.reduce<string | null>((acc, r) => (acc === null || new Date(r.at).getTime() > new Date(acc).getTime() ? r.at : acc), null);
}

type Row = Record<string, unknown>;
/** effective：实际生效的暂停级别（系统状态与未处理的暂停指令合在一起，同 W-22 effectivePause 的口径）；缺状态行为 null。 */
export type PauseSnapshot = { state: SystemState | null; pendingPause: boolean; effective: "none" | "buy" | "all" | null };

/**
 * 系统状态和"有没有还没处理的暂停指令"在同一条语句里读（同一个快照，审查 r1 F3；和 W-22 effectivePause 同样的写法）。
 * 分两次查时，runner 恰好在中间把暂停指令落实成全停并标为已处理，第一次读到旧的 none、第二次又看不到这条指令，首页就会显示"正常"。
 * 只用 select，不建行、不加锁（W-03 补充：网页只读系统状态）；缺状态行时 state 为 null。
 */
export async function readPauseSnapshot(db: Queryable, scope: string): Promise<PauseSnapshot> {
  const row = (await db.query<Row & { state_found: boolean; pending_pause_cmd: boolean }>(
    `select s.*, s.scope is not null as state_found,
            exists (select 1 from commands c where c.scope = k.scope and c.kind = 'pause' and c.exec_status = 'pending') as pending_pause_cmd
       from (select $1::text as scope) k left join system_state s on s.scope = k.scope`,
    [scope],
  )).rows[0];
  const state = row?.state_found === true ? toSystemState(scope, row) : null;
  const pendingPause = row?.pending_pause_cmd === true;
  return { state, pendingPause, effective: state === null ? null : pendingPause ? "all" : state.pauseLevel };
}
