import { Secret, TOTP } from "otpauth";
import { markCommandExecuted, needsCode, verifiedCommands } from "@/lib/contracts/command";
import type { Queryable } from "@/lib/db/types";
import { enqueue } from "@/lib/notify/outbox";
import { SimulatedCrash, type JobContext, type JobDefinition } from "@/lib/runner/types";

// 最终审查 r15 F4：console 同一条合成指令"提交 → 核验 → 中断 → 恢复 → 生效"由同一条实际用例贯穿（只给测试用）。
// 原来的用例用一句 SQL 把指令直接标成已核验，核验本身、核验留下的凭证（占用的周期）和恢复后指令真的生效都没有证据。
// 这里给两个按计划写的替身任务，经地基的 runCycle 跑（job_runs 每轮都有记录）：
//   - console.commands（plan 4.6）：动态码按数据库写下的提交时间核验，前后各容许一个 30 秒周期；同一个事务里占用周期（totp_uses 唯一约束）、
//     更新连错次数（totp_locks）、改指令状态、删码；故障点 console.commands.after-verify-writes 在这些写入之后、提交之前（docs/wiring.md 场景约定·中断点）。
//   - follow.commands（plan 4.8"执行批准"，W-10）：只取已核验的批准指令（verifiedCommands），写批准名单、发通知、经 markCommandExecuted 回写，
//     同一个事务；故障点 follow.commands.after-apply 在写名单、发通知之后、回写之前。
// 两个替身只用地基的共享契约（W-10、W-04、job_runs、runner 的 SimulatedCrash），不代替 console、follow 板块的验收：它们交付时由各自的锁定用例验。
export const THREAD_TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const PERIOD_MS = 30_000;
const totp = (secret: string) => new TOTP({ secret: Secret.fromBase32(secret), digits: 6, period: 30, algorithm: "SHA1" });

/** 某一时刻的动态码（与 console 页面上发起人的验证器同一算法）。 */
export const totpCodeAt = (atMs: number, secret = THREAD_TOTP_SECRET): string => totp(secret).generate({ timestamp: atMs });
export const periodOf = (atMs: number): number => Math.floor(atMs / PERIOD_MS);

type Pending = { id: string; kind: string; submitted_at: Date | string; code: string | null };

export const consoleCommandsStandIn: JobDefinition = {
  name: "console.commands",
  module: "console",
  due: () => true,
  async run(ctx) {
    const secret = ctx.totpSecret();
    return ctx.db(async (q) => {
      const pending = (await q.query<Pending>(
        `select c.id, c.kind, c.submitted_at, s.code from commands c left join command_secrets s on s.scope = c.scope and s.command_id = c.id
          where c.scope = $1 and c.verify_status = 'pending' order by c.submitted_at, c.id for update of c`,
        [ctx.scope],
      )).rows;
      let verified = 0;
      let failed = 0;
      for (const c of pending) {
        let reason: string | null = null;
        let period: number | null = null;
        if (needsCode(c.kind as Parameters<typeof needsCode>[0])) {
          const base = periodOf(new Date(c.submitted_at).getTime());
          period = secret && c.code ? [base - 1, base, base + 1].find((p) => totpCodeAt(p * PERIOD_MS, secret) === c.code) ?? null : null;
          if (period === null) reason = "totp-wrong";
          else {
            const used = await q.query(
              "insert into totp_uses (scope, produced_by, period, command_id, used_at) values ($1, 'console.commands', $2, $3, $4) on conflict (scope, period) do nothing returning 1",
              [ctx.scope, period, c.id, ctx.now.toISOString()],
            );
            if ((used.rowCount ?? 0) !== 1) reason = "totp-replay";
          }
        }
        if (reason) {
          failed += 1;
          await q.query(
            `insert into totp_locks (scope, produced_by, failures, last_failure_at, updated_at) values ($1, 'console.commands', 1, $2, $2)
             on conflict (scope) do update set failures = totp_locks.failures + 1, last_failure_at = excluded.last_failure_at, updated_at = excluded.updated_at`,
            [ctx.scope, ctx.now.toISOString()],
          );
          await q.query("update commands set verify_status = 'failed', reason = $3 where scope = $1 and id = $2 and verify_status = 'pending'", [ctx.scope, c.id, reason]);
        } else {
          verified += 1;
          await q.query("update totp_locks set failures = 0, updated_at = $2 where scope = $1", [ctx.scope, ctx.now.toISOString()]);
          await q.query("update commands set verify_status = 'verified', verified_at = $3 where scope = $1 and id = $2 and verify_status = 'pending'", [ctx.scope, c.id, ctx.now.toISOString()]);
        }
        await q.query("delete from command_secrets where scope = $1 and command_id = $2", [ctx.scope, c.id]);
      }
      ctx.fault("console.commands.after-verify-writes");
      return { status: "ok" as const, details: { verified, failed } };
    });
  },
};

export const followCommandsStandIn: JobDefinition = {
  name: "follow.commands",
  module: "follow",
  due: () => true,
  async run(ctx) {
    return ctx.db(async (q) => {
      let applied = 0;
      for (const cmd of await verifiedCommands(q, ctx.scope, ctx.now, ["approve-follower"])) {
        const p = cmd.payload as { signerAddress?: unknown; email?: unknown };
        await q.query(
          `insert into followers (scope, produced_by, privy_user_id, signer_address, email, approved_at, status, command_id)
           values ($1, 'follow.commands', $2, $3, $4, $5, 'approved', $6) on conflict (scope, privy_user_id) do nothing`,
          [ctx.scope, cmd.target, String(p.signerAddress), String(p.email), ctx.now.toISOString(), cmd.id],
        );
        await enqueue(q, { scope: ctx.scope, eventKey: `command:${cmd.id}`, level: "immediate", template: "follower-approved-info", producedBy: "follow.commands" });
        ctx.fault("follow.commands.after-apply");
        const r = await markCommandExecuted(q, { scope: ctx.scope, commandId: cmd.id, status: "done", at: ctx.now });
        if (r.applied) applied += 1;
      }
      return { status: "ok" as const, details: { applied } };
    });
  },
};

/** runCycle 的任务上下文：后台角色的事务由调用方给（PGlite 或 PostgreSQL 服务容器上的 test_worker），crashAt 是这一轮要中断的点。 */
export function threadContext(input: {
  scope: string;
  cycleId: string;
  now: Date;
  db: <T>(fn: (q: Queryable) => Promise<T>) => Promise<T>;
  crashAt?: string;
  ensureRunnerLock?: () => Promise<boolean>;
}): JobContext {
  return {
    scope: input.scope,
    cycleId: input.cycleId,
    now: input.now,
    clock: { now: () => input.now },
    db: input.db,
    fault(point: string) {
      if (point === input.crashAt) throw new SimulatedCrash(point);
    },
    totpSecret: () => THREAD_TOTP_SECRET,
    ensureRunnerLock: input.ensureRunnerLock ?? (async () => true),
    scenario: { name: "first-batch-command-thread", step: input.cycleId, data: input.crashAt ? { crashAt: input.crashAt } : {} },
  } as unknown as JobContext;
}

/** 发起人经网页角色提交一条要动态码的批准指令：指令与码同一事务写（W-36），提交时间由数据库生成（plan 4.6）。 */
export async function submitApproval(webTx: <T>(fn: (q: Queryable) => Promise<T>) => Promise<T>, scope: string, input: { target: string; signerAddress: string; email: string; code: string }) {
  return webTx(async (q) => {
    const id = (await q.query<{ id: string }>(
      "insert into commands (scope, produced_by, kind, target, payload) values ($1, 'console.web', 'approve-follower', $2, $3::jsonb) returning id",
      [scope, input.target, JSON.stringify({ signerAddress: input.signerAddress, email: input.email })],
    )).rows[0]!.id;
    await q.query("insert into command_secrets (scope, produced_by, command_id, code) values ($1, 'console.web', $2, $3)", [scope, id, input.code]);
    return id;
  });
}
