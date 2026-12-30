import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { iso, isoInstant, IsoTime, Scope } from "./common";

// Command：console 提供（网页只写指令），trading、rules、follow 使用（W-10）。核验由 runner 做。
export const CommandKind = z.enum([
  "sell", "later", "reject", "pause", "resume", "manual-sell",
  "approve-follower", "revoke-follower", "end-follow", "assign-transfer", "moved-in", "payout-proof", "payout-readdress", "settle-manually",
]);
export const CommandSchema = z.object({
  scope: Scope,
  id: z.string().uuid(),
  kind: CommandKind,
  target: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  submittedAt: IsoTime,
  verifyStatus: z.enum(["pending", "verified", "failed", "expired", "locked"]),
  execStatus: z.enum(["pending", "done", "failed", "skipped"]),
  verifiedAt: IsoTime.nullable(),
});
export type Command = z.infer<typeof CommandSchema>;

type Row = Record<string, unknown>;
export function toCommand(scope: string, r: Row): Command {
  return CommandSchema.parse({
    scope, id: r.id, kind: r.kind, target: r.target ?? null, payload: (r.payload as Record<string, unknown>) ?? {}, submittedAt: iso(r.submitted_at), verifyStatus: r.verify_status, execStatus: r.exec_status, verifiedAt: iso(r.verified_at),
  });
}

/** 卖出确认（plan 2.6 第 4 项"确认已核验、没用过、没过期"、4.6 console:bound）必须带有效期。 */
const NEEDS_EXPIRY: ReadonlyArray<z.infer<typeof CommandKind>> = ["sell", "manual-sell"];

/** 已核验、还没执行、没过期（payload.expiresAt）的指令；未核验、过期、已用的不返回。卖出确认缺有效期也不返回。 */
export async function verifiedCommands(db: Queryable, scope: string, now: Date, kinds?: Array<z.infer<typeof CommandKind>>): Promise<Command[]> {
  const found = await db.query<Row>(
    "select * from commands where scope = $1 and verify_status = 'verified' and exec_status = 'pending' and ($2::text[] is null or kind = any($2::text[])) order by submitted_at, id",
    [scope, kinds ?? null],
  );
  return found.rows
    .map((r) => toCommand(scope, r))
    .filter((c) => {
      // 卖出确认必须写有效期；别的指令没写才算不限期。写了就必须是读得出的完整时刻且没过期（W-10、plan 2.6，第二次审查 F9，地基返修 a3：F16）。
      if (!("expiresAt" in c.payload) || c.payload.expiresAt === undefined) return !NEEDS_EXPIRY.includes(c.kind);
      const t = isoInstant(c.payload.expiresAt);
      return t !== null && t >= now.getTime();
    });
}

/**
 * 恢复指令（kind = "resume"）的 payload.pauseSeenAt：可选。console 提交恢复指令时写，等于提交那一刻页面上列出的
 * 最新一条暂停原因的时刻（system_state.pause_reasons[].at 原值）。runner 执行恢复时（src/lib/state/system-state.ts#transition）
 * 取"指令提交时间"和它两者较晚的一个，必须不早于最新一条暂停原因，否则拒绝（resume-older-than-pause，第四次审查 F20）。
 * 不是完整 ISO 时刻、不是真实日历日，或者不等于当前任何一条暂停原因的时刻（页面没列过、或是伪造的将来时刻）：都当作没写，只按提交时间比。
 */
export function pauseSeenAtOf(payload: unknown, pauseReasonTimes: ReadonlyArray<unknown>): number | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const t = isoInstant((payload as Record<string, unknown>).pauseSeenAt);
  if (t === null) return null;
  const listed = pauseReasonTimes.some((at) => (typeof at === "string" || at instanceof Date) && new Date(at).getTime() === t);
  return listed ? t : null;
}

// ── E1b 返修（l1）：G-g3-02 ──
// W-36 补充（plan 4.6 console:later-reject"不要动态码"、console:pause"不要动态码"）：稍后（later）、拒绝（reject）、暂停（pause）三种指令免动态码。
// 网页提交这三种时不带 code（带了也拒绝，不存）：成功只写 commands 一行（verify_status、exec_status 都是 pending、produced_by 为 console.web），
// 不写 command_secrets；由 console.commands 照常处理（没有码可核，核验只看指令本身合规）。其余种类仍要 6 位数字的 code，
// 和指令同一事务写 command_secrets（W-36 原契约不变）。暂停指令一写进 commands，W-22 hasPendingPause 就按"有暂停"读到（页面"暂停已生效"）。
export const CODE_FREE_KINDS = ["later", "reject", "pause"] as const satisfies ReadonlyArray<z.infer<typeof CommandKind>>;
export const needsCode = (kind: z.infer<typeof CommandKind>): boolean => !(CODE_FREE_KINDS as ReadonlyArray<string>).includes(kind);

/** POST /api/commands 的请求正文（W-36）：免码的三种不许带 code，其余必须带 6 位数字的 code。target 可为 null。 */
export const CommandSubmission = z
  .object({
    kind: CommandKind,
    target: z.string().min(1).max(200).nullable(),
    payload: z.record(z.string(), z.unknown()).default({}),
    code: z.string().regex(/^\d{6}$/, "动态码是 6 位数字").optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (needsCode(v.kind) && v.code === undefined) ctx.addIssue({ code: "custom", path: ["code"], message: "这种指令要动态码" });
    if (!needsCode(v.kind) && v.code !== undefined) ctx.addIssue({ code: "custom", path: ["code"], message: "这种指令不要动态码" });
  });
export type CommandSubmissionInput = z.input<typeof CommandSubmission>;

// ── E1b 返修（收尾）：G-e1c-02（E1c 参考实现 trading.sell、console.commands 暂时直接改 commands.exec_status） ──
// W-10 补充：执行指令的任务（trading、rules、follow、console）只经这里回写执行结果，不直接 update commands。在调用方的事务里执行：
//   - 只从 exec_status = 'pending' 改一次（重跑、并发时后到的返回 not-pending，什么都不改）；
//   - done 要求已核验（verify_status = 'verified'，否则 not-verified）；
//   - failed、skipped 必须写简短原因（非空，最多 200 字，不含换行；"场景约定·指令被拒"），不合格抛错；done 的原因可省；
//   - at 是调用方任务的时钟（场景里的假时钟），写进 executed_at。
// 核验结果（verify_status）仍由 console.commands 自己写，不经这里。
export type ExecResult = { applied: true } | { applied: false; reason: "no-command" | "not-pending" | "not-verified" };

export async function markCommandExecuted(
  db: Queryable,
  input: { scope: string; commandId: string; status: "done" | "failed" | "skipped"; reason?: string; at: Date },
): Promise<ExecResult> {
  const reason = input.reason?.trim();
  if (input.status !== "done" && !reason) throw new Error("指令执行失败或跳过时要写简短原因");
  if (reason !== undefined && (reason.length > 200 || /[\r\n]/.test(reason))) throw new Error("指令执行原因要简短：最多 200 字、一行");
  if (!z.string().uuid().safeParse(input.commandId).success) return { applied: false, reason: "no-command" };
  const row = (await db.query<{ verify_status: string; exec_status: string }>(
    "select verify_status, exec_status from commands where scope = $1 and id = $2 for update",
    [input.scope, input.commandId],
  )).rows[0];
  if (!row) return { applied: false, reason: "no-command" };
  if (row.exec_status !== "pending") return { applied: false, reason: "not-pending" };
  if (input.status === "done" && row.verify_status !== "verified") return { applied: false, reason: "not-verified" };
  const updated = await db.query(
    "update commands set exec_status = $3, executed_at = $4, reason = coalesce($5, reason) where scope = $1 and id = $2 and exec_status = 'pending'",
    [input.scope, input.commandId, input.status, input.at.toISOString(), reason ?? null],
  );
  return (updated.rowCount ?? 0) === 1 ? { applied: true } : { applied: false, reason: "not-pending" };
}
