import { enqueueAt } from "@/lib/notify/outbox";
import { cycleHealthy, expectedVersusActual } from "@/lib/runner/job-runs";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { consecutiveFailures, easternDayBounds, FAILURE_LIMIT, JOBS } from "./shared";

// notify.heartbeat（plan 4.7，W-18、W-19）：
//   - 只在 job_runs 里本轮应跑的任务（心跳自己除外）都成功、而且跨事件的连续明确失败不到 3 次时发成功心跳；
//     否则发 /fail（HC-03），由 Healthchecks 从它自己的邮箱告警，任务记 failed（fail 被收下也一样）。
//   - Healthchecks 对错误地址也返回 200，正文必须正好是 OK；否则当作没送到，记为心跳失败（任务 failed），
//     并写一条状态级通知 heartbeat-failed（CR-002；状态页上看得到由 console:status 证明）。同一天只写一条。
export async function runHeartbeat(ctx: JobContext): Promise<JobResult> {
  const { runs, failures } = await ctx.db(async (db) => ({
    runs: (await expectedVersusActual(db, ctx.scope, ctx.cycleId)).filter((r) => r.job !== JOBS.heartbeat),
    failures: await consecutiveFailures(db, ctx.scope),
  }), { readOnly: true });
  const jobsHealthy = cycleHealthy(runs);
  const deliveryHealthy = failures < FAILURE_LIMIT;
  const kind = jobsHealthy && deliveryHealthy ? "ok" : "fail";
  const why = !jobsHealthy ? "jobs-not-healthy" : !deliveryHealthy ? "delivery-failing" : null;
  const beat = await ctx.adapters.heartbeat.ping(kind);
  const details = { beat: kind, delivered: beat.delivered, consecutiveFailures: failures, ...(why ? { why } : {}) };
  if (!beat.delivered) {
    const { date } = easternDayBounds(ctx.now);
    await ctx.db((db) =>
      enqueueAt(db, {
        scope: ctx.scope, eventKey: `heartbeat-failed:${date}`, level: "status", template: "heartbeat-failed",
        params: { summary: "心跳没有送到", beat: kind, cycle: ctx.cycleId.slice(0, 200) }, producedBy: JOBS.heartbeat,
      }, ctx.now),
    );
    return { status: "failed", reason: "heartbeat-not-delivered", details };
  }
  // 只有健康轮次的成功心跳送达才算 ok；fail 心跳被 Healthchecks 收下也记 failed，发布门禁（heartbeatSince）不会把告警当成绿灯。
  if (why) return { status: "failed", reason: why, details };
  return { status: "ok", details };
}
