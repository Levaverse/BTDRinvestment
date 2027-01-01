import { DateTime } from "luxon";
import { ZONE } from "@/lib/calendar";
import { claudeCostUsd, claudeWorstCaseUsd, CLAUDE_MODEL, CODEX_MODEL, MAX_CALLS_PER_DISCLOSURE, type LlmFailure, type LlmResult } from "@/lib/adapters/llm/parse";
import type { Queryable } from "@/lib/db/types";
import { Deferred, type JobContext } from "@/lib/runner/types";
import { OutputSchema, type Output, type Prompt } from "./prompt";

// 模型调用与额度（plan 4.3，docs/wiring.md"W-17 的最坏预留"、G2-g6-04）：
//   - 每次调用前先在 model_calls 记一行 reserved；Claude 一方按最坏费用预留，本月合计会超过 10 美元就不发；
//   - 返回后按实际费用结算；费用不明的（超时、断网、拒答、截断）预留不释放，仍占额度；
//   - 单份披露每家最多 3 次，429、超时、没读成都算；
//   - 读成的那一次，输出连同原文哈希记进这一行的 usage（键 reuse）：另一家这一轮没读成、下一轮再来时直接复用，不再花这一家的次数，
//     也不会因为次数用满就把已经读成的一方当作"没读成"。原文换了一版（哈希不同）就不复用，重新读、重新核对。
export const JOB = "facts.extract";
export const MONTHLY_BUDGET_USD = "10";
export type Provider = "claude" | "codex";
export type Reservation = { ok: true; id: string; attempt: number } | { ok: false; reason: "budget" | "call-limit" };

/** 本月（美东月份）的起止时刻。 */
export function monthRange(now: Date): { month: string; from: string; to: string } {
  const start = DateTime.fromJSDate(now, { zone: ZONE }).startOf("month");
  return { month: start.toFormat("yyyy-MM"), from: start.toUTC().toISO() ?? "", to: start.plus({ months: 1 }).toUTC().toISO() ?? "" };
}

/** 这个月再预留一次会不会超限：已结算的按实际费用，没结算或费用不明的按预留。 */
async function budgetLeft(db: Queryable, scope: string, now: Date): Promise<boolean> {
  const { from, to } = monthRange(now);
  const r = await db.query<{ fits: boolean }>(
    `select coalesce(sum(coalesce(cost_usd, reserve_usd, 0)), 0) + $4::numeric <= $5::numeric as fits
       from model_calls where scope = $1 and provider = 'claude' and started_at >= $2 and started_at < $3`,
    [scope, from, to, claudeWorstCaseUsd(), MONTHLY_BUDGET_USD],
  );
  return r.rows[0]?.fits === true;
}
export const hasBudget = (ctx: JobContext): Promise<boolean> => ctx.db((db) => budgetLeft(db, ctx.scope, ctx.now), { readOnly: true });

/** 在调用方的事务里预留一次调用。先取事务级咨询锁再合计，两份披露同时来也不会一起超限；锁随事务释放。 */
export async function reserveCall(db: Queryable, scope: string, accession: string, provider: Provider, now: Date): Promise<Reservation> {
  await db.query("select pg_advisory_xact_lock(hashtextextended('model_calls:budget:' || $1, 0))", [scope]);
  const used = await db.query<{ n: number }>("select coalesce(max(attempt), 0)::int as n from model_calls where scope = $1 and accession = $2 and provider = $3", [scope, accession, provider]);
  const attempt = Number(used.rows[0]?.n ?? 0) + 1;
  if (attempt > MAX_CALLS_PER_DISCLOSURE) return { ok: false, reason: "call-limit" };
  if (provider === "claude" && !(await budgetLeft(db, scope, now))) return { ok: false, reason: "budget" };
  const row = await db.query<{ id: string }>(
    `insert into model_calls (scope, produced_by, accession, provider, attempt, status, model, reserve_usd, started_at)
     values ($1, $2, $3, $4, $5, 'reserved', $6, $7, $8) returning id`,
    [scope, JOB, accession, provider, attempt, provider === "claude" ? CLAUDE_MODEL : CODEX_MODEL, provider === "claude" ? claudeWorstCaseUsd() : null, now.toISOString()],
  );
  return { ok: true, id: row.rows[0]?.id ?? "", attempt };
}

/** 明确没有产生费用的失败：服务端拒收，没有跑模型。其余失败费用不明，预留留着。 */
const NOT_BILLED = new Set<LlmFailure | "rate-limited">(["overloaded", "spend-limit", "retention-required", "request-error", "rate-limited", "prompt-too-long", "call-limit"]);

type Settled = { status: "ok" | "failed" | "unknown"; cost: string | null; usage: string | null; reason: string | null };
/**
 * 失败时地基（W-17 的 LlmResult）不带已知用量：截断、格式不符这类其实已计费的调用，费用按不明处理，最坏预留不释放，
 * 照样占本月额度（保守；见 docs/decisions/facts.md"需要地基变更"）。
 */
function settlement(provider: Provider, result: LlmResult<Output> | { ok: false; reason: "rate-limited" | "transport" }, sourceHash: string): Settled {
  if (result.ok) {
    const usage = { ...(result.usage ?? {}), reuse: { sourceHash, fields: result.data.fields } };
    return { status: "ok", cost: provider === "claude" ? claudeCostUsd(result.usage) : null, usage: JSON.stringify(usage), reason: result.usageKnown ? null : "usage-unknown" };
  }
  const unknown = provider === "claude" && (result.reason === "timeout" || result.reason === "transport");
  return { status: unknown ? "unknown" : "failed", cost: provider === "claude" && NOT_BILLED.has(result.reason) ? "0" : null, usage: null, reason: result.reason };
}

const settle = (ctx: JobContext, id: string, s: Settled) =>
  ctx.db((db) => db.query("update model_calls set status = $3, cost_usd = $4, usage = $5::jsonb, reason = $6, finished_at = $7 where scope = $1 and id = $2", [ctx.scope, id, s.status, s.cost, s.usage, s.reason, ctx.clock.now().toISOString()]));

export type ReadResult =
  | { kind: "ok"; output: Output }
  /** 次数用满，不会再读。 */
  | { kind: "exhausted" }
  /** 这一轮不再读，下一轮接着来；stop：这一家这一轮对别的披露也不用再试。 */
  | { kind: "later"; reason: string; stop: boolean; notifyOwner: boolean };

/** 这一家对这一版原文已经读成过：取回那次的输出（重新按格式校验）；没有、或原文换了一版，返回 null。 */
export async function earlierOutput(ctx: JobContext, provider: Provider, accession: string, sourceHash: string): Promise<Output | null> {
  const rows = await ctx.db(
    (db) => db.query<{ reuse: unknown }>(
      `select usage -> 'reuse' as reuse from model_calls
        where scope = $1 and accession = $2 and provider = $3 and produced_by = $4 and status = 'ok' and usage -> 'reuse' ->> 'sourceHash' = $5
        order by attempt desc limit 1`,
      [ctx.scope, accession, provider, JOB, sourceHash],
    ),
    { readOnly: true },
  );
  const reuse = rows.rows[0]?.reuse as { fields?: unknown } | undefined;
  const parsed = OutputSchema.safeParse({ fields: reuse?.fields });
  return parsed.success ? parsed.data : null;
}

/** 一家模型读一份披露：这一版原文读成过就复用；否则没读成就重读，直到读成、次数用满或不该再试。 */
export async function readWith(ctx: JobContext, provider: Provider, accession: string, sourceHash: string, prompt: Prompt): Promise<ReadResult> {
  const earlier = await earlierOutput(ctx, provider, accession, sourceHash);
  if (earlier) return { kind: "ok", output: earlier };
  for (;;) {
    const r = await ctx.db((db) => reserveCall(db, ctx.scope, accession, provider, ctx.now));
    if (!r.ok) return r.reason === "budget" ? { kind: "later", reason: "budget-reached", stop: true, notifyOwner: false } : { kind: "exhausted" };
    let result: LlmResult<Output>;
    try {
      result = await ctx.adapters.llm.extract({ provider, accession, prompt: { system: prompt.system, user: prompt.user }, schema: OutputSchema, callsSoFar: r.attempt - 1 });
    } catch (error) {
      const limited = error instanceof Deferred;
      await settle(ctx, r.id, settlement(provider, { ok: false, reason: limited ? "rate-limited" : "transport" }, sourceHash));
      // 限频：这一轮不再发；断网等异常：请求可能已经送到，费用按不明处理。下一轮再读，次数照算。
      return { kind: "later", reason: limited ? "rate-limited" : "llm-unreachable", stop: true, notifyOwner: false };
    }
    await settle(ctx, r.id, settlement(provider, result, sourceHash));
    if (result.ok) return { kind: "ok", output: result.data };
    if (r.attempt >= MAX_CALLS_PER_DISCLOSURE && !result.notifyOwner) return { kind: "exhausted" };
    if (!result.retryable) return { kind: "later", reason: result.reason, stop: result.notifyOwner, notifyOwner: result.notifyOwner };
  }
}
