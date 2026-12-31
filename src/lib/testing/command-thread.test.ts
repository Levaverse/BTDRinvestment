import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { runCycle } from "@/lib/runner/run-cycle";
import { consoleCommandsStandIn, followCommandsStandIn, periodOf, submitApproval, threadContext, totpCodeAt } from "./command-thread";
import { createTestDb, type TestDb } from "./pglite";

// 最终审查 r15 F4：console 同一条合成指令由同一条实际用例贯穿"提交 → 核验（动态码、占用周期、删码）→ 中断 → 恢复 → 生效（批准名单多一人）"，
// 每一轮都经地基的 runCycle，job_runs 里有记录。这一份不靠 TEST_POSTGRES_URL：本机 pnpm verify 在 PGlite 上跑，CI 的服务容器那一步也点名在 PostgreSQL 上跑。
// runner 会话级咨询锁的失效与换人、两条连接争同一行在 first-batch-shared.test.ts（只在 PostgreSQL 上跑），用的是同一对替身任务。
const SCOPE = "e2e-command-thread";
const TARGET = "did:privy:threadfollower000000000000";
const SIGNER = "0x00000000000000000000000000000000000000c7";
const EMAIL = "thread@example.invalid";
const JOBS = [consoleCommandsStandIn, followCommandsStandIn];

let db: TestDb;
const worker = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn);
const web = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_web", fn, { viewer: "owner" });
const rows = async <R,>(sql: string, params: unknown[] = []) => db.as("test_migrator", async (q) => (await q.query<R>(sql, params)).rows);
const cycle = (cycleId: string, crashAt?: string) => runCycle({ ctx: threadContext({ scope: SCOPE, cycleId, now: new Date(), db: worker, crashAt }), jobs: JOBS });
const jobRuns = (cycleId: string) => rows<{ job: string; status: string; reason: string | null }>(
  "select job, status, reason from job_runs where scope = $1 and cycle_id = $2 order by job", [SCOPE, cycleId]);
const command = async (id: string) => (await rows<{ verify_status: string; exec_status: string; verified_at: Date | null; reason: string | null }>(
  "select verify_status, exec_status, verified_at, reason from commands where scope = $1 and id = $2", [SCOPE, id]))[0]!;
const count = async (table: string, where: string, params: unknown[]) =>
  Number((await rows<{ n: string }>(`select count(*)::text as n from ${table} where scope = $1 and ${where}`, [SCOPE, ...params]))[0]!.n);

describe("console 同一条合成指令：提交 → 核验 → 中断 → 恢复 → 生效（最终审查 r15 F4，本机 verify 也跑）", () => {
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(async () => db?.close());

  it("同一条批准指令：核验事务中断整体回滚、码还在；重跑核验通过并留下凭证；执行中断不留名单；恢复后凭同一次核验执行一次，名单多一人；重放同一个码被拒", async () => {
    // 1. 提交：发起人用当前周期的码提交批准指令，指令与码同一事务写，提交时间由数据库生成。
    const code = totpCodeAt(Date.now());
    const id = await submitApproval(web, SCOPE, { target: TARGET, signerAddress: SIGNER, email: EMAIL, code });
    expect(await command(id)).toMatchObject({ verify_status: "pending", exec_status: "pending", verified_at: null });
    expect(await count("command_secrets", "command_id = $2", [id])).toBe(1);

    // 2. 第一轮：核验事务在写完之后、提交之前中断。整体回滚：指令仍待核验，周期没占，码还在，名单为空；job_runs 记 crashed，执行任务这一轮没跑（留 pending，查得出漏跑）。
    const c1 = await cycle("thread-1", "console.commands.after-verify-writes");
    expect(c1.jobs).toEqual([{ job: "console.commands", status: "crashed", reason: "SimulatedCrash" }]);
    expect(await jobRuns("thread-1")).toEqual([
      { job: "console.commands", status: "crashed", reason: "SimulatedCrash" },
      { job: "follow.commands", status: "pending", reason: null },
    ]);
    expect(await command(id)).toMatchObject({ verify_status: "pending", verified_at: null });
    expect(await count("totp_uses", "command_id = $2", [id])).toBe(0);
    expect(await count("command_secrets", "command_id = $2", [id])).toBe(1);
    expect(await count("followers", "privy_user_id = $2", [TARGET])).toBe(0);

    // 3. 第二轮：核验通过，留下凭证（verified_at、占用的周期、码已删）；执行写完名单和通知之后、回写之前中断：名单、通知都回滚，指令仍待执行。
    const c2 = await cycle("thread-2", "follow.commands.after-apply");
    expect(c2.jobs).toEqual([
      { job: "console.commands", status: "ok", reason: null },
      { job: "follow.commands", status: "crashed", reason: "SimulatedCrash" },
    ]);
    const afterVerify = await command(id);
    expect(afterVerify).toMatchObject({ verify_status: "verified", exec_status: "pending" });
    expect(afterVerify.verified_at).not.toBeNull();
    const uses = await rows<{ period: string; command_id: string }>("select period::text as period, command_id from totp_uses where scope = $1", [SCOPE]);
    expect(uses).toHaveLength(1);
    expect(uses[0]!.command_id).toBe(id);
    expect(Math.abs(Number(uses[0]!.period) - periodOf(Date.now()))).toBeLessThanOrEqual(2);
    expect(await count("command_secrets", "command_id = $2", [id])).toBe(0);
    expect(await count("followers", "privy_user_id = $2", [TARGET])).toBe(0);
    expect(await count("notifications", "event_key = $2", [`command:${id}`])).toBe(0);

    // 4. 第三轮（恢复）：不再核验（verified_at 不变、周期仍只占一个），凭同一次核验执行一次：名单多一人、通知一条、指令执行完。
    const c3 = await cycle("thread-3");
    expect(c3.jobs).toEqual([
      { job: "console.commands", status: "ok", reason: null },
      { job: "follow.commands", status: "ok", reason: null },
    ]);
    expect(await jobRuns("thread-3")).toEqual([
      { job: "console.commands", status: "ok", reason: null },
      { job: "follow.commands", status: "ok", reason: null },
    ]);
    const done = await command(id);
    expect(done).toMatchObject({ verify_status: "verified", exec_status: "done" });
    expect(new Date(done.verified_at!).toISOString()).toBe(new Date(afterVerify.verified_at!).toISOString());
    expect(await count("totp_uses", "true", [])).toBe(1);
    const approved = await rows<Record<string, unknown>>("select privy_user_id, signer_address, email, status, produced_by, command_id from followers where scope = $1", [SCOPE]);
    expect(approved).toEqual([{ privy_user_id: TARGET, signer_address: SIGNER, email: EMAIL, status: "approved", produced_by: "follow.commands", command_id: id }]);
    expect(await count("notifications", "event_key = $2", [`command:${id}`])).toBe(1);

    // 5. 再跑一轮：什么都不变。
    await cycle("thread-4");
    expect(await count("followers", "true", [])).toBe(1);
    expect(await count("notifications", "event_key = $2", [`command:${id}`])).toBe(1);
    expect((await rows<{ details: unknown }>("select details from job_runs where scope = $1 and cycle_id = 'thread-4' and job = 'follow.commands'", [SCOPE]))[0]!.details).toEqual({ applied: 0 });

    // 6. 重放：另一条批准指令带同一个码（同一周期已被占用）被拒，连错次数加一，码删掉，不执行。写错的码同样被拒。
    const replay = await submitApproval(web, SCOPE, { target: "did:privy:threadreplay00000000000000", signerAddress: SIGNER, email: EMAIL, code });
    const valid = new Set([-1, 0, 1, 2].map((d) => totpCodeAt(Date.now() + d * 30_000)));
    const wrongCode = ["000000", "111111", "222222", "333333", "444444"].find((c) => !valid.has(c))!;
    const wrong = await submitApproval(web, SCOPE, { target: "did:privy:threadwrong000000000000000", signerAddress: SIGNER, email: EMAIL, code: wrongCode });
    await cycle("thread-5");
    expect(await command(replay)).toMatchObject({ verify_status: "failed", exec_status: "pending", reason: "totp-replay" });
    expect(await command(wrong)).toMatchObject({ verify_status: "failed", exec_status: "pending", reason: "totp-wrong" });
    expect(await count("command_secrets", "true", [])).toBe(0);
    expect((await rows<{ failures: number }>("select failures from totp_locks where scope = $1", [SCOPE]))[0]!.failures).toBe(2);
    expect(await count("followers", "true", [])).toBe(1);
    // 日志与 job_runs 里只出现状态，不出现码（plan 4.6）。
    const recorded = JSON.stringify(await rows("select reason, details from job_runs where scope = $1", [SCOPE]));
    expect(recorded).not.toContain(code);
  });

  it("first-batch-shared.test.ts 的 console 用例用同一对替身任务经 runCycle 核验与执行，不再用 SQL 直接把指令标成已核验", () => {
    const shared = readFileSync(join(process.cwd(), "src/lib/testing/first-batch-shared.test.ts"), "utf8");
    expect(shared).not.toMatch(/update commands set verify_status/);
    expect(shared).toMatch(/consoleCommandsStandIn/);
    expect(shared).toMatch(/followCommandsStandIn/);
    expect(shared).toMatch(/runCycle\(/);
  });
});
