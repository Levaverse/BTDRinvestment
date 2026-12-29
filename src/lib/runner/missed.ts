import type { Queryable } from "@/lib/db/types";
import type { JobContext, JobDefinition } from "./types";

// 漏跑可查（plan 1.4、3.1；第四次审查 F24）：定时器每 5 分钟启动一轮，但上一轮还没跑完（oneshot 服务仍在运行）时那次触发
// 不会排队，runner 停机期间的触发也不会补跑。所以每轮开始时，把上一轮之后、这一轮之前每个 5 分钟时刻本该跑的任务登记下来：
// 一个时刻一行（job = foundation.cycle，expected = true，status 停在 pending），按 expectedVersusActual 读出来就是"漏跑"，
// cleanShadowDays 也把那一天算作有异常。行的 created_at 写那个时刻，按日期统计时落在它本该运行的那一天。
export const SLOT_MS = 5 * 60_000;
export const MISSED_JOB = "foundation.cycle";
/** 一次最多逐个检查 7 天的时刻；更早的只记一行汇总。 */
export const MAX_GAP_SLOTS = 7 * 24 * 12;

export type MissedSlot = { at: Date; due: string[]; reason: "cycle-overlap" | "runner-not-running" };

const LIVE_CYCLE = /^live:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z)$/;

export function slotStart(d: Date): Date {
  return new Date(Math.floor(d.getTime() / SLOT_MS) * SLOT_MS);
}

export function cycleTime(cycleId: string | null | undefined): Date | null {
  const m = LIVE_CYCLE.exec(cycleId ?? "");
  return m?.[1] ? new Date(m[1]) : null;
}

/**
 * 上一轮（last，它的结束时间是 lastFinished）之后、这一轮（now）之前的每个 5 分钟时刻，哪些任务本该跑。
 * 没有任务到点的时刻不记。时刻落在上一轮结束之前的记 cycle-overlap，其余记 runner-not-running。due() 抛错按到点处理。
 */
export function missedSlots(input: { last: Date; lastFinished: Date | null; now: Date; jobs: JobDefinition[]; base: JobContext }): { slots: MissedSlot[]; truncatedBefore: Date | null } {
  const first = slotStart(input.last).getTime() + SLOT_MS;
  const end = slotStart(input.now).getTime();
  const total = Math.max(0, Math.floor((end - first) / SLOT_MS));
  const skip = Math.max(0, total - MAX_GAP_SLOTS);
  const slots: MissedSlot[] = [];
  for (let t = first + skip * SLOT_MS; t < end; t += SLOT_MS) {
    const at = new Date(t);
    const ctx: JobContext = { ...input.base, now: at, cycleId: `live:${at.toISOString()}` };
    const due = input.jobs.filter((j) => {
      try {
        return j.due(ctx);
      } catch {
        return true;
      }
    }).map((j) => j.name);
    if (due.length) slots.push({ at, due, reason: input.lastFinished && t < input.lastFinished.getTime() ? "cycle-overlap" : "runner-not-running" });
  }
  return { slots, truncatedBefore: skip > 0 ? new Date(first + skip * SLOT_MS) : null };
}

/** 读上一轮（live 范围里最近的一个 live:<时刻> 轮次）和它最后结束的时间。 */
export async function lastCycle(db: Queryable, scope: string, before: string): Promise<{ at: Date; finished: Date | null } | null> {
  const row = (await db.query<{ c: string | null }>("select max(cycle_id) as c from job_runs where scope = $1 and cycle_id like 'live:%' and cycle_id < $2", [scope, before])).rows[0];
  const at = cycleTime(row?.c);
  if (!at || !row?.c) return null;
  const f = (await db.query<{ f: Date | string | null }>("select max(finished_at) as f from job_runs where scope = $1 and cycle_id = $2", [scope, row.c])).rows[0]?.f;
  return { at, finished: f ? new Date(f) : null };
}

export async function recordMissedSlots(db: Queryable, scope: string, result: { slots: MissedSlot[]; truncatedBefore: Date | null }, recordedAt: Date): Promise<number> {
  const rows: Array<{ at: Date; reason: string; details: Record<string, unknown> }> = result.slots.map((s) => ({ at: s.at, reason: s.reason, details: { due: s.due, recordedAt: recordedAt.toISOString() } }));
  if (result.truncatedBefore) rows.unshift({ at: new Date(result.truncatedBefore.getTime() - SLOT_MS), reason: "runner-not-running", details: { due: [], truncatedBefore: result.truncatedBefore.toISOString(), recordedAt: recordedAt.toISOString() } });
  for (const r of rows) {
    await db.query(
      `insert into job_runs (scope, produced_by, created_at, cycle_id, job, expected, status, reason, details) values ($1, 'foundation.run-cycle', $2, $3, $4, true, 'pending', $5, $6::jsonb)
       on conflict (scope, cycle_id, job) do nothing`,
      [scope, r.at.toISOString(), `live:${r.at.toISOString()}`, MISSED_JOB, r.reason, JSON.stringify(r.details)],
    );
  }
  return rows.length;
}
