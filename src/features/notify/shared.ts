import { DateTime } from "luxon";
import { ZONE } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";

// notify 板块共用的口径（plan 4.7）。任务名也是它写入的行的 produced_by。
export const JOBS = {
  deliver: "notify.deliver",
  digest: "notify.digest",
  monthly: "notify.monthly",
  reminders: "notify.reminders",
  heartbeat: "notify.heartbeat",
} as const;

export const CHANNEL = "mail";
/** 同一事件最多投递 2 次（结果不明后重发的那一封也算一次，docs/wiring.md"送达状态"）。 */
export const MAX_ATTEMPTS = 2;
/** 跨事件的连续明确失败到 3 次，这一轮起不发成功心跳（plan 4.7，CR-002）。 */
export const FAILURE_LIMIT = 3;
/** 每天最多 20 封；超出时例外类照发，当天最多再发 20 封（plan 4.7，CR-002）。 */
export const DAILY_CAP = 20;
export const DAILY_EXTRA_CAP = 20;
/** 等发起人处理的事项超过 48 小时再提醒一次（plan 4.7）。 */
export const OWNER_WAIT_HOURS = 48;
/** 超过每日上限、留给 21:30 汇总的通知记这个原因（状态仍是 pending）。 */
export const DAILY_CAP_REASON = "daily-cap";

/** 超过每日 20 封时照发的四类（暂停、赎回、付款、成交）和给跟投人的到账邮件（plan 4.7，CR-002、CR-005）。 */
export const CAP_EXEMPT_TEMPLATES: ReadonlySet<string> = new Set([
  "trade-fill", "auto-pause", "redemption", "payable-ready", "payout-result", "follow-deposit-confirmed",
]);

/** 美东某一天在 UTC 上的起止 [start, end)。 */
export function easternDayBounds(now: Date): { date: string; start: Date; end: Date } {
  const d = DateTime.fromJSDate(now, { zone: "utc" }).setZone(ZONE).startOf("day");
  return { date: d.toISODate() ?? "", start: d.toJSDate(), end: d.plus({ days: 1 }).toJSDate() };
}

/** 美东当地时刻的时、分。 */
export function easternClock(now: Date): { day: number; hour: number; minute: number } {
  const d = DateTime.fromJSDate(now, { zone: "utc" }).setZone(ZONE);
  return { day: d.day, hour: d.hour, minute: d.minute };
}

/** 美东时间的上一个月（YYYY-MM）。 */
export function previousEasternMonth(now: Date): string {
  return DateTime.fromJSDate(now, { zone: "utc" }).setZone(ZONE).startOf("month").minus({ months: 1 }).toFormat("yyyy-MM");
}

/**
 * 跨事件的连续明确失败次数（plan 4.7，CR-002）：最近一次发送成功之后的明确失败数；结果不明的不算，成功就清零。
 * 从 delivery_attempts 现算，不放进程内存，所以重启后计数不丢（notify:fallback）。
 */
export async function consecutiveFailures(db: Queryable, scope: string): Promise<number> {
  const r = await db.query<{ n: string | number }>(
    `select count(*) as n from delivery_attempts a
      where a.scope = $1 and a.channel = $2 and a.produced_by = $3 and a.outcome = 'failed'
        and (a.at, a.created_at) > coalesce(
          (select (s.at, s.created_at) from delivery_attempts s
            where s.scope = $1 and s.channel = $2 and s.produced_by = $3 and s.outcome = 'sent'
            order by s.at desc, s.created_at desc limit 1),
          ('-infinity'::timestamptz, '-infinity'::timestamptz))`,
    [scope, CHANNEL, JOBS.deliver],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/** 美东这一天已经发出去的邮件数（发出、结果不明、发出后没记下结果的都算；明确失败的没发出去，不算）。 */
export async function mailsToday(db: Queryable, scope: string, now: Date): Promise<number> {
  const { start, end } = easternDayBounds(now);
  const r = await db.query<{ n: string | number }>(
    `select count(*) as n from delivery_attempts
      where scope = $1 and channel = $2 and produced_by = $3 and outcome <> 'failed' and at >= $4 and at < $5`,
    [scope, CHANNEL, JOBS.deliver, start.toISOString(), end.toISOString()],
  );
  return Number(r.rows[0]?.n ?? 0);
}
