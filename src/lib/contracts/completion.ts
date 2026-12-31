import { createHash } from "node:crypto";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { iso, IsoTime, Scope } from "./common";

// ── 地基修订（F1 首批卡点，disclosures 审查 F1）：取数与红线判断的完成凭据（W-07 取数、W-08 判断、W-20 回执） ──
// 计划 2.6 第 5 项：扫到的每一份披露都已读全、取数、判断过红线才下单。回执的 all_judged 只是 disclosures 自己的说法，
// 证明不了"这一份、这一版原文"真的被 facts 取过数、被 rules 判断过。这里给两个阶段各定一张可核对的凭据：
//   - extract（W-07，写入者 facts.extract）：这份披露的这一版原文已经取完数——每个键都已写成 confirmed、pending 或 void，
//     重读用完也算完成；还在重读、被限额挡住、没读成的，写"未完成"（done = false，带简短原因）。
//   - judge（W-08，写入者 rules.decide）：在这份披露的这一版原文的取数结果上，红线（plan 2.4）逐条判断过。
// 凭据按 运行范围（scope）+ 披露编号 + 原文哈希（disclosures.source_hash）匹配；核对时：
//   - 没有凭据、凭据是"未完成"、凭据的原文哈希不是这份披露现在的 source_hash（原文换过）、写入者不对，都算没有；
//   - 判断凭据早于取数凭据（取数在判断之后又改过结论）也算没判断；
//   - 凭据的时刻晚于核对时点（asOf，下单前就是下单检查的 now）也算没有：证明不了"在这之前已经取数、判断过"（返修第 1 轮 F2）；
//   - 判断凭据记下它所依据的事实版本（factsHash，见 factsVersion），和这份披露现在的事实版本不同也算没判断：同一原文、同一时刻
//     重新取数并改了事实，旧判断就不算（返修第 2 轮 F1；只比原文哈希和时刻分不出来）。
// 存放（AI 代决，可撤回，见 docs/decisions/foundation.md）：不新建表，借 job_runs 的一行：cycle_id = "completion:<披露编号>"、
// job = "completion:<阶段>"、expected = false；完成记 ok、未完成记 deferred（都不进 jobIssues、漏跑与 shadow 计数）；
// details 只有 { completion: 1, stage, accession, sourceHash }（判断凭据另有 factsHash），不放原文和入参；finished_at 是阶段得出这个结论的时刻。
// 每个范围、每份披露、每个阶段只有一行（job_runs 的 unique (scope, cycle_id, job)），重写就覆盖。调用方只经下面的函数读写，
// 不直接碰这几行——以后换成专用表只改这个文件。

export const CompletionStage = z.enum(["extract", "judge"]);
export type CompletionStage = z.infer<typeof CompletionStage>;

/** 各阶段唯一的写入任务（docs/wiring.md"任务名"）。场景预置的行（produced_by = fixture）只在 e2e- 范围里算数。 */
export const COMPLETION_WRITERS: Readonly<Record<CompletionStage, string>> = Object.freeze({ extract: "facts.extract", judge: "rules.decide" });

const SHA256 = /^[0-9a-f]{64}$/;
const Accession = z.string().min(1).max(64).regex(/^\S+$/);
const SourceHash = z.string().regex(SHA256, "原文哈希写 64 位小写十六进制（disclosures.source_hash）");
const ShortReason = z.string().trim().min(1).max(200).regex(/^[^\r\n]*$/, "原因要简短：一行");

export const CompletionInput = z
  .object({
    scope: Scope,
    stage: CompletionStage,
    accession: Accession,
    sourceHash: SourceHash,
    done: z.boolean(),
    at: z.date(),
    producedBy: z.string(),
    reason: ShortReason.optional(),
    /** 只有 judge：判断时读到的事实版本（factsVersion，和读事实在同一事务里取）。done = true 时必填。 */
    factsHash: z.string().regex(SHA256, "事实版本写 64 位小写十六进制（factsVersion）").optional(),
  })
  .superRefine((v, ctx) => {
    if (v.stage === "judge" && v.done && v.factsHash === undefined) ctx.addIssue({ code: "custom", path: ["factsHash"], message: "判断凭据要写所依据的事实版本 factsHash" });
    if (v.stage === "extract" && v.factsHash !== undefined) ctx.addIssue({ code: "custom", path: ["factsHash"], message: "factsHash 只写在判断凭据上" });
    if (v.producedBy !== COMPLETION_WRITERS[v.stage]) ctx.addIssue({ code: "custom", path: ["producedBy"], message: `${v.stage} 凭据只由 ${COMPLETION_WRITERS[v.stage]} 写` });
    if (!v.done && v.reason === undefined) ctx.addIssue({ code: "custom", path: ["reason"], message: "未完成的凭据要写简短原因" });
    if (Number.isNaN(v.at.getTime())) ctx.addIssue({ code: "custom", path: ["at"], message: "at 不是有效时刻" });
  });
export type CompletionInput = z.input<typeof CompletionInput>;

export const CompletionSchema = z.object({
  scope: Scope,
  stage: CompletionStage,
  accession: z.string(),
  sourceHash: z.string().nullable(),
  done: z.boolean(),
  at: IsoTime.nullable(),
  producedBy: z.string(),
  reason: z.string().nullable(),
  factsHash: z.string().nullable(),
});
export type Completion = z.infer<typeof CompletionSchema>;

export type RecordResult = { recorded: true } | { recorded: false; reason: "no-disclosure" | "disclosure-unread" | "hash-mismatch" | "facts-mismatch" };

const cycleOf = (accession: string) => `completion:${accession}`;
const jobOf = (stage: CompletionStage) => `completion:${stage}`;

// 返修第 2 轮 F1：事实版本。一份披露在本范围里的全部 facts 行（键、期间、值、单位、日期、状态、摘录、方法、原因），
// 按键、期间排好后的 SHA-256；没有事实也有一个固定值。不含 id、写入者和写入时刻：同样的事实重写一遍版本不变，旧判断照样算。
async function factsVersions(db: Queryable, scope: string, accessions: string[]): Promise<Map<string, string>> {
  const rows = (await db.query<Record<string, string | null>>(
    "select accession, fact_key, period, value, unit, as_of::text as as_of, status, quote, method, reason from facts where scope = $1 and accession = any($2::text[])",
    [scope, accessions],
  )).rows;
  const out = new Map<string, string>();
  for (const a of accessions) {
    // 按 (键, 期间) 在 JS 里排序，不依赖数据库的排序规则；(scope, fact_key, period, accession) 唯一，顺序确定。
    const list = rows
      .filter((r) => r.accession === a)
      .map((r) => [r.fact_key, r.period, r.value, r.unit, r.as_of, r.status, r.quote, r.method, r.reason])
      .sort((x, y) => { const kx = `${x[0]}\u0000${x[1]}`, ky = `${y[0]}\u0000${y[1]}`; return kx < ky ? -1 : kx > ky ? 1 : 0; });
    out.set(a, createHash("sha256").update(JSON.stringify(list)).digest("hex"));
  }
  return out;
}

/** 这份披露现在的事实版本。rules.decide 读事实时在同一事务里取，判断完写进判断凭据的 factsHash。 */
export async function factsVersion(db: Queryable, scope: string, accession: string): Promise<string> {
  return (await factsVersions(db, scope, [accession])).get(accession) ?? "";
}

/**
 * 写一张凭据（在写入者自己的事务里调用，和这一阶段的产物——facts 行、决策行——一起提交或一起回滚）。
 * 这份披露在本范围里不存在、还没读全，或传入的原文哈希不是它现在的 source_hash（读的是旧版），都不写，返回原因；
 * 判断凭据传入的事实版本不是现在的 factsVersion（判断之后事实又改过），也不写（facts-mismatch）。
 * 输入不合格（阶段与写入者对不上、哈希写法不对、未完成却没写原因、完成的判断没写事实版本）抛错。
 * 同一阶段重跑、结论没变的不必再写：重写会把时刻往后挪，判断凭据早于它就要等下一次判断（只会少买，不会多买）。
 */
export async function recordCompletion(db: Queryable, input: CompletionInput): Promise<RecordResult> {
  const v = CompletionInput.parse(input);
  const d = (await db.query<{ complete: boolean; source_hash: string | null }>("select complete, source_hash from disclosures where scope = $1 and accession = $2", [v.scope, v.accession])).rows[0];
  if (!d) return { recorded: false, reason: "no-disclosure" };
  if (d.complete !== true || d.source_hash === null) return { recorded: false, reason: "disclosure-unread" };
  if (d.source_hash !== v.sourceHash) return { recorded: false, reason: "hash-mismatch" };
  if (v.factsHash !== undefined && v.factsHash !== (await factsVersion(db, v.scope, v.accession))) return { recorded: false, reason: "facts-mismatch" };
  const at = v.at.toISOString();
  const details = JSON.stringify({ completion: 1, stage: v.stage, accession: v.accession, sourceHash: v.sourceHash, ...(v.factsHash === undefined ? {} : { factsHash: v.factsHash }) });
  await db.query(
    `insert into job_runs (scope, produced_by, cycle_id, job, expected, status, reason, details, started_at, finished_at)
     values ($1, $2, $3, $4, false, $5, $6, $7::jsonb, $8, $8)
     on conflict (scope, cycle_id, job) do update
       set produced_by = excluded.produced_by, expected = false, status = excluded.status, reason = excluded.reason,
           details = excluded.details, started_at = excluded.started_at, finished_at = excluded.finished_at`,
    [v.scope, v.producedBy, cycleOf(v.accession), jobOf(v.stage), v.done ? "ok" : "deferred", v.done ? null : (v.reason ?? null), details, at],
  );
  return { recorded: true };
}

/** 读回凭据（不论完成与否），按披露编号、阶段排序；给了 accessions 只读这几份。 */
export async function readCompletions(db: Queryable, scope: string, accessions?: string[]): Promise<Completion[]> {
  const rows = (await db.query<Record<string, unknown>>(
    `select cycle_id, job, status, reason, produced_by, details, finished_at from job_runs
      where scope = $1 and job = any($2::text[]) and cycle_id like 'completion:%' and ($3::text[] is null or cycle_id = any($3::text[]))
      order by cycle_id, job`,
    [scope, CompletionStage.options.map(jobOf), accessions ? accessions.map(cycleOf) : null],
  )).rows;
  const out: Completion[] = [];
  for (const r of rows) {
    const stage = String(r.job).slice("completion:".length) as CompletionStage;
    const accession = String(r.cycle_id).slice("completion:".length);
    const details = (r.details ?? {}) as Record<string, unknown>;
    // details 里写的编号、阶段和行的键对不上（不是经 recordCompletion 写的），哈希按没有算。
    const consistent = details.completion === 1 && details.stage === stage && details.accession === accession && typeof details.sourceHash === "string";
    out.push(CompletionSchema.parse({
      scope, stage, accession,
      sourceHash: consistent ? (details.sourceHash as string) : null,
      done: r.status === "ok", at: iso(r.finished_at), producedBy: String(r.produced_by),
      reason: r.reason === null || r.reason === undefined ? null : String(r.reason),
      factsHash: consistent && typeof details.factsHash === "string" ? details.factsHash : null,
    }));
  }
  return out;
}

/**
 * 一份披露的一个阶段核对成什么样：
 *   done 齐了；missing 没有凭据；incomplete 凭据是"未完成"；stale-hash 凭据的原文哈希不是现在的 source_hash；
 *   untrusted 写入者不是这一阶段的任务（e2e- 范围另认场景预置的 fixture）；after-check 凭据的时刻晚于核对时点 asOf（等于 asOf 算在之前）；
 *   before-extract（只有 judge）判断早于最近一次取数；stale-facts（只有 judge）判断所依据的事实版本不是这份披露现在的事实版本
 *   （没写版本的也算）；no-source 披露本身不在、没读全或没有原文哈希，无从核对。
 */
export type CompletionState = "done" | "missing" | "incomplete" | "stale-hash" | "stale-facts" | "untrusted" | "after-check" | "before-extract" | "no-source";
export type CompletionCheck = { accession: string; sourceHash: string | null; extract: CompletionState; judge: CompletionState; ok: boolean };

const trustedWriter = (scope: string, stage: CompletionStage, producedBy: string) =>
  producedBy === COMPLETION_WRITERS[stage] || (scope.startsWith("e2e-") && producedBy === "fixture");

/**
 * 逐份核对取数与判断凭据（W-07、W-08），以 asOf 为核对时点（下单前传下单检查的 now，写回执时传扫描时刻）：
 * 时刻晚于 asOf 的凭据不算。结果按传入的顺序、去重；ok 只在两个阶段都是 done 时为 true。asOf 不是有效时刻时抛错。
 */
export async function checkCompletion(db: Queryable, scope: string, accessions: string[], asOf: Date): Promise<CompletionCheck[]> {
  const limit = asOf.getTime();
  if (Number.isNaN(limit)) throw new Error("checkCompletion: asOf 不是有效时刻");
  const list = [...new Set(accessions)];
  if (list.length === 0) return [];
  const discs = new Map(
    (await db.query<{ accession: string; complete: boolean; source_hash: string | null }>(
      "select accession, complete, source_hash from disclosures where scope = $1 and accession = any($2::text[])",
      [scope, list],
    )).rows.map((r) => [r.accession, r]),
  );
  const creds = await readCompletions(db, scope, list);
  const facts = await factsVersions(db, scope, list);
  return list.map((accession) => {
    const d = discs.get(accession);
    const source = d && d.complete === true && typeof d.source_hash === "string" && SHA256.test(d.source_hash) ? d.source_hash : null;
    if (source === null) return { accession, sourceHash: d?.source_hash ?? null, extract: "no-source", judge: "no-source", ok: false };
    const stateOf = (stage: CompletionStage): CompletionState => {
      const c = creds.find((x) => x.accession === accession && x.stage === stage);
      if (!c) return "missing";
      if (!trustedWriter(scope, stage, c.producedBy)) return "untrusted";
      if (!c.done) return "incomplete";
      if (c.sourceHash !== source || c.at === null) return "stale-hash";
      if (stage === "judge" && c.factsHash !== facts.get(accession)) return "stale-facts";
      if (Date.parse(c.at) > limit) return "after-check";
      return "done";
    };
    const extract = stateOf("extract");
    let judge = stateOf("judge");
    if (judge === "done" && extract === "done") {
      const at = (stage: CompletionStage) => Date.parse(creds.find((x) => x.accession === accession && x.stage === stage)?.at ?? "");
      if (!(at("judge") >= at("extract"))) judge = "before-extract";
    }
    return { accession, sourceHash: source, extract, judge, ok: extract === "done" && judge === "done" };
  });
}

/**
 * 给 disclosures 写回执用（W-20 的 all_judged）：这些披露是否都已取数、判断过（每一份都 ok）。
 * 传本轮清单里的每一份（以及表里本范围已有、还没判断的）和这次扫描的时刻（asOf，晚于它的凭据不算）；空清单按 true（没有要判断的）。
 * W-20 下单前不只信回执里的 all_judged，会按同一口径、以下单检查时点再核对一次（scan-receipt.ts#latestScanCovering）。
 */
export async function allJudged(db: Queryable, scope: string, accessions: string[], asOf: Date): Promise<boolean> {
  return (await checkCompletion(db, scope, accessions, asOf)).every((c) => c.ok);
}
