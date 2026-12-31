import type { Queryable } from "@/lib/db/types";
import { resolveRecipient } from "@/lib/notify/recipient";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { compose, eventsOf, type DigestMember, type NotificationRow } from "./compose";
import { pendingOwnerItems, STALE_REASON, staleOwnerReminder } from "./reminders";
import { CAP_EXEMPT_TEMPLATES, CHANNEL, DAILY_CAP, DAILY_CAP_REASON, DAILY_EXTRA_CAP, JOBS, mailsToday, MAX_ATTEMPTS } from "./shared";

// notify.deliver（plan 4.7，W-12）：投递待发的即时通知。
//   - 每次投递前先写 delivery_attempts（outcome = started，单独提交），发出后再记结果；发出后、记录前中断（notify.deliver.after-send），
//     下一轮把留下的 started 记为结果不明。
//   - 明确失败：下一轮再试；结果不明：只再发一次，标题注明"可能重复"；同一事件最多 2 次，用满仍没送达记 given_up，只留在状态页。
//   - 一轮里每条通知最多投递一次（重试都在之后的轮次）。
//   - 每天最多 20 封；超出时暂停、赎回、付款、成交和到账邮件照发（当天最多再发 20 封），其余留着并进 21:30 的汇总；汇总本身照发。
//   - 收件人：只有到账邮件可以发给发起人以外的人，别的写了外人的记 refused 与原因（W-18 resolveRecipient）。
//   - 汇总级（digest）只由 notify.digest 合并后发；状态级（status）只在状态页，不发邮件。
export const AFTER_SEND = "notify.deliver.after-send";

type AttemptRow = { attempt: number; outcome: string };

const detailOf = (s: string) => s.replace(/[^\x20-\x7e]/g, "").slice(0, 80);

async function interruptedToUnknown(db: Queryable, scope: string) {
  await db.query(
    "update delivery_attempts set outcome = 'unknown', detail = 'interrupted-before-record' where scope = $1 and produced_by = $2 and channel = $3 and outcome = 'started'",
    [scope, JOBS.deliver, CHANNEL],
  );
}

async function candidates(db: Queryable, scope: string, now: Date): Promise<NotificationRow[]> {
  const r = await db.query<Record<string, unknown>>(
    `select id, event_key, level, template, params, recipient, status, attempts from notifications
      where scope = $1 and level = 'immediate' and status in ('pending', 'failed') and created_at <= $2
      order by created_at, event_key`,
    [scope, now.toISOString()],
  );
  return r.rows.map((x) => ({
    id: String(x.id), event_key: String(x.event_key), level: String(x.level), template: String(x.template),
    params: (typeof x.params === "string" ? JSON.parse(x.params) : x.params ?? {}) as Record<string, unknown>,
    recipient: String(x.recipient), status: String(x.status), attempts: Number(x.attempts ?? 0),
  }));
}

async function attemptsOf(db: Queryable, scope: string, id: string): Promise<AttemptRow[]> {
  const r = await db.query<{ attempt: number; outcome: string }>(
    "select attempt, outcome from delivery_attempts where scope = $1 and notification_id = $2 and channel = $3 order by attempt",
    [scope, id, CHANNEL],
  );
  return r.rows.map((x) => ({ attempt: Number(x.attempt), outcome: String(x.outcome) }));
}

async function setStatus(db: Queryable, scope: string, id: string, status: string, reason: string | null, attempts?: number) {
  await db.query(
    "update notifications set status = $3, status_reason = $4, attempts = coalesce($5, attempts) where scope = $1 and id = $2",
    [scope, id, status, reason, attempts ?? null],
  );
}

/** 可不可以按每日上限现在发。汇总照发；例外类在 20 封之后还能再发 20 封；其余到 20 封就留给汇总。 */
export function withinBudget(template: string, sentToday: number): boolean {
  if (template === "daily-digest") return true;
  if (CAP_EXEMPT_TEMPLATES.has(template)) return sentToday < DAILY_CAP + DAILY_EXTRA_CAP;
  return sentToday < DAILY_CAP;
}

type Member = DigestMember & { id: string; event_key: string };

/** 汇总里合进来的通知（同一范围、按事件键读回），先后照产生时间。 */
async function digestMembers(db: Queryable, scope: string, keys: string[]): Promise<Member[]> {
  if (keys.length === 0) return [];
  const r = await db.query<Record<string, unknown>>(
    "select id, event_key, template, params from notifications where scope = $1 and event_key = any($2::text[]) order by created_at, event_key",
    [scope, keys],
  );
  return r.rows.map((x) => ({
    id: String(x.id), event_key: String(x.event_key), template: String(x.template),
    params: (typeof x.params === "string" ? JSON.parse(x.params) : x.params ?? {}) as Record<string, unknown>,
  }));
}

export async function runDeliver(ctx: JobContext): Promise<JobResult> {
  const { scope, now } = ctx;
  const list = await ctx.db(async (db) => {
    await interruptedToUnknown(db, scope);
    return candidates(db, scope, now);
  });
  const counts = { sent: 0, failed: 0, unknown: 0, givenUp: 0, refused: 0, heldForDigest: 0 };
  // 等你处理的提醒发出（含重试、并进汇总的）之前，按 W-29 复核那件事是否还待处理（第 2 轮审查 F2）：
  // 已不待处理的记 refused（原因 owner-item-no-longer-pending），通知和投递记录都保留，不再发。
  const pending = list.length ? await ctx.db((db) => pendingOwnerItems(db, scope), { readOnly: true }) : new Set<string>();
  for (const n of list) {
    const prior = await ctx.db((db) => attemptsOf(db, scope, n.id));
    if (prior.length >= MAX_ATTEMPTS) {
      await ctx.db((db) => setStatus(db, scope, n.id, "given_up", "max-attempts", prior.length));
      counts.givenUp += 1;
      continue;
    }
    if (staleOwnerReminder(n, pending)) {
      await ctx.db((db) => setStatus(db, scope, n.id, "refused", STALE_REASON));
      counts.refused += 1;
      continue;
    }
    let members: Member[] | undefined;
    let events = eventsOf(n);
    if (n.template === "daily-digest") {
      const all = await ctx.db((db) => digestMembers(db, scope, events));
      const stale = all.filter((m) => staleOwnerReminder(m, pending));
      if (stale.length) {
        await ctx.db(async (db) => {
          for (const m of stale) await setStatus(db, scope, m.id, "refused", STALE_REASON);
        });
      }
      members = all.filter((m) => !stale.includes(m));
      events = members.map((m) => m.event_key);
      if (members.length === 0) {
        await ctx.db((db) => setStatus(db, scope, n.id, "refused", "digest-empty"));
        counts.refused += 1;
        continue;
      }
    }
    const to = resolveRecipient({ template: n.template, recipient: n.recipient });
    if (!to.ok && to.reason !== "owner-address-missing") {
      await ctx.db((db) => setStatus(db, scope, n.id, "refused", to.reason));
      counts.refused += 1;
      continue;
    }
    const attempt = prior.length + 1;
    if (to.ok) {
      const sentToday = await ctx.db((db) => mailsToday(db, scope, now));
      if (!withinBudget(n.template, sentToday)) {
        if (n.status === "pending") await ctx.db((db) => setStatus(db, scope, n.id, "pending", DAILY_CAP_REASON));
        counts.heldForDigest += 1;
        continue;
      }
    }
    const possibleDuplicate = prior.at(-1)?.outcome === "unknown";
    // 投递前先记下这一次（单独提交）：发出后中断时，下一轮看得到发过、按结果不明处理。
    await ctx.db(async (db) => {
      await db.query(
        "insert into delivery_attempts (scope, produced_by, notification_id, channel, attempt, outcome, at) values ($1, $2, $3, $4, $5, 'started', $6)",
        [scope, JOBS.deliver, n.id, CHANNEL, attempt, now.toISOString()],
      );
      await db.query("update notifications set attempts = $3 where scope = $1 and id = $2", [scope, n.id, attempt]);
    });
    let outcome: "sent" | "failed" | "unknown";
    let detail: string;
    if (to.ok) {
      const { subject, text } = compose(n, { possibleDuplicate, members });
      const result = await ctx.adapters.mailer.send({ to: to.to, subject, text, events });
      outcome = result.outcome;
      detail = detailOf(result.detail);
      ctx.fault(AFTER_SEND);
    } else {
      // 真实发信时发起人地址没配置：没发出去，记明确失败（W-18 owner-address-missing）。
      outcome = "failed";
      detail = to.reason;
    }
    const last = attempt >= MAX_ATTEMPTS;
    const status = outcome === "sent" ? "sent" : last ? "given_up" : outcome === "failed" ? "failed" : "pending";
    const reason = outcome === "sent" ? null : outcome === "failed" ? (last ? "delivery-failed-max-attempts" : "delivery-failed") : last ? "delivery-unknown-max-attempts" : "delivery-unknown";
    await ctx.db(async (db) => {
      await db.query(
        "update delivery_attempts set outcome = $5, detail = $6 where scope = $1 and notification_id = $2 and channel = $3 and attempt = $4",
        [scope, n.id, CHANNEL, attempt, outcome, detail],
      );
      await setStatus(db, scope, n.id, status, reason, attempt);
    });
    if (status === "given_up") counts.givenUp += 1;
    counts[outcome] += 1;
  }
  const total = list.length;
  return total === 0 ? { status: "skipped", reason: "nothing-to-deliver" } : { status: "ok", details: counts };
}
