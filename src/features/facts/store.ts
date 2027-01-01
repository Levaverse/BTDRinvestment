import { readComplete } from "@/lib/contracts/disclosure";
import { readCompletions, recordCompletion } from "@/lib/contracts/completion";
import { day } from "@/lib/contracts/common";
import { easternDate } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import { enqueueAt } from "@/lib/notify/outbox";
import type { JobContext } from "@/lib/runner/types";
import { JOB } from "./calls";
import { derive, type Filing, type StoredFact } from "./derive";
import { DERIVED_UNITS, type FactDraft } from "./keys";

// 事实的读写：一份披露的原始事实、由它们算出的事实和取数凭据（W-07）在同一个事务里提交。
export const OVERDUE_HOURS = 48;

type Row = { fact_key: string; period: string; accession: string; value: string | null; unit: string | null; as_of: unknown; quote: string | null; method: string; status: string; reason: string | null; produced_by: string };
const idOf = (f: { accession: string; key: string; period: string }) => `${f.accession}|${f.key}|${f.period}`;
const contentOf = (f: StoredFact) => JSON.stringify([f.value, f.unit, f.asOf, f.quote, f.method, f.status, f.reason]);

/** 全部事实，另带每一行是谁写的（按 idOf）。 */
async function loadFacts(db: Queryable, scope: string): Promise<{ facts: StoredFact[]; writer: Map<string, string> }> {
  const rows = (await db.query<Row>("select fact_key, period, accession, value, unit, as_of::text as as_of, quote, method, status, reason, produced_by from facts where scope = $1", [scope])).rows;
  const facts = rows.map((r): StoredFact => ({ key: r.fact_key, period: r.period, accession: r.accession, value: r.value, unit: r.unit as StoredFact["unit"], asOf: day(r.as_of), quote: r.quote, method: r.method, status: r.status as StoredFact["status"], reason: r.reason }));
  return { facts, writer: new Map(rows.map((r) => [idOf({ accession: r.accession, key: r.fact_key, period: r.period }), r.produced_by])) };
}
const isDerived = (key: string): boolean => key in DERIVED_UNITS;

async function upsert(db: Queryable, ctx: JobContext, f: StoredFact): Promise<void> {
  // 一直没解决的（待核实 → 待核实）保留首次出现的时刻，48 小时从那时算；别的变化重新计时。
  await db.query(
    `insert into facts (scope, produced_by, fact_key, value, unit, period, as_of, accession, quote, method, status, reason, first_seen_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     on conflict (scope, fact_key, period, accession) do update set produced_by = excluded.produced_by, value = excluded.value, unit = excluded.unit, as_of = excluded.as_of,
       quote = excluded.quote, method = excluded.method, status = excluded.status, reason = excluded.reason,
       first_seen_at = case when facts.status = 'pending' and excluded.status = 'pending' then facts.first_seen_at else excluded.first_seen_at end`,
    [ctx.scope, JOB, f.key, f.value, f.unit, f.period, f.asOf, f.accession, f.quote, f.method, f.status, f.reason, ctx.now.toISOString()],
  );
}

export type Extracted = { accession: string; sourceHash: string; drafts: FactDraft[] };

/**
 * 写一份披露的事实并重算全部推算值。内容没变的行不动，重跑不会让已有的判断凭据失效。
 * revoke（返修 r3 F6）：原文可能换了版的披露。在同一个事务里再核一次：它现在的原文哈希没有"取完"凭据（读的是旧版，或现在没有可用的哈希）的，
 * 本任务写的已确认原始事实撤成待核实（source-changed），依赖它们的推算值随之重算——不论这一轮后来是读成、延后还是没读。
 */
export async function persist(ctx: JobContext, extracted: Extracted | null, revoke: readonly string[] = []): Promise<void> {
  const t = ctx.rules.thresholds;
  await ctx.db(async (db) => {
    // 两轮取数同时写时排队，推算值不会用到对方写了一半的输入。
    await db.query("select pg_advisory_xact_lock(hashtextextended('facts:write:' || $1, 0))", [ctx.scope]);
    const { facts: stored, writer } = await loadFacts(db, ctx.scope);
    const before = new Map(stored.map((f) => [idOf(f), f]));
    const fresh = (extracted?.drafts ?? []).map((d): StoredFact => ({ ...d, accession: extracted?.accession ?? "" }));
    const complete = await readComplete(db, ctx.scope);
    const stale = await staleOf(db, ctx.scope, revoke.filter((a) => a !== extracted?.accession), complete);
    const revoked = stored.flatMap((f): StoredFact[] =>
      stale.has(f.accession) && f.status === "confirmed" && !isDerived(f.key) && writer.get(idOf(f)) === JOB ? [{ ...f, value: null, quote: null, status: "pending", reason: "source-changed" }] : [],
    );
    const changed = new Map(revoked.map((f) => [idOf(f), f]));
    const inputs = [...stored.filter((f) => f.accession !== extracted?.accession).map((f) => changed.get(idOf(f)) ?? f), ...fresh];
    const filings: Filing[] = complete.flatMap((d) => (d.filedAt ? [{ accession: d.accession, form: d.form, filedOn: easternDate(d.filedAt) }] : []));
    const derived = derive(inputs, filings, { couponPlusPct: String(t.couponPlusFallbackPct), cashFloorUsd: String(t.operatingCashFloorUsd), shareLookbackDays: Number(t.shareCountLookbackMaxDays) });
    const next = new Map([...revoked, ...fresh, ...derived].map((f) => [idOf(f), f]));
    for (const f of next.values()) {
      const old = before.get(idOf(f));
      if (!old || contentOf(old) !== contentOf(f)) await upsert(db, ctx, f);
    }
    // 同一个事务里核对本任务维护的全部推算行（不只这一份披露的）：这次没再算出来的，说明输入变了、失去了依据，作废，
    // W-07 不再把旧值送出去。重读后不再出现的原始事实同样作废。场景预置的行（produced_by = fixture）不动。
    for (const f of stored) {
      if (f.status === "void" || next.has(idOf(f))) continue;
      const reread = extracted !== null && f.accession === extracted.accession;
      const stale = isDerived(f.key) && writer.get(idOf(f)) === JOB;
      if (reread || stale) await upsert(db, ctx, { ...f, value: null, quote: null, status: "void", reason: reread && !stale ? "not-found-on-reread" : "input-gone" });
    }
    if (!extracted) return;
    const saved = await recordCompletion(db, { scope: ctx.scope, stage: "extract", accession: extracted.accession, sourceHash: extracted.sourceHash, done: true, at: ctx.now, producedBy: JOB });
    // 读的那一版原文已经不是现在这一版：整个事务回滚，下一轮按新原文重读。
    if (!saved.recorded) throw new Error(`completion-${saved.reason}`);
  });
}

/** 这几份里，现在的原文哈希没有"取完"凭据的（读过的那一版已经不是现在这一版，或者现在没有可用的哈希）。 */
async function staleOf(db: Queryable, scope: string, accessions: string[], complete: Array<{ accession: string; sourceHash: string | null }>): Promise<Set<string>> {
  if (!accessions.length) return new Set();
  const current = new Map(complete.map((d) => [d.accession, d.sourceHash]));
  const done = new Map((await readCompletions(db, scope, accessions)).filter((c) => c.stage === "extract" && c.done).map((c) => [c.accession, c.sourceHash]));
  return new Set(accessions.filter((a) => { const hash = current.get(a) ?? null; return hash === null || done.get(a) !== hash; }));
}

/** 超过 48 小时还"待核实"的：每份披露通知发起人一次（plan 4.3、4.7"超过 48 小时没解决的问题"）。 */
export async function escalate(ctx: JobContext): Promise<number> {
  const limit = new Date(ctx.now.getTime() - OVERDUE_HOURS * 3_600_000).toISOString();
  return ctx.db(async (db) => {
    const rows = (await db.query<{ accession: string; fact_key: string; first_seen_at: Date | string }>(
      "select accession, fact_key, first_seen_at from facts where scope = $1 and status = 'pending' and first_seen_at < $2 order by accession, fact_key, period",
      [ctx.scope, limit],
    )).rows;
    let sent = 0;
    for (const accession of new Set(rows.map((r) => r.accession))) {
      const mine = rows.filter((r) => r.accession === accession);
      const since = new Date(Math.min(...mine.map((r) => new Date(r.first_seen_at).getTime()))).toISOString();
      const made = await enqueueAt(db, {
        scope: ctx.scope, eventKey: `facts.overdue:${accession}`, level: "immediate", template: "overdue-issue", producedBy: JOB,
        params: { summary: "披露里的事实超过 48 小时没核实，相关条件按不满足", accession, since, facts: [...new Set(mine.map((r) => r.fact_key))].slice(0, 50) },
      }, ctx.now);
      if (made.created) sent += 1;
    }
    return sent;
  });
}
