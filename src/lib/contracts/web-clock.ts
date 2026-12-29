import type { Queryable } from "@/lib/db/types";

// 网页写入的提交时刻（第五轮审查 F2，docs/wiring.md"契约补充·网页入口的提交时刻"）。
// W-36（POST /api/commands）写 commands.submitted_at、W-37（POST /api/follow/redemptions）写 redemptions.submitted_at 时用
// `coalesce(<webSubmittedAt 的结果>, now())`：
//   - live 返回 null，照旧由数据库 now() 写（live 的写入策略要求 submitted_at = now()）；
//   - e2e- 范围、这次运行最近跑的是固定时钟的场景：返回最近跑完的那一步的时钟（src/lib/debug/run.ts 写进 e2e_runs.refs 的 "~step-clock"），
//     这样 trading:follow-chain 这类按场景时间线推进的用例，经网页提交的指令和赎回落在同一条时间线上；
//   - e2e- 范围、场景时钟写的是 "now"（console、follow 的大多数场景）：不写 "~step-clock"，返回 null，由数据库 now() 写，动态码照旧按真实时间核验。
// 跟投登记的登记时间另有 src/lib/contracts/follow.ts#claimRegisteredAt（取场景时钟，发起人 2026-12-29 定），不归这里。
export const STEP_CLOCK_REF = "~step-clock";

export async function webSubmittedAt(db: Queryable, scope: string): Promise<string | null> {
  if (!scope.startsWith("e2e-")) return null;
  const r = await db.query<{ clock: string | null }>("select refs ->> $2 as clock from e2e_runs where scope = $1", [scope, STEP_CLOCK_REF]);
  const clock = r.rows[0]?.clock ?? null;
  if (clock === null) return null;
  const at = new Date(clock);
  if (Number.isNaN(at.getTime())) throw new Error("步骤时钟读不出");
  return at.toISOString();
}
