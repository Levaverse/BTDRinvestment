import { classifyMessage, type InboxMessage } from "@/lib/adapters/inbox";
import { iso } from "@/lib/contracts/common";
import { enqueueAt } from "@/lib/notify/outbox";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { easternSlot, filedAt, guarded, isInterrupted, SCAN_TIMES, sha256 } from "./shared";

// disclosures.inbox（plan 1.2、4.2，W-04、W-16；docs/wiring.md"场景约定·漏读提醒"）：
// IR 邮件只用来提醒"可能漏读"，不作买卖依据（发件人可以伪造）：不写披露、不改系统状态、不动扫描回执。
// 一封 IR 邮件到达满 24 小时、而 EDGAR 在它到达后的 24 小时内没有新披露，就给发起人写一条 disclosure-missed 提醒；
// 事件键按这封邮件的 Message-ID 定，同一封只提醒一次。提醒里只有 Message-ID 和到达时间，不写标题和正文。
export const JOB = "disclosures.inbox";
export const WINDOW_MS = 24 * 3_600_000;
/** 每次读多久以内到达的信。比 24 小时长得多：runner 停机一两天后补上的轮次仍看得到那些信（同一封靠事件键只提醒一次）。 */
export const LOOKBACK_MS = 7 * 86_400_000;

/** 排程（美东）：每天 08:00、12:00、16:30、20:00 各收一次（IR 邮件周末也会到）。 */
export function isDue(now: Date): boolean {
  return (SCAN_TIMES as readonly string[]).includes(easternSlot(now).hhmm);
}

export const missedEventKey = (messageId: string) => `disclosures.missed:${sha256(messageId).slice(0, 32)}`;

/** 哪些邮件该提醒：IR 提醒类（退信不算）、到达时间读得出、已满 24 小时，且 [到达, 到达 + 24 小时] 里没有一份披露发布。 */
export function missedMessages(messages: InboxMessage[], filedTimes: number[], now: Date): InboxMessage[] {
  return messages.filter((m) => {
    if (classifyMessage(m).kind !== "ir-hint") return false;
    const at = Date.parse(m.receivedAt);
    if (Number.isNaN(at) || now.getTime() - at < WINDOW_MS) return false;
    return !filedTimes.some((t) => t >= at && t <= at + WINDOW_MS);
  });
}

export async function runInbox(ctx: JobContext): Promise<JobResult> {
  const mail = await guarded(() => ctx.adapters.inbox.fetchSince(new Date(ctx.now.getTime() - LOOKBACK_MS)));
  if (isInterrupted(mail)) return { status: mail.interrupted === "rate-limited" ? "deferred" : "failed", reason: mail.interrupted };
  if (!mail.ok) return { status: "failed", reason: mail.reason };
  // 同一封信可能读到两次：按 Message-ID 去重。
  const messages = [...new Map(mail.messages.map((m) => [m.messageId, m])).values()];
  const ripe = messages.filter((m) => classifyMessage(m).kind === "ir-hint" && Date.parse(m.receivedAt) <= ctx.now.getTime() - WINDOW_MS);
  if (ripe.length === 0) return { status: "ok", details: { messages: messages.length, missed: 0 } };

  // EDGAR 上有没有：库里已记下的披露，加上这一次清单（本轮的扫描可能排在后面还没跑）。清单读不到时只按库里的判断——
  // 多提醒一次无妨，它不影响买卖；EDGAR 读不到本身由 disclosures.scan 记下并按连续读不到处理。
  const stored = await ctx.db(async (db) => (await db.query<{ filed_at: unknown }>("select filed_at from disclosures where scope = $1 and filed_at is not null", [ctx.scope])).rows, { readOnly: true });
  const times = stored.map((r) => iso(r.filed_at)).filter((v): v is string => v !== null).map((v) => Date.parse(v));
  const list = await guarded(() => ctx.adapters.edgar.submissions());
  const listed = !isInterrupted(list) && list.ok;
  if (listed) for (const f of list.value.filings) {
    const t = filedAt(f);
    if (t) times.push(Date.parse(t));
  }

  const missed = missedMessages(ripe, times, ctx.now);
  let created = 0;
  await ctx.db(async (db) => {
    for (const m of missed) {
      const r = await enqueueAt(db, { scope: ctx.scope, eventKey: missedEventKey(m.messageId), level: "digest", template: "disclosure-missed", params: { messageId: m.messageId.slice(0, 300), receivedAt: new Date(m.receivedAt).toISOString() }, recipient: "owner", producedBy: JOB }, ctx.now);
      if (r.created) created += 1;
    }
  });
  return { status: "ok", details: { messages: messages.length, missed: missed.length, created, edgarListed: listed } };
}
