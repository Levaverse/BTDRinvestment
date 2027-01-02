import type { Queryable } from "@/lib/db/types";
import { enqueue } from "@/lib/notify/outbox";
import type { JobContext } from "@/lib/runner/types";
import { CommandKind, markCommandExecuted } from "@/lib/contracts/command";
import { needsCode } from "./kinds";
import { SnapshotUnstable } from "./snapshot";
import { payoutCommandStale } from "./submit";
import { checkCode } from "./totp";

// 指令核验（plan 4.6）。每条指令一个事务：占用这个周期（totp_uses 唯一约束）、更新连错次数、改指令状态、删掉存下的码。
// 中断就整体回滚，重跑结果一样。
//
// 锁的次序（审查 r3 F3）：runner 里 console 的路径——核验（verifyOne）、清码（cleanupCodes）、执行（execute.ts#executeOne）——
// 都先取同一个范围级事务锁（lockConsoleScope，pg_advisory_xact_lock，写法同 submit.ts 的限速锁）；同时碰指令和动态码的核验、清码再按固定次序锁行：
//   ① 范围锁 → ② commands（多行时按 id 升序）→ ③ command_secrets → ④ totp_locks → ⑤ totp_uses。
// 同一范围的这几条路径因此完全串行：两轮同时处理同一条过期记录时，后到的一方在①等前一方提交，再读到它提交后的状态（已过期、码已删），
// 不会互等成死锁，也不会重复记过期或重复执行。原来清码先删码（锁码行）再改指令、核验先锁指令再删码，次序相反会死锁。
export const JOB = "console.commands";
export const MAX_FAILURES = 5;
export const LOCK_MS = 60 * 60 * 1000;
/** 动态码最多存 2 小时（plan 4.6）。 */
export const CODE_TTL_MS = 2 * 60 * 60 * 1000;
const CODE_CLEANED = "code-cleaned-up";
const codeCutoff = (now: Date): string => new Date(now.getTime() - CODE_TTL_MS).toISOString();

/** unstable：付款单复核的依据几次重读都没稳定下来（snapshot.ts），什么都不写，留到下一轮。 */
export type VerifyOutcome = "verified" | "failed" | "expired" | "locked" | "gone" | "no-secret" | "unstable";

/** ① 范围级事务锁：核验、清码、执行共用，事务结束自动释放。 */
export async function lockConsoleScope(db: Queryable, scope: string): Promise<void> {
  await db.query("select pg_advisory_xact_lock(hashtextextended('console-commands:' || $1, 0))", [scope]);
}

type CommandRow = { id: string; kind: string; target: string | null; payload: unknown; submitted_at: Date | string };
type LockRow = { failures: number; locked_until: Date | string | null };

const ms = (v: Date | string | null): number | null => (v === null ? null : new Date(v).getTime());

/** 领到待核验的指令：只给编号，按提交时间。 */
export async function pendingCommandIds(db: Queryable, scope: string): Promise<string[]> {
  const r = await db.query<{ id: string }>("select id from commands where scope = $1 and verify_status = 'pending' order by submitted_at, id", [scope]);
  return r.rows.map((x) => x.id);
}

/** 核验一条指令；在调用方给的事务里做，ctx.fault 在写完、提交前给中断点。 */
export async function verifyOne(db: Queryable, ctx: Pick<JobContext, "scope" | "now" | "fault" | "totpSecret">, id: string): Promise<VerifyOutcome> {
  const scope = ctx.scope;
  await lockConsoleScope(db, scope);
  // ② 指令行。
  const cmd = (await db.query<CommandRow>("select id, kind, target, payload, submitted_at from commands where scope = $1 and id = $2 and verify_status = 'pending' for update", [scope, id])).rows[0];
  if (!cmd) return "gone";
  const kind = CommandKind.safeParse(cmd.kind);
  const now = ctx.now.toISOString();

  // 码的存放期限（plan 4.6"超过 2 小时的码删掉"，审查 r2 F2）：先判，再看别的。runner 停跑超过两小时后恢复，积压的指令要在这一条的事务里
  // 原子地删码、记过期、跳过执行，不能先核验放行、再由清理任务删码。期限与 cleanupCodes 同一口径（码的 created_at 早于 now − 2 小时）。
  // 没到期限的照旧按提交时刻验码（下面 checkCode 用 submitted_at），runner 晚一点处理不影响提交时正确的码。
  // ③ 码行。
  const aged = await db.query("delete from command_secrets where scope = $1 and command_id = $2 and created_at < $3 returning id", [scope, id, codeCutoff(ctx.now)]);
  if (aged.rows.length > 0) {
    await db.query("update commands set verify_status = 'expired', verified_at = null, reason = $3 where scope = $1 and id = $2", [scope, id, CODE_CLEANED]);
    await markCommandExecuted(db, { scope, commandId: id, status: "skipped", reason: CODE_CLEANED, at: ctx.now });
    ctx.fault(`${JOB}.after-verify-writes`);
    return "expired";
  }

  // 付款单指令在核验时按这一刻的付款单再复核一次（审查 r1 F1，submit.ts#payoutCommandStale）：提交之后付款单变了（作废换版、状态改了）的，
  // 付款凭证的交易编号提交之后已被别的付款单核销、或被先到的凭证占着的（审查 r3 F2），都不放行、不交给执行方；码不比、不占周期、不算连错，码照样删。
  // 复核依据几次重读都没稳定下来：这时还什么都没写，原样留到下一轮。
  let stale: string | null = null;
  try {
    stale = kind.success ? await payoutCommandStale(db, scope, { id, kind: kind.data, target: cmd.target, payload: cmd.payload, submittedAt: new Date(cmd.submitted_at) }) : null;
  } catch (error) {
    if (error instanceof SnapshotUnstable) return "unstable";
    throw error;
  }
  if (stale !== null) {
    await db.query("update commands set verify_status = 'failed', verified_at = null, reason = $3 where scope = $1 and id = $2", [scope, id, stale]);
    await markCommandExecuted(db, { scope, commandId: id, status: "skipped", reason: stale, at: ctx.now });
    await db.query("delete from command_secrets where scope = $1 and command_id = $2", [scope, id]);
    ctx.fault(`${JOB}.after-verify-writes`);
    return "failed";
  }

  if (kind.success && !needsCode(kind.data)) {
    await db.query("update commands set verify_status = 'verified', verified_at = $3, reason = null where scope = $1 and id = $2", [scope, id, now]);
    await db.query("delete from command_secrets where scope = $1 and command_id = $2", [scope, id]);
    ctx.fault(`${JOB}.after-verify-writes`);
    return "verified";
  }

  const secret = ctx.totpSecret();
  if (!secret) return "no-secret";
  const stored = (await db.query<{ code: string }>("select code from command_secrets where scope = $1 and command_id = $2 for update", [scope, id])).rows[0];
  await db.query("insert into totp_locks (scope, produced_by) values ($1, $2) on conflict (scope) do nothing", [scope, JOB]);
  const lock = (await db.query<LockRow>("select failures, locked_until from totp_locks where scope = $1 for update", [scope])).rows[0] ?? { failures: 0, locked_until: null };
  const submitted = new Date(cmd.submitted_at);
  const submittedMs = submitted.getTime();
  const lockedUntil = ms(lock.locked_until);

  let status: Exclude<VerifyOutcome, "gone" | "no-secret">;
  let reason: string | null = null;
  if (!kind.success) {
    status = "failed";
    reason = "unknown-kind";
  } else if (lockedUntil !== null && submittedMs < lockedUntil) {
    // 连错 5 次锁 1 小时，按提交时间算；锁着的时候正确的码也拒绝，不算连错。
    status = "locked";
    reason = "totp-locked";
  } else if (!stored) {
    status = "failed";
    reason = "code-missing";
  } else {
    const check = checkCode(secret, stored.code, submittedMs);
    if (check.kind === "match") {
      const used = await db.query(
        "insert into totp_uses (scope, produced_by, period, command_id, used_at) values ($1, $2, $3, $4, $5) on conflict (scope, period) do nothing returning id",
        [scope, JOB, check.period, id, now],
      );
      if (used.rows.length === 1) {
        status = "verified";
        await db.query("update totp_locks set failures = 0, locked_until = null, updated_at = $2 where scope = $1", [scope, now]);
      } else {
        // 同一个周期的码已经核验过一条：再用一次被拒（防重放）。
        status = "failed";
        reason = "code-reused";
      }
    } else {
      status = check.kind === "expired" ? "expired" : "failed";
      reason = check.kind === "expired" ? "code-expired-at-submit" : "code-wrong";
      // 锁已经过期的，重新数连错。
      const lockExpired = lockedUntil !== null && submittedMs >= lockedUntil;
      const before = lockExpired ? 0 : lock.failures;
      const failures = before + 1;
      const triggers = failures >= MAX_FAILURES && before < MAX_FAILURES;
      const newLock = triggers ? submittedMs + LOCK_MS : lockExpired ? null : lockedUntil;
      await db.query("update totp_locks set failures = $2, last_failure_at = $3, locked_until = $4, updated_at = $5 where scope = $1", [
        scope,
        failures,
        submitted.toISOString(),
        newLock === null ? null : new Date(newLock).toISOString(),
        now,
      ]);
      if (triggers && newLock !== null) {
        const until = new Date(newLock);
        await enqueue(db, {
          scope,
          eventKey: `totp-locked:${until.getTime()}`,
          level: "immediate",
          template: "totp-locked",
          params: { lockedUntil: until.toISOString(), failures },
          producedBy: JOB,
        });
      }
    }
  }
  // 核验结果由 console.commands 自己写（W-10 补充）；没通过的指令不会执行，执行结果经 markCommandExecuted 记跳过（G-e1c-02）。
  await db.query("update commands set verify_status = $3, verified_at = $4, reason = $5 where scope = $1 and id = $2", [scope, id, status, status === "verified" ? now : null, reason]);
  if (status !== "verified") await markCommandExecuted(db, { scope, commandId: id, status: "skipped", reason: reason ?? status, at: ctx.now });
  // 成功、失败、过期、锁定，都要删码（plan 4.6）。
  await db.query("delete from command_secrets where scope = $1 and command_id = $2", [scope, id]);
  ctx.fault(`${JOB}.after-verify-writes`);
  return status;
}

/**
 * 删掉超过 2 小时的码（plan 4.6）；对应的指令还没核验的，记"过期"，不会再被核验。
 * 锁次序同 verifyOne（审查 r3 F3）：① 范围锁 → ② 对应的指令行（按 id 升序）→ ③ 删码 → 改指令状态。
 */
export async function cleanupCodes(db: Queryable, scope: string, now: Date): Promise<number> {
  const cutoff = codeCutoff(now);
  await lockConsoleScope(db, scope);
  const agedIds = (await db.query<{ command_id: string }>("select command_id from command_secrets where scope = $1 and created_at < $2 order by command_id", [scope, cutoff])).rows.map((r) => r.command_id);
  if (agedIds.length === 0) return 0;
  await db.query("select id from commands where scope = $1 and id = any($2::uuid[]) order by id for update", [scope, agedIds]);
  const old = await db.query<{ command_id: string }>("delete from command_secrets where scope = $1 and command_id = any($2::uuid[]) and created_at < $3 returning command_id", [scope, agedIds, cutoff]);
  const ids = old.rows.map((r) => r.command_id);
  if (ids.length > 0) {
    const expired = await db.query<{ id: string }>(
      "update commands set verify_status = 'expired', reason = $3 where scope = $1 and id = any($2::uuid[]) and verify_status = 'pending' returning id",
      [scope, ids, CODE_CLEANED],
    );
    for (const r of expired.rows) await markCommandExecuted(db, { scope, commandId: r.id, status: "skipped", reason: CODE_CLEANED, at: now });
  }
  return ids.length;
}
