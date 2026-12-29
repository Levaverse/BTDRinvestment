import { assertEnv } from "@/lib/env/validate";
import { runCycle, shortReason } from "@/lib/runner/run-cycle";
import { acquireRunnerLock, lockUrlProblem } from "@/lib/runner/lock";
import { lastCycle, missedSlots, recordMissedSlots } from "@/lib/runner/missed";
import { allJobs } from "@/lib/runner/registry";
import { liveContext } from "./context";

// 生产 runner 的一轮（systemd 定时器每 5 分钟启动一次，btdr-runner.service）。
// 先取会话级咨询锁，取不到就退出（同一时间只允许一个 runner，plan 1.4）；各任务的 due() 按美东时间决定这一轮跑不跑。
// 输出只有任务名、状态和简短原因，不打印连接串、密钥或动态码。
async function main(): Promise<number> {
  if (process.env.RUNNER_ENV !== "production") {
    console.error("[runner] RUNNER_ENV 不是 production：只在 systemd 单元里运行");
    return 2;
  }
  assertEnv();
  const problem = lockUrlProblem(process.env.WORKER_LOCK_DATABASE_URL);
  if (problem) {
    console.error(`[runner] WORKER_LOCK_DATABASE_URL：${problem}`);
    return 2;
  }
  const lock = await acquireRunnerLock(process.env.WORKER_LOCK_DATABASE_URL);
  if (!lock) {
    console.log("[runner] 另一个 runner 持有锁，本轮跳过");
    return 0;
  }
  try {
    const ctx = liveContext({ now: new Date(), ensureRunnerLock: () => lock.held() });
    const jobs = allJobs();
    // 上一轮之后错过的 5 分钟时刻（上一轮还没跑完、或 runner 停着）先登记成应跑未跑，漏跑查得出来（第四次审查 F24）。
    try {
      const recorded = await ctx.db(async (db) => {
        const last = await lastCycle(db, ctx.scope, ctx.cycleId);
        if (!last) return 0;
        return recordMissedSlots(db, ctx.scope, missedSlots({ last: last.at, lastFinished: last.finished, now: ctx.now, jobs, base: ctx }), ctx.now);
      });
      if (recorded) console.log(`[runner] ${ctx.cycleId} missed-slots ${recorded}`);
    } catch (error) {
      console.error(`[runner] ${ctx.cycleId} missed-slots not recorded ${shortReason(error)}`);
    }
    const report = await runCycle({ ctx, jobs });
    for (const j of report.jobs) console.log(`[runner] ${report.cycleId} ${j.job} ${j.status}${j.reason ? " " + j.reason : ""}`);
    console.log(`[runner] ${report.cycleId} requests ${JSON.stringify(report.requests ?? {})}`);
    return report.jobs.some((j) => j.status === "failed" || j.status === "crashed") ? 1 : 0;
  } finally {
    await lock.release();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`[runner] 未处理的错误：${shortReason(error)}`);
    process.exit(1);
  },
);
