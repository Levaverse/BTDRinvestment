import { DatabaseUnavailableError } from "@/lib/db/types";
import type { Queryable } from "@/lib/db/types";
import { egressCountsSince, egressSnapshot } from "@/lib/adapters/http";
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

export type CycleReport = { cycleId: string; jobs: Array<{ job: string; status: string; reason: string | null }>; requests?: { real: Record<string, number>; blocked: Record<string, number> } };

/** 每轮的分服务请求数记在这个任务名下（expected = false，不算应跑任务，心跳不看它）。只给 live 范围落库：e2e 场景全是 Mock，真实请求数恒为 0。 */
export const REQUEST_COUNTS_JOB = "foundation.request-counts";

/**
 * 写进 job_runs、runner 日志和调试接口的失败原因（plan 3.1"简短原因"、4.6"只出现状态，不出现码"）。
 * 只留受控的类别，不截取异常原文再挑着打码（第四次审查 F21、第三次审查 F11：otp=123456、短口令都会原样留下）：
 * 错误的类名，加上消息本身就是一个原因代码的情况（一个词，小写字母开头，由字母数字和 - _ . : 连起来，不超过 60 字符，
 * 没有连着 4 位以上的数字，例如 result-not-recorded、http-404）。别的消息一律不要。
 */
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9]{0,40}$/;
const REASON_CODE = /^[a-z][a-z0-9]*(?:[-_.:][a-z0-9]+)*$/;
export function shortReason(error: unknown): string {
  const name = error instanceof Error && SAFE_NAME.test(error.name) ? error.name : "Error";
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const code = message.length <= 60 && REASON_CODE.test(message) && !/\d{4,}/.test(message) ? message : "";
  return code ? `${name}: ${code}` : name;
}

/**
 * 先登记本轮应跑的任务。同一个 cycleId 重跑时（任务可重复运行），把上次的结果清回 pending：本轮的结果要由本轮写回，
 * 写回失败时库里留下的是"漏跑"，不是上一次的成功（第四次审查 F23）。
 */
async function markExpected(db: Queryable, ctx: JobContext, names: string[]) {
  for (const job of names) {
    await db.query(
      `insert into job_runs (scope, produced_by, cycle_id, job, expected, status) values ($1, 'foundation.run-cycle', $2, $3, true, 'pending')
       on conflict (scope, cycle_id, job) do update set expected = true, status = 'pending', reason = null, details = '{}'::jsonb, started_at = null, finished_at = null`,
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
  const egressBefore = egressSnapshot();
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
  // 每轮记下各服务的实际请求数（plan 3.1，第三次审查 F18）：写进报告（生产入口打印到日志），live 范围另落库一行，进程退出也留得下。
  report.requests = egressCountsSince(egressBefore);
  if (ctx.scope === "live") {
    try {
      await ctx.db((db) =>
        db.query(
          `insert into job_runs (scope, produced_by, cycle_id, job, expected, status, details, started_at, finished_at) values ($1, 'foundation.run-cycle', $2, $3, false, 'ok', $4::jsonb, $5, $6)
           on conflict (scope, cycle_id, job) do update set details = excluded.details, finished_at = excluded.finished_at`,
          [ctx.scope, ctx.cycleId, REQUEST_COUNTS_JOB, JSON.stringify(report.requests), ctx.now.toISOString(), new Date().toISOString()],
        ),
      );
    } catch {
      report.jobs.push({ job: REQUEST_COUNTS_JOB, status: "failed", reason: "result-not-recorded" });
    }
  }
  return report;
}
