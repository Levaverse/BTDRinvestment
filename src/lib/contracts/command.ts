import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { iso, IsoTime, Scope } from "./common";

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

/** 完整的 ISO 时刻（带时区）、而且是真实的日历日；"2099"、"2027-02-30T21:00:00Z" 都读不出（地基返修 a3：F16）。有效期、pauseSeenAt 共用。 */
function isoInstant(v: unknown): number | null {
  if (typeof v !== "string" || !IsoTime.safeParse(v).success) return null;
  const [y, m, d] = v.slice(0, 10).split("-").map(Number);
  const cal = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 0));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() + 1 !== m || cal.getUTCDate() !== d) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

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
