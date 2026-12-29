import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { addTradingDays, easternDate } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import { MODULE_IDS, type ModuleId } from "@/lib/runner/types";

// admin.ts 收集门槛证据的两段逻辑，拆出来是为了能单测（admin.ts 一加载就执行命令）。没有副作用。

/**
 * 交付开关（e2e/acceptance/delivered/<板块>.json，格式 {"delivered": true}）。
 * 只认对象里 delivered 正好是 true；文件读不出、不是这个形状、名字不是登记过的板块，都当作没交付。
 */
export function readDelivered(dir: string): Partial<Record<ModuleId, boolean>> {
  const out: Partial<Record<ModuleId, boolean>> = {};
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    const id = f.slice(0, -5);
    if (!(MODULE_IDS as readonly string[]).includes(id)) continue;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(join(dir, f), "utf8"));
    } catch {
      value = null;
    }
    out[id as ModuleId] = typeof value === "object" && value !== null && !Array.isArray(value) && (value as { delivered?: unknown }).delivered === true;
  }
  return out;
}

/**
 * shadow 交易日要有"实际运行过、数据正常"的正面证据（plan 1.3），不能只靠没有失败记录：
 * 这一天（美东日期）里下面每个任务都至少有一次 ok，并且没有失败、中断、漏跑（应跑却停在 pending）的任务，也没有自动暂停。
 * 这三个是每个交易日都必须跑的日常任务（plan 1.4：20:30 取数与决策，21:00 对账）。
 */
export const SHADOW_DAY_JOBS = ["prices.daily", "rules.decide", "trading.reconcile"] as const;

/** 从最近一次切到 shadow 起，往回数连续几个交易日既有正常运行的证据、又没有异常。今天还没过完，不算。 */
export async function cleanShadowDays(db: Queryable, scope: string, now: Date): Promise<number> {
  const since = (await db.query<{ at: Date | string }>("select at from state_events where scope = $1 and kind = 'mode' and to_value = 'shadow' order by at desc limit 1", [scope])).rows[0]?.at;
  if (!since) return 0;
  const sinceIso = new Date(since).toISOString();
  const bad = new Set(
    (await db.query<{ day: string }>(
      `select to_char(coalesce(finished_at, created_at) at time zone 'America/New_York', 'YYYY-MM-DD') as day from job_runs
        where scope = $1 and created_at >= $2 and (status in ('failed', 'crashed') or (status = 'pending' and expected))
       union select to_char(at at time zone 'America/New_York', 'YYYY-MM-DD') from state_events where scope = $1 and at >= $2 and kind = 'pause' and actor = 'auto'`,
      [scope, sinceIso],
    )).rows.map((r) => r.day),
  );
  const okRows = (await db.query<{ day: string; job: string }>(
    `select distinct to_char(finished_at at time zone 'America/New_York', 'YYYY-MM-DD') as day, job from job_runs
      where scope = $1 and created_at >= $2 and status = 'ok' and finished_at is not null and job = any($3::text[])`,
    [scope, sinceIso, [...SHADOW_DAY_JOBS]],
  )).rows;
  const ran = new Map<string, Set<string>>();
  for (const r of okRows) ran.set(r.day, (ran.get(r.day) ?? new Set()).add(r.job));
  const healthy = (day: string) => !bad.has(day) && SHADOW_DAY_JOBS.every((j) => ran.get(day)?.has(j));
  const first = easternDate(since);
  let day = addTradingDays(easternDate(now), -1);
  let n = 0;
  while (day > first && healthy(day) && n < 30) {
    n++;
    day = addTradingDays(day, -1);
  }
  return n;
}
