import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { addTradingDays, easternDate } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import { MISSED_JOB } from "@/lib/runner/missed";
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

/**
 * 披露扫描（plan 1.4：交易日 08:00、12:00、16:30、20:00 各一次）。每个时段——从这个时刻到下一个时刻之前——都要有一次成功的扫描，
 * 否则这一天有一段停机，不算正常的 shadow 交易日（第四次审查 F4：只看日线、决策、对账各一次，整天没扫披露也算数）。
 */
export const SCAN_JOB = "disclosures.scan";
export const SCAN_SLOTS = ["08:00", "12:00", "16:30", "20:00"] as const;

/** 美东时刻 HH:MI 落在第几个扫描时段；早于 08:00 的不算任何时段。 */
export function scanSlot(hhmm: string): number {
  let slot = -1;
  SCAN_SLOTS.forEach((s, i) => {
    if (hhmm >= s) slot = i;
  });
  return slot;
}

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
  // 日常任务按完成日算；披露扫描按开始的美东日期和时刻落进时段。
  const okRows = (await db.query<{ day: string; job: string; start_day?: string; hhmm?: string }>(
    `select job, to_char(finished_at at time zone 'America/New_York', 'YYYY-MM-DD') as day,
            to_char(coalesce(started_at, finished_at) at time zone 'America/New_York', 'YYYY-MM-DD') as start_day,
            to_char(coalesce(started_at, finished_at) at time zone 'America/New_York', 'HH24:MI') as hhmm from job_runs
      where scope = $1 and created_at >= $2 and status = 'ok' and finished_at is not null and job = any($3::text[])`,
    [scope, sinceIso, [...SHADOW_DAY_JOBS, SCAN_JOB]],
  )).rows;
  const ran = new Map<string, Set<string>>();
  const scanned = new Map<string, Set<number>>();
  for (const r of okRows) {
    if (r.job !== SCAN_JOB) ran.set(r.day, (ran.get(r.day) ?? new Set()).add(r.job));
    else if (r.start_day && r.hhmm && scanSlot(r.hhmm) >= 0) scanned.set(r.start_day, (scanned.get(r.start_day) ?? new Set()).add(scanSlot(r.hhmm)));
  }
  const healthy = (day: string) =>
    !bad.has(day) && SHADOW_DAY_JOBS.every((j) => ran.get(day)?.has(j)) && SCAN_SLOTS.every((_, i) => scanned.get(day)?.has(i));
  const first = easternDate(since);
  let day = addTradingDays(easternDate(now), -1);
  let n = 0;
  while (day > first && healthy(day) && n < 30) {
    n++;
    day = addTradingDays(day, -1);
  }
  return n;
}

/**
 * 进 live 的试单证据（plan 1.3、2.8）：试单"通过"，并且最近一次对账成功、完成时间晚于试单记成"通过"的时间（第四次审查 F3：
 * 早于试单通过的那次对账证明不了卖出到账后账实相符）。之后又有一次对账没成功，就以最近那次为准，判为不一致。
 * 第 12 轮审查 F2："最近一次"包括还没完成的：按最后动静的时间排（完成了按完成时间，没完成的按登记时间），所以登记得更晚、
 * 还停在 pending（正在跑，或中断后停在那里）、crashed、deferred、skipped、failed 的那一次排在旧的成功前面，判为不一致；
 * 时间相同时按没成功的算。原来只看有完成时间的记录，没完成的那次被排除，旧的成功照样放行。
 * 举一反三：成功的那次之后，runner 停机或上一轮没跑完、漏掉了一个该跑对账的时刻（foundation.cycle 的漏跑行，`missed.ts`），
 * 那一次对账也没成功，同样判为不一致；漏跑超过 7 天只记一行汇总（due 为空、带 truncatedBefore），按漏过对账算。
 */
export const RECONCILE_JOB = "trading.reconcile";
export async function trialEvidence(db: Queryable, scope: string): Promise<{ status: string | null; ledgerMatches: boolean }> {
  const trial = (await db.query<{ status: string; updated_at: Date | string }>("select status, updated_at from trial_runs where scope = $1 order by updated_at desc limit 1", [scope])).rows[0];
  const latest = (await db.query<{ status: string; finished_at: Date | string | null }>(
    `select status, finished_at from job_runs where scope = $1 and job = $2
      order by greatest(created_at, coalesce(finished_at, created_at)) desc, (status <> 'ok') desc limit 1`,
    [scope, RECONCILE_JOB],
  )).rows[0];
  const passedAt = trial?.status === "passed" ? new Date(trial.updated_at).getTime() : NaN;
  const reconciledAt = latest?.status === "ok" && latest.finished_at !== null ? new Date(latest.finished_at).getTime() : NaN;
  const status = trial?.status ?? null;
  if (!(Number.isFinite(passedAt) && Number.isFinite(reconciledAt) && reconciledAt > passedAt)) return { status, ledgerMatches: false };
  const missed = (await db.query<{ n: string }>(
    `select count(*)::text as n from job_runs
      where scope = $1 and job = $2 and status = 'pending' and expected and created_at > $3
        and (details->'due' @> $4::jsonb or details->>'truncatedBefore' is not null)`,
    [scope, MISSED_JOB, new Date(reconciledAt).toISOString(), JSON.stringify([RECONCILE_JOB])],
  )).rows[0];
  return { status, ledgerMatches: Number(missed?.n ?? "0") === 0 };
}

/**
 * 心跳变绿的证据（plan 1.3"进入 watch"、第 11 节第 5 步）：since 之后有一次成功的心跳任务。心跳任务只在本轮应跑的任务都成功后才发
 * （plan 4.7），所以这里只读它的记录，不自己发心跳（第四次审查 F7：旧的首次启动检查直接 ping，用送达结果代替了任务完成的证据）。
 * 第 12 轮审查 F2 举一反三："为绿"看的是现在：最近那次成功之后又有一次心跳任务失败或中断（failed、crashed），就不算绿。
 * 还停在 pending 的不算失败——每轮开始时到点的任务先登记成 pending，deploy.sh 轮询 heartbeat-since 时正好碰上那一轮还在跑。
 */
export async function heartbeatSince(db: Queryable, scope: string, since: Date): Promise<boolean> {
  const r = await db.query<{ ok_at: Date | string | null; bad_after: string }>(
    `with last_ok as (
       select max(finished_at) as at from job_runs where scope = $1 and job = 'notify.heartbeat' and status = 'ok' and finished_at is not null and finished_at > $2
     )
     select (select at from last_ok) as ok_at,
            (select count(*)::text from job_runs, last_ok where scope = $1 and job = 'notify.heartbeat' and status in ('failed', 'crashed')
               and last_ok.at is not null and greatest(created_at, coalesce(finished_at, created_at)) >= last_ok.at) as bad_after`,
    [scope, since.toISOString()],
  );
  const row = r.rows[0];
  return !!row?.ok_at && Number(row.bad_after ?? "0") === 0;
}

/**
 * 管理命令的标准输入（scripts/runner/lib.sh#admin 以 root 拼好）：先是 evidence.json 的内容，之后可以有一行 AUTH_MARKER，
 * 再往下是刚从 origin/main 取到的 docs/ops/authorizations.md（AGENTS.md 第 5 节：先 fetch 再读 main 上的那一份）。
 * 没有这一行（取最新失败、文件不在、这个命令不需要授权）就是没有授权；不读发布目录里的副本（第四次审查 F2：
 * main 上撤销之后，没更新或已回退的 runner 仍按旧副本放行）。核对记录只收日期和 40 位提交号。
 */
export const AUTH_MARKER = "@@BTDR-AUTHORIZATIONS-FROM-ORIGIN-MAIN@@";
export type AdminInput = { attest: Record<string, string>; authorizationsMain: string | null };
export function parseAdminInput(text: string): AdminInput {
  const at = text.indexOf(AUTH_MARKER);
  const evidenceText = (at >= 0 ? text.slice(0, at) : text).trim();
  const authorizationsMain = at >= 0 ? text.slice(at + AUTH_MARKER.length).replace(/^\r?\n/, "") : null;
  const attest: Record<string, string> = {};
  if (evidenceText) {
    const parsed = JSON.parse(evidenceText) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$|^[0-9a-f]{40}$/.test(v)) attest[k] = v;
    }
  }
  return { attest, authorizationsMain: authorizationsMain && authorizationsMain.trim() ? authorizationsMain : null };
}
