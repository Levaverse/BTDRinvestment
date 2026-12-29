import { DatabaseUnavailableError } from "@/lib/db/types";
import type { Queryable } from "@/lib/db/types";
import { allJobs } from "./registry";
import { Deferred, SimulatedCrash, type JobContext, type JobDefinition, type JobResult } from "./types";

// 测试和生产跑同一个 runCycle，只换适配器和时钟（plan 1.1 第 4 条）。
// 每轮先把应跑的任务写进 job_runs，再逐个记结果，所以漏跑查得出来；每个任务可重复运行。
export type CycleInput = {
  ctx: JobContext;
  /** 只跑这些任务（场景用）；不给就按各任务的 due() 判断。 */
  only?: string[];
  jobs?: JobDefinition[];
};

export type CycleReport = { cycleId: string; jobs: Array<{ job: string; status: string; reason: string | null }> };

const SECRETISH = /(postgres(ql)?:\/\/\S+|Bearer\s+\S+|[A-Za-z0-9+/]{40,}={0,2})/g;
export function shortReason(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return raw.replace(SECRETISH, "[redacted]").slice(0, 200);
}

async function markExpected(db: Queryable, ctx: JobContext, names: string[]) {
  for (const job of names) {
    await db.query(
      "insert into job_runs (scope, produced_by, cycle_id, job, expected, status) values ($1, 'foundation.run-cycle', $2, $3, true, 'pending') on conflict (scope, cycle_id, job) do nothing",
      [ctx.scope, ctx.cycleId, job],
    );
  }
}

async function finish(db: Queryable, ctx: JobContext, job: string, status: string, result: JobResult | null, reason: string | null) {
  const updated = await db.query(
    `update job_runs set status = $4, reason = $5, details = $6::jsonb, started_at = coalesce(started_at, $7), finished_at = $8
      where scope = $1 and cycle_id = $2 and job = $3`,
    [ctx.scope, ctx.cycleId, job, status, reason, JSON.stringify(result?.details ?? {}), ctx.now.toISOString(), new Date().toISOString()],
  );
  // 一行都没改到（应跑记录不见了）也是没记下结果，交给调用方按失败处理（第三次审查 F10）。
  if ((updated.rowCount ?? 0) !== 1) throw new Error("job_runs 没有改到这个任务的那一行");
}

export async function runCycle(input: CycleInput): Promise<CycleReport> {
  const { ctx } = input;
  const registry = input.jobs ?? allJobs();
  let selected: JobDefinition[];
  if (input.only) {
    const missing = input.only.filter((name) => !registry.some((j) => j.name === name));
    if (missing.length) throw new Error("场景要跑的任务不存在：" + missing.join("、"));
    selected = input.only.map((name) => registry.find((j) => j.name === name) as JobDefinition);
  } else {
    selected = registry.filter((j) => j.due(ctx));
  }
  await ctx.db((db) => markExpected(db, ctx, selected.map((j) => j.name)));
  const report: CycleReport = { cycleId: ctx.cycleId, jobs: [] };
  for (const job of selected) {
    let status: string;
    let reason: string | null = null;
    let result: JobResult | null = null;
    try {
      result = await job.run(ctx);
      status = result.status;
      reason = result.reason ?? null;
    } catch (error) {
      if (error instanceof SimulatedCrash) status = "crashed";
      else if (error instanceof Deferred) status = "deferred";
      else status = "failed";
      reason = error instanceof DatabaseUnavailableError ? `db-${error.kind}` : shortReason(error);
    }
    try {
      await ctx.db((db) => finish(db, ctx, job.name, status, result, reason));
    } catch {
      // 记不下结果：库里保留 pending（心跳按"漏跑"处理），这一轮的报告也记失败，生产入口以非零退出（第二次审查 F16）。
      status = "failed";
      reason = "result-not-recorded";
    }
    report.jobs.push({ job: job.name, status, reason });
    if (status === "crashed") break;
  }
  return report;
}
