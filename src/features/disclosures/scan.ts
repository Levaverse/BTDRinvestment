import { BTDR_CIK } from "@/lib/adapters/edgar";
import type { FilingRow } from "@/lib/adapters/edgar/parse";
import { addTradingDays, easternDate } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import { enqueueAt } from "@/lib/notify/outbox";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { acknowledged, loadState, transition } from "@/lib/state/system-state";
import { easternSlot, filedAt, filingHash, guarded, isInterrupted, isTradingDaySafe, SCAN_TIMES, sha256, type Interruption } from "./shared";

// disclosures.scan（plan 1.4、4.2，W-06、W-16、W-20）：
//   1. 读 EDGAR 提交清单（读不出、被拦、形状不对都算这一次读不到，不解析）；
//   2. 清单里每一份按文件编号去重；已经读全的不再读，没读全的（新的，或上一轮中断、附件缺失的）这一轮重读：
//      列目录，读全部 htm 附件，正文、附件哈希和整份的原文哈希都存下；有一个附件读不了就标"没读全"，读全之前 readComplete 不交给取数；
//   3. 每次扫描写一条扫描回执：扫描时间、是否完整、最新披露编号、没读全的编号；
//   4. 连续 3 个交易日一次完整的扫描都没有（读不到），停买（W-03）并通知一次（W-04）。
export const JOB = "disclosures.scan";
export const PAUSE_AFTER_DAYS = 3;
export const PAUSE_FLAG = "disclosures-unreadable";
/** 往回最多看多少个日历日的回执来数连续读不到的交易日。 */
const STREAK_LOOKBACK_DAYS = 40;

/**
 * 排程（美东）：交易日 08:00、12:00、16:30、20:00（plan 1.4）；另外交易日 09:30 到 15:30 每 15 分钟一次——
 * 有待执行的买入时下单前要有 30 分钟内的完整扫描（plan 2.6 第 5 项），due() 读不了数据库、不知道有没有待执行的买入，
 * 所以这段时间一律扫；没有新披露时一次扫描只发一个清单请求。
 */
export function isDue(now: Date): boolean {
  const { day, hhmm } = easternSlot(now);
  if (!isTradingDaySafe(day)) return false;
  if ((SCAN_TIMES as readonly string[]).includes(hhmm)) return true;
  return hhmm >= "09:30" && hhmm <= "15:30" && Number(hhmm.slice(3)) % 15 === 0;
}

type DocRead = { name: string; complete: boolean; contentType: string | null; bytes: number | null; sha256: string | null; body: string | null; reason?: string };
type FilingRead = { complete: boolean; docs: DocRead[]; reason?: string };

const folderUrl = (accession: string) => `https://www.sec.gov/Archives/edgar/data/${Number(BTDR_CIK)}/${accession.replaceAll("-", "")}`;

/** 清单按文件编号去重（同一份出现两次只记一条），新的在前。 */
export function uniqueFilings(rows: FilingRow[]): FilingRow[] {
  const seen = new Map<string, FilingRow>();
  for (const r of rows) if (!seen.has(r.accession)) seen.set(r.accession, r);
  const key = (r: FilingRow) => filedAt(r) ?? "";
  return [...seen.values()].sort((a, b) => (key(a) === key(b) ? (a.accession < b.accession ? 1 : -1) : key(a) < key(b) ? 1 : -1));
}

/** 读一份披露：列目录，逐个读还没读全的 htm 附件。中途被限频或断网就停下，返回中断原因。 */
async function readFiling(ctx: JobContext, accession: string, doneDocs: Set<string>): Promise<FilingRead | { interrupted: Interruption }> {
  const index = await guarded(() => ctx.adapters.edgar.filingIndex(accession));
  if (isInterrupted(index)) return index;
  if (!index.ok) return { complete: false, docs: [], reason: `index-${index.reason}` };
  const plan = index.value;
  const docs: DocRead[] = plan.unreadable.map((name) => ({ name, complete: false, contentType: null, bytes: null, sha256: null, body: null, reason: "not-htm" }));
  for (const name of plan.read) {
    if (doneDocs.has(name)) continue;
    const res = await guarded(() => ctx.adapters.edgar.document(accession, name));
    if (isInterrupted(res)) return res;
    if (!res.ok) {
      docs.push({ name, complete: false, contentType: null, bytes: null, sha256: null, body: null, reason: res.reason });
      continue;
    }
    docs.push({ name, complete: true, contentType: res.value.contentType || null, bytes: res.value.bytes, sha256: sha256(res.value.text), body: res.value.text });
  }
  const completeNames = new Set([...doneDocs, ...docs.filter((d) => d.complete).map((d) => d.name)]);
  const complete = plan.complete && plan.read.every((n) => completeNames.has(n));
  return { complete, docs, reason: complete ? undefined : docs.find((d) => !d.complete)?.reason ?? (plan.complete ? undefined : "index-incomplete") };
}

async function writeFiling(db: Queryable, ctx: JobContext, row: FilingRow, read: FilingRead): Promise<{ complete: boolean; unknownFormNew: boolean }> {
  // 附件：读全的写正文与哈希；读不了的只记下"没读全"，不写正文。已经读全的那一行不被这一轮的失败覆盖（上一轮读到的正文留着）。
  for (const d of read.docs) {
    await db.query(
      `insert into disclosure_documents (scope, produced_by, accession, name, content_type, bytes, sha256, body, complete)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (scope, accession, name) do update set produced_by = excluded.produced_by, content_type = excluded.content_type, bytes = excluded.bytes,
         sha256 = excluded.sha256, body = excluded.body, complete = excluded.complete
       where not disclosure_documents.complete`,
      [ctx.scope, JOB, row.accession, d.name, d.contentType, d.bytes, d.sha256, d.body, d.complete],
    );
  }
  let sourceHash: string | null = null;
  if (read.complete) {
    const stored = (await db.query<{ name: string; sha256: string | null; complete: boolean }>("select name, sha256, complete from disclosure_documents where scope = $1 and accession = $2", [ctx.scope, row.accession])).rows;
    // 读全要以库里为准：每个附件都读全、都有哈希（另一事务改了它就按没读全处理，下一轮再读）。
    if (stored.length > 0 && stored.every((d) => d.complete && d.sha256)) sourceHash = filingHash(stored.map((d) => ({ name: d.name, sha256: d.sha256 as string })));
  }
  const complete = sourceHash !== null;
  const unknownForm = !row.knownForm && row.form !== "6-K" && row.form !== "6-K/A";
  const url = row.primaryDocument ? `${folderUrl(row.accession)}/${row.primaryDocument}` : `${folderUrl(row.accession)}/`;
  const prior = (await db.query<{ unknown_form: boolean }>("select unknown_form from disclosures where scope = $1 and accession = $2", [ctx.scope, row.accession])).rows[0];
  await db.query(
    `insert into disclosures (scope, produced_by, accession, form, filed_at, accepted_raw, url, source_hash, complete, fetched_at, unknown_form)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (scope, accession) do update set produced_by = excluded.produced_by, form = excluded.form, filed_at = excluded.filed_at, accepted_raw = excluded.accepted_raw,
       url = excluded.url, source_hash = excluded.source_hash, complete = excluded.complete, fetched_at = excluded.fetched_at, unknown_form = excluded.unknown_form
     where not disclosures.complete`,
    [ctx.scope, JOB, row.accession, row.form, filedAt(row), row.acceptance, url, sourceHash, complete, ctx.now.toISOString(), unknownForm],
  );
  return { complete, unknownFormNew: unknownForm && prior?.unknown_form !== true };
}

/** 从今天（不是交易日就从上一个交易日）往前数，连着"一次完整扫描都没有"的交易日有几天、从哪天开始。没有回执的那天算断开。 */
export async function unreadableStreak(db: Queryable, scope: string, now: Date): Promise<{ days: number; since: string }> {
  const rows = (await db.query<{ scanned_at: Date | string; complete: boolean }>(
    "select scanned_at, complete from scan_receipts where scope = $1 and scanned_at <= $2 and scanned_at > $3",
    [scope, now.toISOString(), new Date(now.getTime() - STREAK_LOOKBACK_DAYS * 86_400_000).toISOString()],
  )).rows;
  const byDay = new Map<string, boolean>();
  for (const r of rows) {
    const day = easternDate(new Date(r.scanned_at));
    byDay.set(day, (byDay.get(day) ?? false) || r.complete === true);
  }
  const today = easternDate(now);
  let d = isTradingDaySafe(today) ? today : addTradingDays(today, -1);
  let days = 0;
  let since = d;
  for (let i = 0; i < 60 && byDay.get(d) === false; i++) {
    days += 1;
    since = d;
    try {
      d = addTradingDays(d, -1);
    } catch {
      break;
    }
  }
  return { days, since };
}

async function pauseIfStreak(db: Queryable, ctx: JobContext): Promise<{ streak: number; paused: boolean }> {
  const { days, since } = await unreadableStreak(db, ctx.scope, ctx.now);
  if (days < PAUSE_AFTER_DAYS) return { streak: days, paused: false };
  const state = await loadState(db, ctx.scope, JOB, true);
  // 同一段连续读不到只停一次、只通知一次；发起人恢复时已知晓这一段的，也不再停（之后有新的一段才重新停）。
  if (state.pauseReasons.some((r) => r.flag === PAUSE_FLAG && r.basis === since) || acknowledged(state, PAUSE_FLAG, since)) return { streak: days, paused: false };
  const r = await transition(db, { kind: "pause", scope: ctx.scope, level: "buy", reason: `disclosures unreadable for ${days} trading days`, actor: "auto", flag: PAUSE_FLAG, basis: since, producedBy: JOB, now: ctx.now });
  if (!r.ok) throw new Error("pause-refused");
  await enqueueAt(db, { scope: ctx.scope, eventKey: `disclosures.pause:${since}`, level: "immediate", template: "data-unavailable", params: { reason: "disclosures-unreadable", since, days }, producedBy: JOB }, ctx.now);
  return { streak: days, paused: true };
}

type Receipt = { complete: boolean; latest: string | null; unread: string[]; allJudged: boolean };

async function finish(ctx: JobContext, receipt: Receipt, status: JobResult["status"], reason: string | undefined, details: Record<string, string | number | boolean | null | string[]>): Promise<JobResult> {
  return ctx.db(async (db) => {
    await db.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged, unread_accessions) values ($1, $2, $3, $4, $5, $6, $7::text[])", [
      ctx.scope, JOB, ctx.now.toISOString(), receipt.complete, receipt.latest, receipt.allJudged, receipt.unread,
    ]);
    const pause = receipt.complete ? { streak: 0, paused: false } : await pauseIfStreak(db, ctx);
    return { status, reason, details: { ...details, complete: receipt.complete, latestAccession: receipt.latest, unreadableStreak: pause.streak, paused: pause.paused } };
  });
}

export async function runScan(ctx: JobContext): Promise<JobResult> {
  const list = await guarded(() => ctx.adapters.edgar.submissions());
  if (isInterrupted(list) || !list.ok) {
    const reason = isInterrupted(list) ? list.interrupted : `list-${list.reason}`;
    const status = isInterrupted(list) && list.interrupted === "rate-limited" ? "deferred" : "failed";
    return finish(ctx, { complete: false, latest: null, unread: [], allJudged: false }, status, reason, { listed: 0 });
  }
  const filings = uniqueFilings(list.value.filings);
  const known = await ctx.db(async (db) => {
    const done = (await db.query<{ accession: string }>("select accession from disclosures where scope = $1 and complete", [ctx.scope])).rows.map((r) => r.accession);
    const docs = (await db.query<{ accession: string; name: string }>("select accession, name from disclosure_documents where scope = $1 and complete", [ctx.scope])).rows;
    return { done: new Set(done), docs };
  }, { readOnly: true });

  const completeNow = new Set(filings.filter((f) => known.done.has(f.accession)).map((f) => f.accession));
  const newlyComplete: string[] = [];
  const unknownForms: Array<{ accession: string; form: string }> = [];
  let interrupted: Interruption | null = null;
  let firstReason: string | undefined;
  for (const f of filings) {
    if (completeNow.has(f.accession)) continue;
    const doneDocs = new Set(known.docs.filter((d) => d.accession === f.accession).map((d) => d.name));
    const read = await readFiling(ctx, f.accession, doneDocs);
    if (isInterrupted(read)) {
      interrupted = read.interrupted;
      break;
    }
    const written = await ctx.db((db) => writeFiling(db, ctx, f, read));
    if (written.complete) {
      completeNow.add(f.accession);
      newlyComplete.push(f.accession);
    } else firstReason ??= read.reason ?? "incomplete";
    if (written.unknownFormNew) unknownForms.push({ accession: f.accession, form: f.form });
    ctx.fault("disclosures.scan:after-filing");
  }

  if (unknownForms.length) {
    // SEC-06：没见过的类型记下来并提醒，不忽略（一般事项，并进当天汇总；内容只有编号和类型）。
    await ctx.db(async (db) => {
      for (const u of unknownForms) await enqueueAt(db, { scope: ctx.scope, eventKey: `disclosures.unknown-form:${u.accession}`, level: "digest", template: "generic", params: { kind: "unknown-form", accession: u.accession, form: u.form.slice(0, 40) }, producedBy: JOB }, ctx.now);
    });
  }

  const unread = filings.filter((f) => !completeNow.has(f.accession)).map((f) => f.accession);
  const complete = interrupted === null && unread.length === 0;
  // "都已判断"（W-20）：这一次扫描没有新读全的披露——读全的每一份都早于这一轮，已经过了之前轮次的取数与红线判断（plan 1.4 同一轮里扫描后取数、判断）。
  const receipt: Receipt = { complete, latest: filings[0]?.accession ?? null, unread, allJudged: complete && newlyComplete.length === 0 };
  const status: JobResult["status"] = complete ? "ok" : interrupted === "rate-limited" ? "deferred" : "failed";
  const reason = complete ? undefined : interrupted ?? firstReason ?? "incomplete";
  return finish(ctx, receipt, status, reason, { listed: filings.length, newlyComplete: newlyComplete.length, unread: unread.length, unknownForms: unknownForms.length, easternDay: easternDate(ctx.now) });
}

