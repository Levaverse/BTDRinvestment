import { DateTime } from "luxon";
import { easternDate, isTradingDay, ZONE } from "@/lib/calendar";
import { readCompletions, recordCompletion } from "@/lib/contracts/completion";
import { readComplete, readCompleteWithBodies, type Disclosure } from "@/lib/contracts/disclosure";
import { enqueueAt } from "@/lib/notify/outbox";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { hasBudget, JOB, monthRange, readWith } from "./calls";
import { reconcile, unreadFacts, type Source } from "./check";
import { buildPrompt } from "./prompt";
import { escalate, persist } from "./store";
import { joinDocuments, parseDocument } from "./text";

// facts.extract（plan 1.4、4.3，W-06、W-07、W-17）：对读全、还没取过数的披露，新的在前：
//   1. 两家模型各读一次（先 Codex 后 Claude：Codex 不按量计费，它读不成就不花 Claude 的额度）；
//      一家读成、另一家这一轮没读成的，读成的输出按原文哈希留在 model_calls，下一轮复用，不重花次数；
//   2. 核对引用、数值、期间、表格加总，两家一致才确认；3. 按 plan 2.3 算出规则要的事实；
//   4. 事实和取数凭据一起提交；5. 超过 48 小时没解决的通知发起人一次。
//   开读之前，原文换了版的披露先撤回旧版上的确认（返修 r3 F6）。
const SCAN_TIMES = ["08:00", "12:00", "16:30", "20:00"];
/** 一轮里开始读新的一份最多到这么久：不让积压的披露占住 runner，剩下的下一轮接着读。 */
export const TIME_LIMIT_MS = 10 * 60_000;
/** 只读这么多天以内发布的：最远要用到一年前同期的股数，加上回看 31 天和发布滞后。 */
export const READ_WITHIN_DAYS = 550;
/** 股东与内部人申报、程序性往来：不是公司发布的经营或融资披露，不送模型。 */
const NO_FACT_FORMS = /^(3|4|5|144|SC 13[DG]|SCHEDULE 13[DG]|CORRESP|UPLOAD|EFFECT|CERT)(\/A)?$/i;
const HASH = /^[0-9a-f]{64}$/;

/** plan 1.4：交易日 08:00、12:00、16:30、20:00，同一轮里排在扫描之后。 */
export function isDue(now: Date): boolean {
  const t = DateTime.fromJSDate(now, { zone: ZONE });
  const slot = `${String(t.hour).padStart(2, "0")}:${String(Math.floor(t.minute / 5) * 5).padStart(2, "0")}`;
  if (!SCAN_TIMES.includes(slot)) return false;
  try {
    return isTradingDay(easternDate(now));
  } catch {
    return true; // 日历取不到：照跑，多跑一次没有新披露就不花钱。
  }
}

type Todo = Disclosure & { sourceHash: string };
type Outcome = { stop: string | null };

const named = (ctx: JobContext): string[] | null => {
  const v = ctx.scenario?.data.accessions;
  return Array.isArray(v) ? v.map(String) : null;
};

async function pendingDisclosures(ctx: JobContext): Promise<{ read: Todo[]; skip: Todo[]; noHash: number; stale: string[] }> {
  const only = named(ctx);
  return ctx.db(async (db) => {
    const done = new Map((await readCompletions(db, ctx.scope)).filter((c) => c.stage === "extract" && c.done).map((c) => [c.accession, c.sourceHash]));
    const all = (await readComplete(db, ctx.scope)).filter((d) => !only || only.includes(d.accession));
    const usable = all.filter((d): d is Todo => d.sourceHash !== null && HASH.test(d.sourceHash));
    const open = usable.filter((d) => done.get(d.accession) !== d.sourceHash);
    const oldest = ctx.now.getTime() - READ_WITHIN_DAYS * 86_400_000;
    const skip = open.filter((d) => NO_FACT_FORMS.test(d.form) || (d.filedAt !== null && Date.parse(d.filedAt) < oldest));
    const key = (d: Todo) => d.filedAt ?? "9999";
    const read = open.filter((d) => !skip.includes(d)).sort((a, b) => (key(a) === key(b) ? (a.accession < b.accession ? 1 : -1) : key(a) < key(b) ? 1 : -1));
    // 现在这一版原文还没取完数的（含没有可用哈希的）：以前按旧版确认的事实先撤回（store.ts#persist 的 revoke）。
    // 已确认事实所在、现在却不在"读全"清单里的（正在重取新版）也算。
    const listed = new Set((await readComplete(db, ctx.scope)).map((d) => d.accession));
    const held = (await db.query<{ accession: string }>("select distinct accession from facts where scope = $1 and produced_by = $2 and status = 'confirmed'", [ctx.scope, JOB])).rows.map((r) => r.accession).filter((a) => !listed.has(a));
    const stale = [...new Set([...open.map((d) => d.accession), ...all.filter((d) => !usable.includes(d as Todo)).map((d) => d.accession), ...held])];
    return { read, skip, noHash: all.length - usable.length, stale };
  }, { readOnly: true });
}

const notifyBudget = (ctx: JobContext) => {
  const { month } = monthRange(ctx.now);
  return ctx.db((db) => enqueueAt(db, { scope: ctx.scope, eventKey: `facts.budget:${month}`, level: "digest", template: "budget-reached", params: { summary: "读披露的模型额度本月已用完，没读的披露相关条件按不满足", month }, producedBy: JOB }, ctx.now));
};
const notifyProvider = (ctx: JobContext, provider: string, reason: string) =>
  ctx.db((db) => enqueueAt(db, {
    scope: ctx.scope, eventKey: `facts.model:${provider}:${reason}:${easternDate(ctx.now)}`, level: "digest", template: reason === "spend-limit" ? "budget-reached" : "data-unavailable",
    params: { summary: "读披露的模型没读成，相关条件按不满足", provider, reason }, producedBy: JOB,
  }, ctx.now));

async function notDone(ctx: JobContext, d: Todo, reason: string): Promise<void> {
  await ctx.db((db) => recordCompletion(db, { scope: ctx.scope, stage: "extract", accession: d.accession, sourceHash: d.sourceHash, done: false, at: ctx.now, producedBy: JOB, reason }));
}

/** 读一份披露。返回 stop 时，这一轮不再读别的。 */
async function extractOne(ctx: JobContext, d: Todo, counts: { read: number; unread: number; later: number }): Promise<Outcome> {
  const full = (await ctx.db((db) => readCompleteWithBodies(db, ctx.scope, d.accession), { readOnly: true }))[0];
  if (!full || full.sourceHash !== d.sourceHash) {
    counts.later += 1;
    await notDone(ctx, d, "body-missing");
    return { stop: null };
  }
  const doc = joinDocuments(full.documents.map((x) => parseDocument(x.body)));
  const src: Source = { doc, filedOn: easternDate(d.filedAt ?? ctx.now) };
  const save = (drafts: ReturnType<typeof unreadFacts>) => persist(ctx, { accession: d.accession, sourceHash: d.sourceHash, drafts });
  const prompt = buildPrompt(doc);
  const outputs = [];
  for (const provider of ["codex", "claude"] as const) {
    const r = await readWith(ctx, provider, d.accession, d.sourceHash, prompt);
    if (r.kind === "ok") {
      outputs.push(r.output.fields);
      continue;
    }
    if (r.kind === "exhausted") {
      // 首次加 2 次重读都没读成：提到的键记"待核实"，算取完数（不再重读），48 小时后通知发起人。
      await save(unreadFacts(src));
      // Codex 额度用尽是什么样子还没见过（OA-07 待验），用满次数都没读成就提醒一次。
      if (provider === "codex") await notifyProvider(ctx, provider, "unread");
      counts.unread += 1;
      return { stop: null };
    }
    if (r.reason === "budget-reached") await notifyBudget(ctx);
    else if (r.notifyOwner) await notifyProvider(ctx, provider, r.reason);
    await notDone(ctx, d, r.reason);
    counts.later += 1;
    return { stop: r.stop ? r.reason : null };
  }
  const [codex = [], claude = []] = outputs;
  await save(reconcile(claude, codex, src, prompt.dropped));
  counts.read += 1;
  return { stop: null };
}

export async function runExtract(ctx: JobContext): Promise<JobResult> {
  const started = ctx.clock.now().getTime();
  const { read, skip, noHash, stale } = await pendingDisclosures(ctx);
  // 返修 r3 F6：原文换了版，旧版上的确认先撤成待核实、推算值重算；之后不论读成、延后还是没读，规则都拿不到旧版的确认。
  if (stale.length) await persist(ctx, null, stale);
  // 太早的、和不含公司事实的申报：没有规则要用的数，直接记取完，不送模型。
  if (skip.length) await ctx.db(async (db) => {
    for (const d of skip) await recordCompletion(db, { scope: ctx.scope, stage: "extract", accession: d.accession, sourceHash: d.sourceHash, done: true, at: ctx.now, producedBy: JOB });
  });
  const counts = { read: 0, unread: 0, later: 0 };
  let stop: string | null = null;
  for (const d of read) {
    if (ctx.clock.now().getTime() - started >= TIME_LIMIT_MS) stop = "time-limit";
    // 额度不够一次调用就不开始：连不花钱的那一家也不发，免得白白用掉它的 3 次。
    else if (!(await hasBudget(ctx))) {
      stop = "budget-reached";
      await notifyBudget(ctx);
    }
    if (stop) break;
    stop = (await extractOne(ctx, d, counts)).stop;
    if (stop) break;
  }
  const left = read.length - counts.read - counts.unread - counts.later;
  if (stop && left > 0) for (const d of read.slice(-left)) await notDone(ctx, d, stop);
  await persist(ctx, null);
  const overdue = await escalate(ctx);
  const details = { ...counts, left, skipped: skip.length, noHash, overdue };
  if (stop) return { status: stop === "llm-unreachable" ? "failed" : "deferred", reason: stop, details };
  if (counts.later || noHash) return { status: "failed", reason: counts.later ? "not-read" : "no-source-hash", details };
  return { status: "ok", reason: counts.unread ? "unread" : undefined, details };
}
