import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { iso, IsoTime, Scope } from "@/lib/contracts/common";

// JobRun：地基提供，notify 使用（W-19）。应跑而没有结果的记"漏跑"；心跳只在本轮该做的任务都成功后才发。
export const JobRunSchema = z.object({
  scope: Scope,
  cycleId: z.string(),
  job: z.string(),
  expected: z.boolean(),
  status: z.enum(["pending", "ok", "failed", "skipped", "deferred", "crashed", "missed"]),
  reason: z.string().nullable(),
  finishedAt: IsoTime.nullable(),
});
export type JobRun = z.infer<typeof JobRunSchema>;

/**
 * 某一轮的应跑与实跑对照。expectedJobs 给出时，清单里的任务一律按应跑算（第四次审查 F22：库里那一行写着 expected = false，
 * 也不能让一个应跑的失败任务被 cycleHealthy 略过），连 job_runs 里一行都没有的也算漏跑。
 */
export async function expectedVersusActual(db: Queryable, scope: string, cycleId: string, expectedJobs: string[] = []): Promise<JobRun[]> {
  const rows = (await db.query<Record<string, unknown>>("select * from job_runs where scope = $1 and cycle_id = $2 order by job", [scope, cycleId])).rows;
  const out: JobRun[] = rows.map((r) => {
    const expected = r.expected === true || expectedJobs.includes(String(r.job));
    return JobRunSchema.parse({
      scope, cycleId, job: r.job, expected, status: r.status === "pending" && expected ? "missed" : r.status, reason: r.reason ?? null, finishedAt: iso(r.finished_at),
    });
  });
  for (const job of expectedJobs) if (!out.some((r) => r.job === job)) out.push({ scope, cycleId, job, expected: true, status: "missed", reason: "no-record", finishedAt: null });
  return out.sort((a, b) => (a.job < b.job ? -1 : 1));
}

/**
 * 本轮该做的都做完了吗（plan 1.4"心跳只在本轮该做的任务都做完后才发"、4.7）：每个应跑的任务要么成功（ok），
 * 要么查过、这一轮没有要做的事（skipped，plan 1.4"没有待处理项就跳过"）。推迟（deferred）没做完，漏跑、失败、中断都不算；
 * 至少要有一个应跑的任务。（第二次审查 F17）
 */
export const cycleHealthy = (runs: JobRun[]): boolean => {
  const expected = runs.filter((r) => r.expected);
  return expected.length > 0 && expected.every((r) => r.status === "ok" || r.status === "skipped");
};

// ── E1b 返修（收尾）：G-e1c-06（E1c 参考实现 console 状态页暂时直接读 job_runs） ──
// W-19 补充：状态页"异常"一块列出失败与中断的任务（plan 4.6 console:status）。只读，按时刻倒序，最多 limit 条（默认 20）：
//   - failed：任务返回失败；crashed：任务中断（runCycle 记的模拟中断或异常退出）；
//   - stuck：开始已超过 stuckMinutes（默认 30）分钟、还是 pending 没结束（runner 中途退出，没来得及记结果）；不到这个时长的可能正在跑，不列。
// 只给任务名、轮次、种类、简短原因、时刻和 produced_by，不给 details（可能带入参）。
export type JobIssue = { cycleId: string; job: string; kind: "failed" | "crashed" | "stuck"; reason: string | null; at: string | null; producedBy: string };

export async function jobIssues(db: Queryable, scope: string, now: Date, opts: { limit?: number; stuckMinutes?: number } = {}): Promise<JobIssue[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 200));
  const stuckBefore = new Date(now.getTime() - (opts.stuckMinutes ?? 30) * 60_000).toISOString();
  const rows = (await db.query<Record<string, unknown>>(
    `select cycle_id, job, status, reason, produced_by, coalesce(finished_at, started_at, created_at) as at
       from job_runs
      where scope = $1 and (status in ('failed', 'crashed') or (status = 'pending' and finished_at is null and coalesce(started_at, created_at) < $2))
      order by coalesce(finished_at, started_at, created_at) desc, job
      limit $3`,
    [scope, stuckBefore, limit],
  )).rows;
  return rows.map((r) => ({
    cycleId: String(r.cycle_id), job: String(r.job), kind: r.status === "pending" ? "stuck" : (r.status as "failed" | "crashed"),
    reason: r.reason === null || r.reason === undefined ? null : String(r.reason), at: iso(r.at), producedBy: String(r.produced_by),
  }));
}
