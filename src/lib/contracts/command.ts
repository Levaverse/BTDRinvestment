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

/** 有效期要是完整的 ISO 时刻（带时区）、而且是真实的日历日；"2099"、"2027-02-30T21:00:00Z" 都读不出（地基返修 a3：F16）。 */
function expiryOf(v: unknown): number | null {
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
      const t = expiryOf(c.payload.expiresAt);
      return t !== null && t >= now.getTime();
    });
}
