import { openClaims } from "@/lib/contracts/follow";
import { openPayouts } from "@/lib/contracts/payout";
import { reminderCandidates, type ReminderCandidate } from "@/lib/contracts/sell-proposal";
import type { Queryable } from "@/lib/db/types";
import { enqueueAt } from "@/lib/notify/outbox";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { JOBS, OWNER_WAIT_HOURS } from "./shared";

// notify.reminders（plan 4.7、2.5，W-11、W-29）：
//   - 卖出建议：生成后前 7 天每天一次，之后每周一次；"稍后"的 7 天里不提醒，期满那一刻起按周提醒；"拒绝"的不再提醒（reminderCandidates 不返回）。
//     每个提醒时点一个事件键，同一时点只提醒一次；错过的时点只补最近的那一个。
//   - 等发起人处理的事项（付款单、待核实的跟投款）超过 48 小时：再提醒一次（即时邮件），另写一条状态级"处理已超期"（overdue-issue）。
//     两条都按事项定事件键，只写一次；邮件发不出去由 notify.deliver 记"送达失败"，两种状态分别记着。
const DAY = 86_400_000;

/** 这一刻该补的最近一个提醒时点（从锚点算的第几天）；还没到第一个时点返回 null。 */
export function reminderSlot(c: Pick<ReminderCandidate, "createdAt" | "remindAfter" | "paused">, now: Date): string | null {
  if (c.paused) return null;
  if (c.remindAfter !== null) {
    const after = new Date(c.remindAfter).getTime();
    const d = Math.floor((now.getTime() - after) / DAY);
    if (d < 0) return null;
    return `later${after}-${Math.floor(d / 7) * 7}`;
  }
  const d = Math.floor((now.getTime() - new Date(c.createdAt).getTime()) / DAY);
  if (d < 1) return null;
  return String(d <= 7 ? d : Math.floor(d / 7) * 7);
}

type OwnerItem = { kind: "payout" | "claim"; id: string; since: string; summary: string };

async function ownerItems(db: Queryable, scope: string): Promise<OwnerItem[]> {
  const payouts = (await openPayouts(db, scope))
    // 少付（short）的原单已核销那笔转账，差额由补付单承接（W-29）：原单不再按原金额催付，只给补付单计时。
    .filter((p) => p.status === "pending" || (p.status === "mismatch" && p.mismatchReason !== "short"))
    .map((p) => ({ kind: "payout" as const, id: p.id, since: p.createdAt, summary: `付款单 ${p.amount} USDC 等你处理` }));
  const claims = (await openClaims(db, scope))
    .filter((c) => c.status === "pending_review")
    .map((c) => ({ kind: "claim" as const, id: c.id, since: c.registeredAt, summary: `跟投款 ${c.amount} USDC 待核实` }));
  return [...payouts, ...claims];
}

export async function runReminders(ctx: JobContext): Promise<JobResult> {
  const { scope, now } = ctx;
  return ctx.db(async (db) => {
    let sell = 0;
    let owner = 0;
    for (const c of await reminderCandidates(db, scope, now)) {
      const slot = reminderSlot(c, now);
      if (slot === null) continue;
      const r = await enqueueAt(db, {
        scope, eventKey: `reminder:sell:${c.id}:${slot}`, level: "immediate", template: "reminder",
        params: { kind: "sell-proposal", proposal: c.id, tier: c.tier, validUntil: c.validUntil, summary: "卖出建议还在等你答复" }, producedBy: JOBS.reminders,
      }, now);
      if (r.created) sell += 1;
    }
    for (const item of await ownerItems(db, scope)) {
      const hours = (now.getTime() - new Date(item.since).getTime()) / 3_600_000;
      if (hours < OWNER_WAIT_HOURS) continue;
      const r = await enqueueAt(db, {
        scope, eventKey: `reminder:${item.kind}:${item.id}:48h`, level: "immediate", template: "reminder",
        params: { kind: item.kind, item: item.id, waitingSince: item.since, summary: item.summary }, producedBy: JOBS.reminders,
      }, now);
      await enqueueAt(db, {
        scope, eventKey: `overdue:${item.kind}:${item.id}`, level: "status", template: "overdue-issue",
        params: { kind: item.kind, item: item.id, waitingSince: item.since, summary: `处理已超期：${item.summary}` }, producedBy: JOBS.reminders,
      }, now);
      if (r.created) owner += 1;
    }
    const details = { sellReminders: sell, ownerReminders: owner };
    return (sell + owner === 0 ? { status: "skipped", reason: "nothing-to-remind", details } : { status: "ok", details }) as JobResult;
  });
}
