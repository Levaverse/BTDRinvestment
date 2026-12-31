import { createHash } from "node:crypto";
import type { SystemState } from "./system-state";

// 恢复指令里"发起人确认时看到的暂停快照"（W-03、W-10；plan 1.5"恢复必须由发起人确认"，问卷 Q11、S3；地基修订 5，console 审查 r1 F1）。
//   - 内容：暂停级别，加每条暂停原因的级别、文字、时刻、红线、依据（按 pause_reasons 原顺序），JSON 序列化后取 SHA-256，64 位小写十六进制。
//     这是快照格式第 1 版（PAUSE_SNAPSHOT_VERSION），与 console 板块原有的 pauseSnapshot 逐字节一致，console 已写进指令的值照常认。
//   - 写法：恢复指令的 payload.pauseSnapshot。网页提交时按页面上列出的状态算（console）；场景预置的恢复指令照预置状态写定值。
//   - 以后换格式只能加 "v<N>:" 前缀的新写法；W-03 认不出的写法当作没写，按缺快照拒绝。
//   - 用法：W-03（src/lib/state/system-state.ts#transition）锁住系统状态行后按当时状态重算，和指令里的比；
//     缺快照（resume-needs-pause-snapshot）或不一致（pause-changed）都不恢复，暂停级别、原因、已知晓记录、指令状态都不动。
export const PAUSE_SNAPSHOT_VERSION = 1;

export function pauseSnapshot(state: Pick<SystemState, "pauseLevel" | "pauseReasons">): string {
  const seen = [state.pauseLevel, ...state.pauseReasons.map((r) => [r.level, r.reason, r.at, r.flag ?? null, r.basis ?? null])];
  return createHash("sha256").update(JSON.stringify(seen)).digest("hex");
}

/** 指令里写的快照：只认第 1 版的写法（64 位小写十六进制）；没写、写法不对都返回 null。 */
export function pauseSnapshotOf(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const v = (payload as Record<string, unknown>).pauseSnapshot;
  return typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : null;
}
