import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdapters, type MockSpec } from "@/lib/adapters";
import { fixedClock } from "@/lib/adapters/clock";
import type { Queryable } from "@/lib/db/types";
import { applyVariant, deepMerge, loadScenario, mergeMocks, resolveValues, SCENARIO_DIR } from "@/lib/debug/scenario";
import { insertSeed } from "@/lib/debug/seed";
import { loadRules } from "@/lib/policy/rules";
import { allJobs } from "@/lib/runner/registry";
import { runCycle } from "@/lib/runner/run-cycle";
import type { JobContext, JsonValue } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { allJudged, checkCompletion, factsVersion, readCompletions, recordCompletion } from "./completion";
import { latestScan, latestScanCovering } from "./scan-receipt";

// 地基修订（F1 首批卡点，disclosures 审查 F1）：取数与红线判断的完成凭据。W-20 下单前（latestScanCovering）不再只信回执的
// all_judged，回执覆盖的每一份披露都要有按范围、编号、原文哈希匹配的取数凭据（facts.extract）和判断凭据（rules.decide）。
// 回归照审查要求：只扫两轮仍被拒；凭据只覆盖部分披露仍被拒；哈希不符仍被拒；凭据齐了才可用。
// 返修第 1 轮：回执点名的披露不在表里仍被拒（F1）；凭据晚于下单检查时点仍被拒（F2）；不固定 disclosures 自己写的 all_judged（F3）。
// 返修第 2 轮 F1：判断凭据绑定所依据的事实版本；同一原文、同一时刻重取并改了事实后，旧判断不算。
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

// 判断凭据默认带上这份披露现在的事实版本（rules.decide 读事实时取的那一版）；factsHash 传了就用传入的。
const cred = (scope: string, stage: "extract" | "judge", accession: string, sourceHash: string, at: string, done = true, factsHash?: string) =>
  worker(async (q) => recordCompletion(q, {
    scope, stage, accession, sourceHash, done, at: new Date(at), producedBy: stage === "extract" ? "facts.extract" : "rules.decide",
    ...(done ? {} : { reason: "retrying" }),
    ...(stage === "judge" && done ? { factsHash: factsHash ?? (await factsVersion(q, scope, accession)) } : {}),
  }));
const covering = (scope: string, at = "2027-01-06T14:45:00Z") => worker((q) => latestScanCovering(q, scope, new Date(at)));

describe("取数与红线判断的完成凭据（W-07、W-08、W-20）", () => {
  it("只扫两轮：回执自称 all_judged，W-20 仍按没取数拒绝；凭据只覆盖部分披露仍拒；哈希不符仍拒；全部齐了才可用", async () => {
    const s = "e2e-completion-two-scans";
    await scan(s, 1, "2027-01-06T14:30:00Z");
    await scan(s, 2, "2027-01-06T14:40:00Z");
    // 返修第 1 轮 F3：第二条回执的 all_judged 写什么是 disclosures 的事，这里不固定——它按本契约改用 allJudged 写回执后，
    // 两轮之间没有取数、判断，第二条就是 false。这里只核对两轮都扫全、按本契约算出的 allJudged 为 false，
    // 再把最新一条回执改成自称 all_judged = true（复现审查 F1："回执自称判断过"），看 W-20 是否仍拒绝。
    const receipts = (await rows(s, "scan_receipts")).sort((a, b) => Date.parse(String(a.scanned_at)) - Date.parse(String(b.scanned_at)));
    expect(receipts.map((r) => r.complete)).toEqual([true, true]);
    expect(await worker((q) => allJudged(q, s, [A1, A2], new Date("2027-01-06T14:40:00Z")))).toBe(false);
    await admin((q) => q.query("update scan_receipts set all_judged = true where scope = $1 and scanned_at = '2027-01-06T14:40:00Z'", [s]));
    expect(await worker((q) => latestScan(q, s, new Date("2027-01-06T14:45:00Z")))).toMatchObject({ allJudged: true });
    // W-20 下单前：没有任何凭据，拒绝。
    expect(await covering(s)).toEqual({ status: "unavailable", reason: "disclosure-not-extracted" });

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
    expect(await worker((q) => allJudged(q, s, [A1, A2], new Date("2027-01-06T14:45:00Z")))).toBe(true);

    // 哈希不符：原文换过（重新读到另一版），旧凭据不算数。
    await admin((q) => q.query("update disclosures set source_hash = $3 where scope = $1 and accession = $2", [s, A1, OTHER_HASH]));
    expect(await covering(s)).toEqual({ status: "unavailable", reason: "disclosure-not-extracted" });
    expect((await worker((q) => checkCompletion(q, s, [A1], new Date("2027-01-06T14:45:00Z"))))[0]).toMatchObject({ extract: "stale-hash", judge: "stale-hash", ok: false });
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
    expect((await worker((q) => checkCompletion(q, s, [A1], new Date(now))))[0]).toMatchObject({ extract: "done", judge: "before-extract" });
    await cred(s, "judge", A1, h, "2027-01-06T14:20:00Z");
    expect(await covering(s, now)).toMatchObject({ allJudged: true });

    // 读回：每份每阶段一行，重写覆盖；与写入一致。
    expect(await worker((q) => readCompletions(q, s))).toEqual([
      { scope: s, stage: "extract", accession: A1, sourceHash: h, done: true, at: "2027-01-06T14:10:00.000Z", producedBy: "facts.extract", reason: null, factsHash: null },
      { scope: s, stage: "judge", accession: A1, sourceHash: h, done: true, at: "2027-01-06T14:20:00.000Z", producedBy: "rules.decide", reason: null, factsHash: await worker((q) => factsVersion(q, s, A1)) },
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
    await expect(worker((q) => recordCompletion(q, { ...base, stage: "judge", producedBy: "rules.decide" }))).rejects.toThrow("factsHash");
    await expect(worker((q) => recordCompletion(q, { ...base, factsHash: "e".repeat(64) }))).rejects.toThrow("factsHash");

    // 写入者不对（不经 recordCompletion 直接写的行）不算；e2e- 范围的场景预置（fixture）算。
    const t = "e2e-completion-writer";
    await admin(async (q) => {
      await q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:50:00Z', true, $2, true)", [t, A1]);
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'fixture', $2, '6-K', '2027-01-05T13:00:00Z', true, $3)", [t, A1, h]);
      const fv = await factsVersion(q, t, A1);
      const details = (stage: string) => JSON.stringify({ completion: 1, stage, accession: A1, sourceHash: h, ...(stage === "judge" ? { factsHash: fv } : {}) });
      await q.query("insert into job_runs (scope, produced_by, cycle_id, job, expected, status, details, finished_at) values ($1, 'console.web', $2, 'completion:extract', false, 'ok', $3::jsonb, '2027-01-06T14:00:00Z')", [t, `completion:${A1}`, details("extract")]);
      await q.query("insert into job_runs (scope, produced_by, cycle_id, job, expected, status, details, finished_at) values ($1, 'fixture', $2, 'completion:judge', false, 'ok', $3::jsonb, '2027-01-06T14:05:00Z')", [t, `completion:${A1}`, details("judge")]);
    });
    expect((await worker((q) => checkCompletion(q, t, [A1], new Date(now))))[0]).toMatchObject({ extract: "untrusted", judge: "done", ok: false });
    expect(await covering(t, now)).toEqual({ status: "unavailable", reason: "disclosure-not-extracted" });
    await admin((q) => q.query("update job_runs set produced_by = 'fixture' where scope = $1 and job = 'completion:extract'", [t]));
    expect(await covering(t, now)).toMatchObject({ allJudged: true });
    // details 与行的键对不上（编号写成别的）：哈希按没有算。
    await admin((q) => q.query("update job_runs set details = jsonb_set(details, '{accession}', '\"x\"') where scope = $1 and job = 'completion:judge'", [t]));
    expect((await worker((q) => checkCompletion(q, t, [A1], new Date(now))))[0]).toMatchObject({ judge: "stale-hash", ok: false });
    await expect(worker((q) => checkCompletion(q, t, [A1], new Date("not a time")))).rejects.toThrow("asOf");
  });

  it("trading-follow-chain 预置了事实、不跑 facts.extract：起点同时预置取数凭据，rules.decide 写判断凭据后买入那一步的 W-20 才可用", async () => {
    const s = "e2e-completion-follow-chain";
    const sc = loadScenario("trading-follow-chain");
    const values = { scope: s, clock: sc.clock, refs: {} };
    const seed = resolveValues({ disclosures: sc.seed.disclosures ?? [], job_runs: sc.seed.job_runs ?? [] }, values);
    await admin((q) => insertSeed(q, s, seed));
    const [d] = sc.seed.disclosures as { accession: string; source_hash: string }[];
    const decide = sc.steps.find((x) => x.name === "decide")!;
    const buy = sc.steps.find((x) => x.name === "buy")!;
    const buyAt = new Date(String(resolveValues(buy.clock, values)));
    expect((await worker((q) => checkCompletion(q, s, [d!.accession], buyAt)))[0]).toMatchObject({ extract: "done", judge: "missing" });
    await admin((q) => q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'disclosures.scan', $2, true, $3, true)", [s, buyAt.toISOString(), d!.accession]));
    expect(await worker((q) => latestScanCovering(q, s, buyAt))).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });
    await cred(s, "judge", d!.accession, d!.source_hash, String(resolveValues(decide.clock, values)));
    expect(await worker((q) => latestScanCovering(q, s, buyAt))).toMatchObject({ allJudged: true, latestAccession: d!.accession });
  });

  // 返修第 1 轮 F1：回执点名的最新一份在本范围的 disclosures 里找不到，就核对不了它的原文、取数和判断，不可用（live 与 e2e- 一样）。
  it("回执点名的披露不在表里：live 与 e2e- 范围都不可用；补上披露行和两张凭据后才可用", async () => {
    for (const s of ["live", "e2e-completion-missing"]) {
      const now = "2027-01-06T15:00:00Z";
      await admin((q) => q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'disclosures.scan', '2027-01-06T14:50:00Z', true, $2, true)", [s, A1]));
      expect(await worker((q) => latestScan(q, s, new Date(now)))).toMatchObject({ allJudged: true, latestAccession: A1 });
      expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-missing" });
      // 表里另有一份齐全的旧披露也不行：点名的那一份仍然不在。
      const h2 = "b".repeat(64);
      await admin((q) => q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'disclosures.scan', $2, '6-K', '2027-01-04T13:00:00Z', true, $3)", [s, A2, h2]));
      await cred(s, "extract", A2, h2, "2027-01-05T01:00:00Z");
      await cred(s, "judge", A2, h2, "2027-01-05T01:30:00Z");
      expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-missing" });
      // 补上点名的那一份：先按没取数拒绝，凭据齐了才可用。
      const h1 = "c".repeat(64);
      await admin((q) => q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'disclosures.scan', $2, '6-K', '2027-01-05T13:00:00Z', true, $3)", [s, A1, h1]));
      expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-not-extracted" });
      await cred(s, "extract", A1, h1, "2027-01-06T01:00:00Z");
      await cred(s, "judge", A1, h1, "2027-01-06T01:30:00Z");
      expect(await covering(s, now)).toMatchObject({ allJudged: true, latestAccession: A1 });
    }
  });

  // 返修第 1 轮 F2：凭据的时刻晚于下单检查时点（now），证明不了"下单之前已经取数、判断过"，按没有算。
  it("取数或判断凭据晚于检查时点：不可用；时点到了、或凭据改写成检查之前的才可用", async () => {
    const s = "e2e-completion-future";
    const h = "d".repeat(64);
    await admin(async (q) => {
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'fixture', $2, '6-K', '2027-01-05T13:00:00Z', true, $3)", [s, A1, h]);
      await q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:55:00Z', true, $2, true)", [s, A1]);
    });
    const now = "2027-01-06T15:00:00Z";
    // 审查复现：14:30 取数、15:01 判断，15:00 检查。
    await cred(s, "extract", A1, h, "2027-01-06T14:30:00Z");
    await cred(s, "judge", A1, h, "2027-01-06T15:01:00Z");
    expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });
    expect((await worker((q) => checkCompletion(q, s, [A1], new Date(now))))[0]).toMatchObject({ extract: "done", judge: "after-check", ok: false });
    expect(await worker((q) => allJudged(q, s, [A1], new Date(now)))).toBe(false);
    // 取数也在检查之后：报没取数。
    await cred(s, "extract", A1, h, "2027-01-06T15:00:30Z");
    expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-not-extracted" });
    // 到了 15:02（回执仍在 30 分钟内），两张凭据都在检查之前：可用。
    expect(await covering(s, "2027-01-06T15:02:00Z")).toMatchObject({ allJudged: true });
    // 凭据恰好等于检查时点算在之前；改写成检查之前的，15:00 也可用。
    await cred(s, "extract", A1, h, "2027-01-06T14:30:00Z");
    await cred(s, "judge", A1, h, now);
    expect(await covering(s, now)).toMatchObject({ allJudged: true });
  });

  // 返修第 2 轮 F1：判断凭据只比原文哈希和时刻时，同一时刻重取并改了事实，旧判断仍被接受。现在判断凭据记下所依据的事实版本，
  // 和这份披露现在的事实版本（factsVersion）不同就按没判断。
  it("同一披露同一时刻重取并改变事实：旧判断不再被 W-20 接受；按旧版本补写判断被拒；按新事实重新判断后才可用", async () => {
    const s = "e2e-completion-facts";
    const h = "9".repeat(64);
    const T = "2027-01-06T14:30:00Z";
    const now = "2027-01-06T15:00:00Z";
    const setFact = (value: string, key = "btc_holdings", status = "confirmed") => admin((q) => q.query(
      `insert into facts (scope, produced_by, fact_key, value, unit, period, as_of, accession, quote, method, status)
       values ($1, 'facts.extract', $2, $3, 'BTC', '2026-12', '2026-12-31', $4, 'synthetic quote', 'model', $5)
       on conflict (scope, fact_key, period, accession) do update set value = excluded.value, status = excluded.status`,
      [s, key, value, A1, status],
    ));
    const version = () => worker((q) => factsVersion(q, s, A1));
    const state = async () => (await worker((q) => checkCompletion(q, s, [A1], new Date(now))))[0];
    await admin(async (q) => {
      await q.query("insert into disclosures (scope, produced_by, accession, form, filed_at, complete, source_hash) values ($1, 'fixture', $2, '6-K', '2027-01-05T13:00:00Z', true, $3)", [s, A1, h]);
      await q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:55:00Z', true, $2, true)", [s, A1]);
    });
    // 时刻 T：取数（事实 v1）、判断（依据 v1），可用。
    await setFact("100");
    const v1 = await version();
    expect(v1).toMatch(/^[0-9a-f]{64}$/);
    await cred(s, "extract", A1, h, T);
    expect(await cred(s, "judge", A1, h, T, true, v1)).toEqual({ recorded: true });
    expect(await covering(s, now)).toMatchObject({ allJudged: true });

    // 审查复现：同一原文哈希、同一时刻 T 重取，事实改了（v2），取数凭据照写；旧判断凭据还在。
    await setFact("50");
    const v2 = await version();
    expect(v2).not.toBe(v1);
    expect(await cred(s, "extract", A1, h, T)).toEqual({ recorded: true });
    expect(await state()).toMatchObject({ extract: "done", judge: "stale-facts", ok: false });
    expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });
    expect(await worker((q) => allJudged(q, s, [A1], new Date(now)))).toBe(false);
    // 照旧事实版本补写判断：被拒、不落库，旧判断仍不算。
    expect(await cred(s, "judge", A1, h, T, true, v1)).toEqual({ recorded: false, reason: "facts-mismatch" });
    expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });
    // 按新事实重新判断（同一时刻 T）：可用。
    expect(await cred(s, "judge", A1, h, T, true, v2)).toEqual({ recorded: true });
    expect(await covering(s, now)).toMatchObject({ allJudged: true });

    // 同样的事实原样重写一遍：版本不变，判断照样算（不多拒）。
    await setFact("50");
    expect(await version()).toBe(v2);
    expect(await covering(s, now)).toMatchObject({ allJudged: true });
    // 事实改了但没重写取数凭据（例如多了一个待核实的键）：判断也不算。
    await setFact("", "btc_mined", "pending");
    expect(await state()).toMatchObject({ extract: "done", judge: "stale-facts", ok: false });
    expect(await covering(s, now)).toEqual({ status: "unavailable", reason: "disclosure-not-judged" });
    // 没写事实版本的判断行（不经 recordCompletion 写的）也按没判断。
    await cred(s, "judge", A1, h, T);
    expect(await covering(s, now)).toMatchObject({ allJudged: true });
    await admin((q) => q.query("update job_runs set details = details - 'factsHash' where scope = $1 and job = 'completion:judge'", [s]));
    expect(await state()).toMatchObject({ judge: "stale-facts", ok: false });
  });

  // 返修第 1 轮 F1 的连带：只放回执的场景（scan-fresh、trading-*）起点已补上回执点名的那一份披露和两张凭据（都早于最早的决策日）。
  // 逐个场景、逐个变体，在回执所在的时点（场景时钟；分步预置的回执用那一步的时钟）核对 W-20：都可用，
  // 只有 trading-stale-evidence 的三个变体报它们本来要演示的原因（不是缺披露、缺凭据）。
  it("只放回执的场景补齐披露行与凭据后：每个场景、变体、分步回执在自己的时点 W-20 都可用；stale-evidence 只报本来的原因", async () => {
    const intended: Record<string, string> = { "trading-stale-evidence@new-disclosure": "new-disclosure", "trading-stale-evidence@scan-old": "scan-stale", "trading-stale-evidence@not-read": "scan-incomplete" };
    const names = readdirSync(SCENARIO_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).filter((n) => n !== "tables-roundtrip");
    const results: Record<string, string> = {};
    let n = 0;
    for (const name of names) {
      const base = loadScenario(name);
      for (const variant of [undefined, ...Object.keys(base.variants)]) {
        const sc = applyVariant(base, variant);
        const label = variant ? `${name}@${variant}` : name;
        const hasReceipt = (seed?: Record<string, unknown[]>) => (seed?.scan_receipts ?? []).some((r) => typeof (r as Row).latest_accession === "string");
        if (!hasReceipt(sc.seed) && !sc.steps.some((st) => hasReceipt(st.seed))) continue;
        const scope = `e2e-cov-${++n}`;
        const values = { scope, clock: sc.clock, refs: {} };
        const pick = (seed?: Record<string, unknown[]>) => Object.fromEntries(["disclosures", "job_runs", "scan_receipts"].filter((t) => seed?.[t]).map((t) => [t, seed![t]!]));
        await admin((q) => insertSeed(q, scope, resolveValues(pick(sc.seed), values) as Parameters<typeof insertSeed>[2]));
        const check = async (at: string, key: string) => {
          const r = await worker((q) => latestScanCovering(q, scope, new Date(at)));
          results[key] = "status" in r ? r.reason : "ok";
        };
        if (hasReceipt(sc.seed)) await check(sc.clock, label);
        for (const st of sc.steps) {
          if (!hasReceipt(st.seed)) continue;
          await admin((q) => insertSeed(q, scope, resolveValues(pick(st.seed), values) as Parameters<typeof insertSeed>[2]));
          await check(String(resolveValues(st.clock ?? sc.clock, values)), `${label}#${st.name}`);
        }
      }
    }
    expect(Object.keys(results).length).toBeGreaterThanOrEqual(30);
    expect(Object.fromEntries(Object.entries(results).filter(([, v]) => v !== "ok"))).toEqual(intended);
  });

  it("回执没有点名任何披露、表里也没有披露：可用（没有要核对的）；回执本身不合格时沿用 latestScan 的原因", async () => {
    const s = "e2e-completion-placeholder";
    await admin((q) => q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, latest_accession, all_judged) values ($1, 'fixture', '2027-01-06T14:50:00Z', true, null, true)", [s]));
    expect(await covering(s, "2027-01-06T15:00:00Z")).toMatchObject({ allJudged: true, latestAccession: null });
    expect(await worker((q) => allJudged(q, s, [], new Date("2027-01-06T14:50:00Z")))).toBe(true);
    expect(await covering("e2e-completion-none", "2027-01-06T15:00:00Z")).toEqual({ status: "unavailable", reason: "no-scan" });
  });
});
