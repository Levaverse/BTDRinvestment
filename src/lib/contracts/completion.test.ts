import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdapters, type MockSpec } from "@/lib/adapters";
import { fixedClock } from "@/lib/adapters/clock";
import type { Queryable } from "@/lib/db/types";
import { applyVariant, deepMerge, loadScenario, mergeMocks, resolveValues } from "@/lib/debug/scenario";
import { insertSeed } from "@/lib/debug/seed";
import { loadRules } from "@/lib/policy/rules";
import { allJobs } from "@/lib/runner/registry";
import { runCycle } from "@/lib/runner/run-cycle";
import type { JobContext, JsonValue } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { allJudged, checkCompletion, readCompletions, recordCompletion } from "./completion";
import { latestScan, latestScanCovering } from "./scan-receipt";

// 地基修订（F1 首批卡点，disclosures 审查 F1）：取数与红线判断的完成凭据。W-20 下单前（latestScanCovering）不再只信回执的
// all_judged，回执覆盖的每一份披露都要有按范围、编号、原文哈希匹配的取数凭据（facts.extract）和判断凭据（rules.decide）。
// 回归照审查要求：只扫两轮仍被拒；凭据只覆盖部分披露仍被拒；哈希不符仍被拒；凭据齐了才可用。
// disclosures.scan 经地基的任务登记表（registry.allJobs）在锁定场景 disclosures-pre-buy-scan 上实跑，只用 Mock EDGAR。

const A1 = "0001899123-27-000011";
const A2 = "0001899123-27-000012";
const OTHER_HASH = "f".repeat(64);

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());

type Row = Record<string, unknown>;
const worker = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn) as Promise<T>;
const admin = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_migrator", fn) as Promise<T>;
const rows = (scope: string, table: string) => admin(async (q) => (await q.query<Row>(`select * from ${table} where scope = $1`, [scope])).rows);
const hashOf = async (scope: string, accession: string) => String((await rows(scope, "disclosures")).find((d) => d.accession === accession)?.source_hash);

async function scan(scope: string, attempt: number, clock: string) {
  const name = "disclosures-pre-buy-scan";
  const s = applyVariant(loadScenario(name), undefined);
  const values = { scope, clock: s.clock, refs: {} };
  if (attempt === 1 && s.seed) await admin((q) => insertSeed(q, scope, resolveValues(s.seed, values)));
  const jobs = allJobs().filter((j) => j.name === "disclosures.scan");
  for (const step of s.steps) {
    const c = fixedClock(clock);
    const mocks = mergeMocks(resolveValues(s.mocks, values), resolveValues(step.mocks ?? {}, values)) as MockSpec;
    const ctx = {
      scope, cycleId: `${name}:${step.name}:${attempt}`, now: c.now(), clock: c,
      adapters: createAdapters({ mocks, clock: c, env: { ADAPTER_MODE: "mock" } }),
      rules: loadRules(),
      db: (fn: Parameters<TestDb["as"]>[1], o?: { readOnly?: boolean }) => db.as("test_worker", fn, { viewer: "system", ...o }),
      fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true,
      scenario: { name, step: step.name, data: deepMerge(s.data ?? {}, step.data ?? {}) as Record<string, JsonValue> },
    } as unknown as JobContext;
    await runCycle({ ctx, only: ["disclosures.scan"], jobs });
  }
}

const cred = (scope: string, stage: "extract" | "judge", accession: string, sourceHash: string, at: string, done = true) =>
  worker((q) => recordCompletion(q, {
    scope, stage, accession, sourceHash, done, at: new Date(at), producedBy: stage === "extract" ? "facts.extract" : "rules.decide",
    ...(done ? {} : { reason: "retrying" }),
  }));
const covering = (scope: string, at = "2027-01-06T14:45:00Z") => worker((q) => latestScanCovering(q, scope, new Date(at)));

describe("取数与红线判断的完成凭据（W-07、W-08、W-20）", () => {
  it("只扫两轮：回执自称 all_judged，W-20 仍按没取数拒绝；凭据只覆盖部分披露仍拒；哈希不符仍拒；全部齐了才可用", async () => {
    const s = "e2e-completion-two-scans";
    await scan(s, 1, "2027-01-06T14:30:00Z");
    await scan(s, 2, "2027-01-06T14:40:00Z");
    // 复现审查 F1：两轮完整扫描后回执写了 all_judged = true，旧入口 latestScan 照样放行。
    const receipts = (await rows(s, "scan_receipts")).sort((a, b) => Date.parse(String(a.scanned_at)) - Date.parse(String(b.scanned_at)));
    expect(receipts.map((r) => [r.complete, r.all_judged])).toEqual([[true, false], [true, true]]);
    expect(await worker((q) => latestScan(q, s, new Date("2027-01-06T14:45:00Z")))).toMatchObject({ allJudged: true });
    // W-20 下单前：没有任何凭据，拒绝。
    expect(await covering(s)).toEqual({ status: "unavailable", reason: "disclosure-not-extracted" });
    expect(await worker((q) => allJudged(q, s, [A1, A2]))).toBe(false);

    const h1 = await hashOf(s, A1);
    const h2 = await hashOf(s, A2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    // 凭据只覆盖部分披露：A2 取数并判断过，A1 什么都没有。
    await cred(s, "extract", A2, h2, "2027-01-06T14:41:00Z");
    await cred(s, "judge", A2, h2, "2027-01-06T14:42:00Z");
    expect(await covering(s)).toEqual({ status: "unavailable", reason: "disclosure-not-extracted" });
    // A1 取了数、还没判断：报没判断。
    await cred(s, "extract", A1, h1, "2027-01-06T14:41:00Z");
    expect(await covering(s)).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });
    // A1 的判断凭据"未完成"：仍拒。
    await cred(s, "judge", A1, h1, "2027-01-06T14:42:00Z", false);
    expect(await covering(s)).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });
    // 全部齐了：可用，回执原样返回；disclosures 写回执用的 allJudged 也是 true。
    await cred(s, "judge", A1, h1, "2027-01-06T14:43:00Z");
    expect(await covering(s)).toMatchObject({ complete: true, allJudged: true, latestAccession: A2 });
    expect(await worker((q) => allJudged(q, s, [A1, A2]))).toBe(true);

    // 哈希不符：原文换过（重新读到另一版），旧凭据不算数。
    await admin((q) => q.query("update disclosures set source_hash = $3 where scope = $1 and accession = $2", [s, A1, OTHER_HASH]));
    expect(await covering(s)).toEqual({ status: "unavailable", reason: "disclosure-not-extracted" });
    expect((await worker((q) => checkCompletion(q, s, [A1])))[0]).toMatchObject({ extract: "stale-hash", judge: "stale-hash", ok: false });
    // 照旧原文写凭据被拒、不落库；按新原文重新取数、判断后才可用。
    expect(await cred(s, "extract", A1, h1, "2027-01-06T14:44:00Z")).toEqual({ recorded: false, reason: "hash-mismatch" });
    await cred(s, "extract", A1, OTHER_HASH, "2027-01-06T14:44:00Z");
    expect(await covering(s)).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });
    await cred(s, "judge", A1, OTHER_HASH, "2027-01-06T14:44:30Z");
    expect(await covering(s)).toMatchObject({ allJudged: true });
  });

  it("判断早于最近一次取数不算；写入者、输入、披露状态都核对；读回与写入一致", async () => {
    const s = "e2e-completion-rules";
    await admin(async (q) => {
      await q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:50:00Z', true, $2, true)", [s, A1]);
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'fixture', $2, '6-K', '2027-01-05T13:00:00Z', true, $3)", [s, A1, "a".repeat(64)]);
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete) values ($1, 'fixture', $2, '6-K', '2027-01-05T12:00:00Z', false)", [s, A2]);
    });
    const now = "2027-01-06T15:00:00Z";
    const h = "a".repeat(64);
    // A2 没读全：W-20 先报没读全；凭据写不进去。
    expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-unread" });
    expect(await cred(s, "extract", A2, h, "2027-01-06T14:00:00Z")).toEqual({ recorded: false, reason: "disclosure-unread" });
    expect(await cred(s, "extract", "0001899123-27-000099", h, "2027-01-06T14:00:00Z")).toEqual({ recorded: false, reason: "no-disclosure" });
    await admin((q) => q.query("delete from disclosures where scope = $1 and accession = $2", [s, A2]));

    // 判断在前、取数在后（取数之后又改过结论）：按没判断。
    await cred(s, "judge", A1, h, "2027-01-06T14:00:00Z");
    await cred(s, "extract", A1, h, "2027-01-06T14:10:00Z");
    expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });
    expect((await worker((q) => checkCompletion(q, s, [A1])))[0]).toMatchObject({ extract: "done", judge: "before-extract" });
    await cred(s, "judge", A1, h, "2027-01-06T14:20:00Z");
    expect(await covering(s, now)).toMatchObject({ allJudged: true });

    // 读回：每份每阶段一行，重写覆盖；与写入一致。
    expect(await worker((q) => readCompletions(q, s))).toEqual([
      { scope: s, stage: "extract", accession: A1, sourceHash: h, done: true, at: "2027-01-06T14:10:00.000Z", producedBy: "facts.extract", reason: null },
      { scope: s, stage: "judge", accession: A1, sourceHash: h, done: true, at: "2027-01-06T14:20:00.000Z", producedBy: "rules.decide", reason: null },
    ]);
    // 凭据行不算任务失败、不算漏跑：状态只有 ok、deferred，expected = false。
    await cred(s, "judge", A1, h, "2027-01-06T14:30:00Z", false);
    const jr = (await rows(s, "job_runs")).filter((r) => String(r.cycle_id).startsWith("completion:"));
    expect(jr.map((r) => [r.job, r.status, r.expected, r.reason]).sort()).toEqual([["completion:extract", "ok", false, null], ["completion:judge", "deferred", false, "retrying"]]);
    expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });

    // 输入核对：阶段与写入者对不上、哈希写法不对、未完成没写原因，都抛错。
    const base = { scope: s, stage: "extract" as const, accession: A1, sourceHash: h, done: true, at: new Date(now), producedBy: "facts.extract" };
    await expect(worker((q) => recordCompletion(q, { ...base, producedBy: "disclosures.scan" }))).rejects.toThrow("facts.extract");
    await expect(worker((q) => recordCompletion(q, { ...base, stage: "judge" }))).rejects.toThrow("rules.decide");
    await expect(worker((q) => recordCompletion(q, { ...base, sourceHash: "A".repeat(64) }))).rejects.toThrow("原文哈希");
    await expect(worker((q) => recordCompletion(q, { ...base, done: false }))).rejects.toThrow("原因");

    // 写入者不对（不经 recordCompletion 直接写的行）不算；e2e- 范围的场景预置（fixture）算。
    const t = "e2e-completion-writer";
    await admin(async (q) => {
      await q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:50:00Z', true, $2, true)", [t, A1]);
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'fixture', $2, '6-K', '2027-01-05T13:00:00Z', true, $3)", [t, A1, h]);
      const details = (stage: string) => JSON.stringify({ completion: 1, stage, accession: A1, sourceHash: h });
      await q.query("insert into job_runs (scope, produced_by, cycle_id, job, expected, status, details, finished_at) values ($1, 'console.web', $2, 'completion:extract', false, 'ok', $3::jsonb, '2027-01-06T14:00:00Z')", [t, `completion:${A1}`, details("extract")]);
      await q.query("insert into job_runs (scope, produced_by, cycle_id, job, expected, status, details, finished_at) values ($1, 'fixture', $2, 'completion:judge', false, 'ok', $3::jsonb, '2027-01-06T14:05:00Z')", [t, `completion:${A1}`, details("judge")]);
    });
    expect((await worker((q) => checkCompletion(q, t, [A1])))[0]).toMatchObject({ extract: "untrusted", judge: "done", ok: false });
    expect(await covering(t, now)).toEqual({ status: "unavailable", reason: "disclosure-not-extracted" });
    await admin((q) => q.query("update job_runs set produced_by = 'fixture' where scope = $1 and job = 'completion:extract'", [t]));
    expect(await covering(t, now)).toMatchObject({ allJudged: true });
    // details 与行的键对不上（编号写成别的）：哈希按没有算。
    await admin((q) => q.query("update job_runs set details = jsonb_set(details, '{accession}', '\"x\"') where scope = $1 and job = 'completion:judge'", [t]));
    expect((await worker((q) => checkCompletion(q, t, [A1])))[0]).toMatchObject({ judge: "stale-hash", ok: false });
  });

  it("trading-follow-chain 预置了事实、不跑 facts.extract：起点同时预置取数凭据，rules.decide 写判断凭据后买入那一步的 W-20 才可用", async () => {
    const s = "e2e-completion-follow-chain";
    const sc = loadScenario("trading-follow-chain");
    const values = { scope: s, clock: sc.clock, refs: {} };
    const seed = resolveValues({ disclosures: sc.seed.disclosures ?? [], job_runs: sc.seed.job_runs ?? [] }, values);
    await admin((q) => insertSeed(q, s, seed));
    const [d] = sc.seed.disclosures as { accession: string; source_hash: string }[];
    expect((await worker((q) => checkCompletion(q, s, [d!.accession])))[0]).toMatchObject({ extract: "done", judge: "missing" });
    const decide = sc.steps.find((x) => x.name === "decide")!;
    const buy = sc.steps.find((x) => x.name === "buy")!;
    const buyAt = new Date(String(resolveValues(buy.clock, values)));
    await admin((q) => q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'disclosures.scan', $2, true, $3, true)", [s, buyAt.toISOString(), d!.accession]));
    expect(await worker((q) => latestScanCovering(q, s, buyAt))).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });
    await cred(s, "judge", d!.accession, d!.source_hash, String(resolveValues(decide.clock, values)));
    expect(await worker((q) => latestScanCovering(q, s, buyAt))).toMatchObject({ allJudged: true, latestAccession: d!.accession });
  });

  it("没有披露行的回执（trading 占位场景）照旧可用；回执本身不合格时沿用 latestScan 的原因", async () => {
    const s = "e2e-completion-placeholder";
    await admin((q) => q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:50:00Z', true, $2, true)", [s, A1]));
    expect(await covering(s, "2027-01-06T15:00:00Z")).toMatchObject({ allJudged: true });
    expect(await worker((q) => allJudged(q, s, []))).toBe(true);
    expect(await covering("e2e-completion-none", "2027-01-06T15:00:00Z")).toEqual({ status: "unavailable", reason: "no-scan" });
  });
});
