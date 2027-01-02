import type { JobDefinition, JobResult } from "@/lib/runner/types";
import { AlreadyHandled, consoleCommands, executeOne } from "./execute";
import { cleanupCodes, JOB as COMMANDS_JOB, pendingCommandIds, verifyOne, type VerifyOutcome } from "./verify";

// console 板块的任务（docs/wiring.md 任务名表）：任务名也是它写入的行的 produced_by。
//   console.commands       核验网页提交的指令（动态码），再执行归 console 的指令（暂停、恢复、稍后、拒绝、卖出确认、主动卖出）。
//   console.codes-cleanup  删掉超过 2 小时的动态码。
// 排程（plan 1.4）：处理网页指令的那一轮（常规时段每 5 分钟，其他时间每小时）都跑，由 runner 决定唤醒频率，所以 due 恒为真。

const commandsJob: JobDefinition = {
  name: COMMANDS_JOB,
  module: "console",
  due: () => true,
  async run(ctx): Promise<JobResult> {
    const ids = await ctx.db((db) => pendingCommandIds(db, ctx.scope), { readOnly: true });
    ctx.fault(`${COMMANDS_JOB}.after-claim`);
    const counts: Record<VerifyOutcome, number> = { verified: 0, failed: 0, expired: 0, locked: 0, gone: 0, "no-secret": 0, unstable: 0 };
    for (const id of ids) counts[await ctx.db((db) => verifyOne(db, ctx, id))] += 1;
    const executed = { done: 0, confirmed: 0, failed: 0, skipped: 0 };
    const commands = await ctx.db((db) => consoleCommands(db, ctx.scope, ctx.now), { readOnly: true });
    for (const cmd of commands) {
      try {
        executed[(await ctx.db((db) => executeOne(db, ctx, cmd))).result] += 1;
      } catch (error) {
        // 回写执行结果时指令已被别处处理（not-pending）：这一条的事务已撤回，记跳过。
        if (!(error instanceof AlreadyHandled)) throw error;
        executed.skipped += 1;
      }
    }
    const details = { verify: counts, execute: executed };
    // 生产要求有动态码密钥；没配时要动态码的指令留在待核验，任务记失败，心跳因此不发（plan 4.7）。
    if (counts["no-secret"] > 0) return { status: "failed", reason: "totp-secret-missing", details };
    return { status: "ok", details };
  },
};

const cleanupJob: JobDefinition = {
  name: "console.codes-cleanup",
  module: "console",
  due: () => true,
  async run(ctx): Promise<JobResult> {
    const removed = await ctx.db((db) => cleanupCodes(db, ctx.scope, ctx.now));
    return { status: "ok", details: { removed } };
  },
};

export const jobs: JobDefinition[] = [commandsJob, cleanupJob];
