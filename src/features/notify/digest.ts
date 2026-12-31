import { enqueueAt } from "@/lib/notify/outbox";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { titleOf } from "./compose";
import { pendingOwnerItems, STALE_REASON, staleOwnerReminder } from "./reminders";

import { DAILY_CAP_REASON, easternClock, easternDayBounds, JOBS } from "./shared";

// notify.digest（plan 4.7）：美东 21:30 起把还没发的一般事项（level = digest）和超过每日上限留下的即时通知合成一封，
// 发给发起人；并进去的记 merged（status_reason 写汇总的事件键），汇总那一封由 notify.deliver 照发。
// 收件人不是发起人的（到账邮件）不并进来。一封最多列 50 件（通知参数数组的上限），多的进下一封。
export const DIGEST_AT = { hour: 21, minute: 30 } as const;
const MAX_PER_DIGEST = 50;
const paramsOf = (p: unknown) => (typeof p === "string" ? JSON.parse(p) : p ?? {}) as Record<string, unknown>;

export function digestDue(now: Date): boolean {
  const { hour, minute } = easternClock(now);
  return hour > DIGEST_AT.hour || (hour === DIGEST_AT.hour && minute >= DIGEST_AT.minute);
}

export async function runDigest(ctx: JobContext): Promise<JobResult> {
  const { scope, now } = ctx;
  const { date } = easternDayBounds(now);
  return ctx.db(async (db) => {
    let members = (await db.query<{ id: string; event_key: string; template: string; params: unknown }>(
      `select id, event_key, template, params from notifications
        where scope = $1 and status = 'pending' and recipient = 'owner' and template <> 'daily-digest' and created_at <= $2
          and (level = 'digest' or (level = 'immediate' and status_reason = $3))
        order by created_at, event_key`,
      [scope, now.toISOString(), DAILY_CAP_REASON],
    )).rows;
    // 已不待处理的等你处理提醒不并进汇总（第 2 轮审查 F2）：记 refused，保留通知与投递记录。
    const pending = await pendingOwnerItems(db, scope);
    const stale = members.filter((m) => staleOwnerReminder({ template: m.template, params: paramsOf(m.params) }, pending));
    if (stale.length) {
      await db.query("update notifications set status = 'refused', status_reason = $3 where scope = $1 and id = any($2::uuid[])", [scope, stale.map((m) => m.id), STALE_REASON]);
      members = members.filter((m) => !stale.includes(m));
    }
    if (members.length === 0) return { status: "skipped", reason: "nothing-to-merge" } as JobResult;
    const existing = Number((await db.query<{ n: string | number }>(
      "select count(*) as n from notifications where scope = $1 and template = 'daily-digest' and event_key like $2",
      [scope, `daily-digest:${date}:%`],
    )).rows[0]?.n ?? 0);
    let digests = 0;
    for (let i = 0; i < members.length; i += MAX_PER_DIGEST) {
      const chunk = members.slice(i, i + MAX_PER_DIGEST);
      const eventKey = `daily-digest:${date}:${existing + digests + 1}`;
      const lines = chunk.map((m) => {
        const p = (typeof m.params === "string" ? JSON.parse(m.params) : m.params ?? {}) as Record<string, unknown>;
        const summary = typeof p.summary === "string" ? p.summary.slice(0, 300) : "";
        return `${titleOf(m.template)}${summary ? `：${summary}` : ""}`;
      });
      await enqueueAt(db, {
        scope, eventKey, level: "immediate", template: "daily-digest",
        params: { day: date, count: chunk.length, events: chunk.map((m) => m.event_key), lines }, producedBy: JOBS.digest,
      }, now);
      await db.query(
        "update notifications set status = 'merged', status_reason = $3 where scope = $1 and id = any($2::uuid[])",
        [scope, chunk.map((m) => m.id), eventKey],
      );
      digests += 1;
    }
    return { status: "ok", details: { merged: members.length, digests } } as JobResult;
  });
}
