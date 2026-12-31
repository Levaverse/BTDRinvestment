import { DateTime } from "luxon";
import { ZONE } from "@/lib/calendar";
import { decisionsInMonth, latestDecision, type Decision } from "@/lib/contracts/decision";
import { PositionMismatchError, readPositions, totalShares, type Position } from "@/lib/contracts/position";
import type { Queryable } from "@/lib/db/types";
import { enqueueAt } from "@/lib/notify/outbox";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { easternClock, JOBS, previousEasternMonth } from "./shared";

// notify.monthly（plan 4.7、2.8）：每月初给上个月发一封月报（事件键按月份，只有一封）：
//   - 每个条件的状态和差在哪（取当月最后一条决策的逐条结果与依据，W-08）；当月每天结论的计数；
//   - 持仓（W-09）；POSITION_SOURCE 为 fills（默认）且有持仓时写出账本股数 sharesToVerify，请发起人与 App 核对；
//   - 当月异常（送达失败、被拒发、任务失败或中断的条数）。
// "3 项抽查指标"计划没有定义是哪三项，先写"待核实"（docs/decisions/notify.md）。
const MAX_LINES = 50;

export function monthlyDue(now: Date): boolean {
  return easternClock(now).day <= 7;
}

export function conditionLines(d: Decision | null): string[] {
  if (!d) return ["decision: 当月没有决策记录，条件按不满足"];
  return d.results.slice(0, MAX_LINES).map((r) => `${r.tier}/${r.key}: ${r.state} — ${r.basis.trim() || "原因没有记录"}`.slice(0, 2000));
}

function monthBounds(month: string): { start: string; end: string; lastDay: string } {
  const s = DateTime.fromFormat(month, "yyyy-MM", { zone: ZONE }).startOf("month");
  return { start: s.toUTC().toISO() ?? "", end: s.plus({ months: 1 }).toUTC().toISO() ?? "", lastDay: s.endOf("month").toISODate() ?? "" };
}

async function anomalies(db: Queryable, scope: string, month: string): Promise<{ delivery: number; refused: number; jobs: number }> {
  const { start, end } = monthBounds(month);
  const n = (await db.query<{ delivery: string | number; refused: string | number }>(
    `select count(*) filter (where status in ('failed', 'given_up') or template = 'heartbeat-failed') as delivery,
            count(*) filter (where status = 'refused') as refused
       from notifications where scope = $1 and created_at >= $2 and created_at < $3`,
    [scope, start, end],
  )).rows[0];
  const j = (await db.query<{ n: string | number }>(
    "select count(*) as n from job_runs where scope = $1 and status in ('failed', 'crashed') and coalesce(finished_at, started_at, created_at) >= $2 and coalesce(finished_at, started_at, created_at) < $3",
    [scope, start, end],
  )).rows[0];
  return { delivery: Number(n?.delivery ?? 0), refused: Number(n?.refused ?? 0), jobs: Number(j?.n ?? 0) };
}

export async function runMonthly(ctx: JobContext): Promise<JobResult> {
  const { scope, now } = ctx;
  const month = previousEasternMonth(now);
  const eventKey = `monthly-report:${month}`;
  return ctx.db(async (db) => {
    const exists = (await db.query("select 1 from notifications where scope = $1 and event_key = $2", [scope, eventKey])).rows.length > 0;
    if (exists) return { status: "skipped", reason: "already-reported" } as JobResult;
    const decisions = await decisionsInMonth(db, scope, month);
    const latest = decisions.at(-1) ?? (await latestDecision(db, scope, { onOrBefore: monthBounds(month).lastDay }));
    const conclusions = new Map<string, number>();
    for (const d of decisions) conclusions.set(d.conclusion, (conclusions.get(d.conclusion) ?? 0) + 1);
    let positions: Position[] = [];
    let positionNote: string | null = null;
    try {
      positions = await readPositions(db, scope);
    } catch (error) {
      if (!(error instanceof PositionMismatchError)) throw error;
      positionNote = "成交与订单对不上，持仓待核实";
    }
    const held = positions.filter((p) => Number(p.shares) !== 0);
    const source = (process.env.POSITION_SOURCE ?? "fills").trim() || "fills";
    const bad = await anomalies(db, scope, month);
    const params: Record<string, string | number | string[]> = {
      month,
      summary: `${month} 月报`,
      conditions: conditionLines(latest),
      decisions: [...conclusions.entries()].map(([k, v]) => `${k}: ${v}`),
      positions: held.length ? held.map((p) => `${p.tier}: ${p.shares} 股，成本 ${p.cost}`) : [positionNote ?? "无持仓"],
      anomalies: [`送达失败: ${bad.delivery}`, `拒发: ${bad.refused}`, `任务失败或中断: ${bad.jobs}`],
      spotChecks: ["待核实: 计划没有定义三项抽查指标"],
    };
    if (held.length && source !== "api") {
      params.sharesToVerify = totalShares(held);
      params.sharesNote = "请与 App 里的股数核对";
    }
    await enqueueAt(db, { scope, eventKey, level: "immediate", template: "monthly-report", params, producedBy: JOBS.monthly }, now);
    return { status: "ok", details: { month, conditions: (params.conditions as string[]).length } } as JobResult;
  });
}
