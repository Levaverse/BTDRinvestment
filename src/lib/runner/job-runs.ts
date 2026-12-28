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

/** 某一轮的应跑与实跑对照。expectedJobs 给出时，连 job_runs 里一行都没有的任务也算漏跑。 */
export async function expectedVersusActual(db: Queryable, scope: string, cycleId: string, expectedJobs: string[] = []): Promise<JobRun[]> {
  const rows = (await db.query<Record<string, unknown>>("select * from job_runs where scope = $1 and cycle_id = $2 order by job", [scope, cycleId])).rows;
  const out: JobRun[] = rows.map((r) =>
    JobRunSchema.parse({
      scope, cycleId, job: r.job, expected: r.expected === true, status: r.status === "pending" && r.expected === true ? "missed" : r.status, reason: r.reason ?? null, finishedAt: iso(r.finished_at),
    }),
  );
  for (const job of expectedJobs) if (!out.some((r) => r.job === job)) out.push({ scope, cycleId, job, expected: true, status: "missed", reason: "no-record", finishedAt: null });
  return out.sort((a, b) => (a.job < b.job ? -1 : 1));
}

/** 本轮该做的都成功了吗（推迟、跳过不算失败；漏跑、失败、中断都算）。 */
export const cycleHealthy = (runs: JobRun[]): boolean => runs.length > 0 && runs.every((r) => !r.expected || ["ok", "skipped", "deferred"].includes(r.status));
