import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdapters, type MockLog, type MockSpec } from "@/lib/adapters";
import { fixedClock } from "@/lib/adapters/clock";
import type { FilingRow } from "@/lib/adapters/edgar/parse";
import { readComplete } from "@/lib/contracts/disclosure";
import { latestScan } from "@/lib/contracts/scan-receipt";
import { applyVariant, deepMerge, loadScenario, mergeMocks, resolveValues } from "@/lib/debug/scenario";
import { insertSeed } from "@/lib/debug/seed";
import { loadRules } from "@/lib/policy/rules";
import { runCycle } from "@/lib/runner/run-cycle";
import { Deferred, type JobContext, type JsonValue } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { isDue as inboxDue, missedEventKey, missedMessages } from "./inbox";
import { jobs } from "./jobs";
import { isDue as scanDue, uniqueFilings } from "./scan";
import { filedAt, filingHash, sha256 } from "./shared";

// disclosures.scan、disclosures.inbox 在 PGlite 上照锁定验收的场景跑（e2e/fixtures/scenarios/disclosures-*.json），只用 Mock EDGAR 与收信。
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());

const A1 = "0001899123-27-000011";
const A2 = "0001899123-27-000012";
const EMPTY = sha256("");
type Row = Record<string, unknown>;
const rows = (scope: string, table: string) => db.as("test_migrator", async (q) => (await q.query<Row>(`select * from ${table} where scope = $1`, [scope])).rows);
const system = <T>(fn: Parameters<TestDb["as"]>[1]) => db.as("test_worker", fn, { viewer: "system" }) as Promise<T>;

type PlayOpts = { variant?: string; step?: string; attempt?: number; mocks?: (m: MockSpec) => MockSpec; log?: MockLog; clock?: string };

async function play(scope: string, name: string, opts: PlayOpts = {}) {
  const s = applyVariant(loadScenario(name), opts.variant);
  const values = { scope, clock: s.clock, refs: {} };
  const seeded = await db.as("test_migrator", async (q) => (await q.query("select 1 from system_state where scope = $1", [scope])).rows.length > 0);
  if (!seeded && s.seed) await db.as("test_migrator", (q) => insertSeed(q, scope, resolveValues(s.seed, values)));
  const base = resolveValues(s.mocks, values);
  const reports = [];
  for (const step of s.steps.filter((x) => !opts.step || x.name === opts.step)) {
    const clock = fixedClock(opts.clock ?? (step.clock ? resolveValues(step.clock, values) : s.clock));
    const merged = mergeMocks(base, resolveValues(step.mocks ?? {}, values)) as MockSpec;
    const ctx = {
      scope, cycleId: `${name}:${step.name}:${opts.attempt ?? 1}`, now: clock.now(), clock,
      adapters: createAdapters({ mocks: opts.mocks ? opts.mocks(merged) : merged, clock, env: { ADAPTER_MODE: "mock" }, log: opts.log }),
      rules: loadRules(),
      db: (fn: Parameters<TestDb["as"]>[1], o?: { readOnly?: boolean }) => db.as("test_worker", fn, { viewer: "system", ...o }),
      fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true,
      scenario: { name, step: step.name, data: deepMerge(s.data ?? {}, step.data ?? {}) as Record<string, JsonValue> },
    } as unknown as JobContext;
    reports.push(await runCycle({ ctx, only: step.jobs, jobs }));
  }
  return reports;
}
const statusOf = (reports: Awaited<ReturnType<typeof play>>, job: string) => reports.flatMap((r) => r.jobs).filter((j) => j.job === job).map((j) => j.status);
const latestReceipt = async (scope: string) => (await rows(scope, "scan_receipts")).sort((a, b) => Date.parse(String(a.scanned_at)) - Date.parse(String(b.scanned_at))).at(-1);

describe("排程与纯函数", () => {
  it("扫描：交易日 08:00、12:00、16:30、20:00，以及 09:30 到 15:30 每 15 分钟；周末不扫。收信：每天四个时刻", () => {
    expect(scanDue(new Date("2027-01-06T13:00:00Z"))).toBe(true); // 周三 08:00 美东
    expect(scanDue(new Date("2027-01-06T13:02:00Z"))).toBe(true); // 同一个 5 分钟轮次
    expect(scanDue(new Date("2027-01-06T13:05:00Z"))).toBe(false);
    expect(scanDue(new Date("2027-01-06T14:30:00Z"))).toBe(true); // 09:30
    expect(scanDue(new Date("2027-01-06T15:45:00Z"))).toBe(true); // 10:45
    expect(scanDue(new Date("2027-01-06T15:50:00Z"))).toBe(false);
    expect(scanDue(new Date("2027-01-06T20:30:00Z"))).toBe(true); // 15:30
    expect(scanDue(new Date("2027-01-06T21:30:00Z"))).toBe(true); // 16:30
    expect(scanDue(new Date("2027-01-07T01:00:00Z"))).toBe(true); // 20:00
    expect(scanDue(new Date("2027-01-09T13:00:00Z"))).toBe(false); // 周六
    expect(inboxDue(new Date("2027-01-09T13:00:00Z"))).toBe(true);
    expect(inboxDue(new Date("2027-01-09T14:30:00Z"))).toBe(false);
    expect(jobs.map((j) => j.name)).toEqual(["disclosures.scan", "disclosures.inbox"]);
  });

  it("清单按编号去重、新的在前；发布时间不带时区按美东；整份哈希与附件顺序无关", () => {
    const row = (accession: string, acceptance: string | null, filingDate = "2027-01-05"): FilingRow => ({ accession, form: "6-K", filingDate, acceptance, zone: acceptance?.endsWith("Z") ? "utc" : "unknown", primaryDocument: "a.htm", knownForm: true });
    const list = uniqueFilings([row(A1, "2027-01-04T21:05:00.000Z"), row(A2, "2027-01-05T21:05:00.000Z"), row(A1, "2027-01-04T21:05:00.000Z")]);
    expect(list.map((r) => r.accession)).toEqual([A2, A1]);
    expect(filedAt(row(A1, "2027-01-05T16:05:00"))).toBe("2027-01-05T21:05:00.000Z");
    expect(filedAt(row(A1, null, "2027-01-05"))).toBe("2027-01-05T05:00:00.000Z");
    expect(filingHash([{ name: "b", sha256: "1" }, { name: "a", sha256: "2" }])).toBe(filingHash([{ name: "a", sha256: "2" }, { name: "b", sha256: "1" }]));
  });

  it("漏读：退信不算；未满 24 小时不提醒；到达后 24 小时内有披露不提醒", () => {
    const now = new Date("2027-01-07T01:00:00Z");
    const m = (messageId: string, receivedAt: string, from = "ir@example.com") => ({ messageId, from, subject: "x", receivedAt });
    const msgs = [m("<a>", "2027-01-06T00:00:00Z"), m("<b>", "2027-01-06T02:00:00Z"), m("<c>", "2027-01-05T00:00:00Z"), m("<d>", "2027-01-05T00:00:00Z", "mailer-daemon@example.com")];
    const filed = [Date.parse("2027-01-05T10:00:00Z")];
    expect(missedMessages(msgs, filed, now).map((x) => x.messageId)).toEqual(["<a>"]);
    expect(missedEventKey("<ir-0001@example.com>")).toMatch(/^disclosures\.missed:[0-9a-f]{32}$/);
  });
});

describe("disclosures.scan", () => {
  it("dedupe：同一份出现两次只记一条，正文和附件都保存，有原文哈希；读全的经 W-06 交给取数", async () => {
    const s = "e2e-disc-new";
    expect(statusOf(await play(s, "disclosures-new"), "disclosures.scan")).toEqual(["ok"]);
    await play(s, "disclosures-new", { attempt: 2 });
    const filings = (await rows(s, "disclosures")).filter((d) => d.accession === A1);
    expect(filings).toHaveLength(1);
    expect(filings[0]).toMatchObject({ complete: true, form: "6-K", produced_by: "disclosures.scan", unknown_form: false });
    expect(String(filings[0]?.source_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(filings[0]?.source_hash).not.toBe(EMPTY);
    const docs = (await rows(s, "disclosure_documents")).filter((d) => d.accession === A1);
    expect(docs.map((d) => d.name).sort()).toEqual(["ex99-1.htm", "synthetic6k.htm"]);
    for (const d of docs) {
      expect(d).toMatchObject({ complete: true, produced_by: "disclosures.scan" });
      expect(d.sha256).toBe(sha256(String(d.body)));
      expect(String(d.body).length).toBeGreaterThan(0);
    }
    const ready = await system<Awaited<ReturnType<typeof readComplete>>>((q) => readComplete(q, s));
    expect(ready.map((d) => d.accession)).toEqual([A1]);
    // 第一次读全的那一轮没"都已判断"；之后没有新东西的那一轮才是。
    const receipts = (await rows(s, "scan_receipts")).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    expect(receipts.map((r) => [r.complete, r.all_judged])).toEqual([[true, false], [true, true]]);
  });

  it("unread-pause：清单连续读不到，第 3 个交易日停买并通知一次", async () => {
    const s = "e2e-disc-unreadable";
    for (const step of ["day-1", "day-2"]) expect(statusOf(await play(s, "disclosures-unreadable", { step }), "disclosures.scan")).toEqual(["failed"]);
    expect((await rows(s, "system_state"))[0]).toMatchObject({ pause_level: "none" });
    await play(s, "disclosures-unreadable", { step: "day-3" });
    await play(s, "disclosures-unreadable", { step: "day-3-again" });
    expect((await rows(s, "system_state"))[0]).toMatchObject({ pause_level: "buy" });
    expect((await rows(s, "state_events")).filter((e) => e.to_value === "buy" && e.produced_by === "disclosures.scan")).toHaveLength(1);
    const notes = (await rows(s, "notifications")).filter((n) => n.template === "data-unavailable");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ produced_by: "disclosures.scan", level: "immediate", event_key: "disclosures.pause:2027-01-05" });
    expect(await rows(s, "disclosures")).toEqual([]);
  });

  it("resume：中断后重跑补齐漏掉的，不重复；读全的附件不再请求", async () => {
    const s = "e2e-disc-resume";
    expect(statusOf(await play(s, "disclosures-resume", { step: "interrupted" }), "disclosures.scan")).toEqual(["failed"]);
    expect((await rows(s, "disclosures")).find((d) => d.accession === A2)?.complete).toBe(false);
    expect((await latestReceipt(s))?.unread_accessions).toEqual([A2]);
    const log: MockLog = { requests: [], codex: [], mail: [] };
    await play(s, "disclosures-resume", { step: "rerun", log });
    expect(log.requests.map((r) => r.key)).toEqual(["GET /submissions", `GET /index.json:${A2}`, `GET /document/${A2}/ex99-1.htm`]);
    const filings = await rows(s, "disclosures");
    expect(filings.map((d) => d.accession).sort()).toEqual([A1, A2]);
    expect(filings.every((d) => d.complete === true && d.produced_by === "disclosures.scan")).toBe(true);
    const docs = await rows(s, "disclosure_documents");
    expect(docs).toHaveLength(4);
    expect(docs.every((d) => d.complete === true && d.produced_by === "disclosures.scan")).toBe(true);
    expect(await latestReceipt(s)).toMatchObject({ complete: true, all_judged: false });
  });

  it("scan-receipt：写下扫描时间、是否完整、最新披露编号；有一份没读全就记不完整", async () => {
    const s = "e2e-disc-prebuy";
    await play(s, "disclosures-pre-buy-scan");
    const [receipt] = await rows(s, "scan_receipts");
    expect(receipt).toMatchObject({ complete: true, latest_accession: A2, produced_by: "disclosures.scan" });
    expect(new Date(String(receipt?.scanned_at)).toISOString()).toBe("2027-01-06T14:30:00.000Z");
    // 第一次读全的那一轮还没判断，W-20 不放行；10 分钟后再扫一轮、没有新披露，回执"都已判断"，W-20 读得到。
    expect(await system((q) => latestScan(q, s, new Date("2027-01-06T14:40:00Z")))).toMatchObject({ status: "unavailable", reason: "scan-not-judged" });
    await play(s, "disclosures-pre-buy-scan", { attempt: 2, clock: "2027-01-06T14:40:00Z" });
    const ok = await system<Awaited<ReturnType<typeof latestScan>>>((q) => latestScan(q, s, new Date("2027-01-06T14:45:00Z")));
    expect(ok).toMatchObject({ complete: true, latestAccession: A2 });

    const p = "e2e-disc-prebuy-partial";
    await play(p, "disclosures-pre-buy-scan", { variant: "unreadable-exhibit" });
    expect((await rows(p, "scan_receipts"))[0]).toMatchObject({ complete: false, produced_by: "disclosures.scan", unread_accessions: [A2] });
    expect((await rows(p, "disclosures")).find((d) => d.accession === A2)).toMatchObject({ complete: false });
    expect((await rows(p, "disclosure_documents")).find((d) => d.accession === A2 && d.name === "ex99-1.pdf")).toMatchObject({ complete: false, body: null });
    const no = await system<Awaited<ReturnType<typeof latestScan>>>((q) => latestScan(q, p, new Date("2027-01-06T14:40:00Z")));
    expect(no).toMatchObject({ status: "unavailable" });
  });

  it("blocked-page：返回网页而不是文件，算读取失败，不解析、不存正文", async () => {
    const s = "e2e-disc-blocked";
    expect(statusOf(await play(s, "disclosures-blocked"), "disclosures.scan")).toEqual(["failed"]);
    expect((await rows(s, "disclosures")).find((d) => d.accession === A1)).toMatchObject({ complete: false, produced_by: "disclosures.scan", source_hash: null });
    const primary = (await rows(s, "disclosure_documents")).find((d) => d.name === "synthetic6k.htm");
    expect(primary).toMatchObject({ complete: false, body: null, sha256: null });
    expect(await system((q) => readComplete(q, s))).toEqual([]);
    expect(await rows(s, "facts")).toEqual([]);
  });

  it("incomplete：附件缺失标没读全，下一轮重试；读全之前不交给取数", async () => {
    const s = "e2e-disc-missing";
    const first = await play(s, "disclosures-attachment-missing", { step: "first" });
    expect(statusOf(first, "disclosures.scan")).toEqual(["failed"]);
    expect((await rows(s, "disclosures")).find((d) => d.accession === A1)).toMatchObject({ complete: false });
    expect(await system((q) => readComplete(q, s))).toEqual([]);
    expect(await latestReceipt(s)).toMatchObject({ complete: false });
    await play(s, "disclosures-attachment-missing", { step: "retry" });
    expect((await rows(s, "disclosures")).find((d) => d.accession === A1)).toMatchObject({ complete: true, produced_by: "disclosures.scan" });
    expect((await rows(s, "disclosure_documents")).filter((d) => d.accession === A1 && d.complete === true)).toHaveLength(2);
    expect(await latestReceipt(s)).toMatchObject({ complete: true });
    expect((await system<Awaited<ReturnType<typeof readComplete>>>((q) => readComplete(q, s))).map((d) => d.accession)).toEqual([A1]);
  });

  it("没见过的类型记下来并提醒一次；限频推迟记 deferred、回执不完整", async () => {
    const s = "e2e-disc-unknown";
    await play(s, "disclosures-new", {
      mocks: (m) => {
        const edgar = structuredClone(m.edgar ?? {}) as Record<string, { body?: { filings?: { recent?: { form?: string[] } } } }>;
        const recent = edgar["GET /submissions"]?.body?.filings?.recent;
        if (recent) recent.form = ["SC 13G", "SC 13G"];
        return { ...m, edgar } as MockSpec;
      },
    });
    expect((await rows(s, "disclosures"))[0]).toMatchObject({ unknown_form: true, form: "SC 13G", complete: true });
    expect((await rows(s, "notifications")).filter((n) => n.template === "generic" && n.produced_by === "disclosures.scan")).toHaveLength(1);

    // 限频：适配器抛 Deferred。直接换掉 EDGAR 适配器的清单请求。
    const s2 = "e2e-disc-deferred-2";
    const sc = loadScenario("disclosures-new");
    const clock = fixedClock(sc.clock);
    const adapters = createAdapters({ mocks: sc.mocks as MockSpec, clock, env: { ADAPTER_MODE: "mock" } });
    adapters.edgar.submissions = async () => {
      throw new Deferred("edgar rate-limited");
    };
    const ctx = {
      scope: s2, cycleId: "deferred", now: clock.now(), clock, adapters, rules: loadRules(),
      db: (fn: Parameters<TestDb["as"]>[1], o?: { readOnly?: boolean }) => db.as("test_worker", fn, { viewer: "system", ...o }),
      fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true, scenario: null,
    } as unknown as JobContext;
    const report = await runCycle({ ctx, only: ["disclosures.scan"], jobs });
    expect(report.jobs[0]).toMatchObject({ status: "deferred", reason: "rate-limited" });
    expect(await latestReceipt(s2)).toMatchObject({ complete: false });
  });
});

describe("disclosures.inbox", () => {
  it("ir-missing：满 24 小时 EDGAR 仍没有才提醒，只提醒那一封、只一次；不影响买卖判断", async () => {
    const s = "e2e-disc-ir";
    const missed = async () => (await rows(s, "notifications")).filter((n) => n.template === "disclosure-missed");
    const early = await play(s, "disclosures-ir-first", { step: "early" });
    expect(statusOf(early, "disclosures.inbox")).toEqual(["ok"]);
    expect(await missed()).toHaveLength(0);
    await play(s, "disclosures-ir-first", { step: "main" });
    const notes = await missed();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ produced_by: "disclosures.inbox", recipient: "owner" });
    expect((notes[0]?.params as Row).messageId).toBe("<ir-0001@example.com>");
    expect(JSON.stringify(notes[0]?.params)).not.toContain("Synthetic Corp");
    await play(s, "disclosures-ir-first", { step: "main", attempt: 2 });
    expect(await missed()).toHaveLength(1);
    expect((await rows(s, "system_state"))[0]).toMatchObject({ pause_level: "none" });
    expect(await rows(s, "state_events")).toEqual([]);
  });

  it("收信本轮排在扫描前面也不误报：EDGAR 清单里已有的披露算数", async () => {
    const s = "e2e-disc-ir-order";
    await play(s, "disclosures-ir-first", { step: "early" });
    // main 一步只跑收信（扫描还没把 27-000005 写进库）：清单里有它，<ir-0002> 不提醒。
    const sc = loadScenario("disclosures-ir-first");
    const values = { scope: s, clock: sc.clock, refs: {} };
    const clock = fixedClock(sc.clock);
    const ctx = {
      scope: s, cycleId: "inbox-only", now: clock.now(), clock,
      adapters: createAdapters({ mocks: resolveValues(sc.mocks, values) as MockSpec, clock, env: { ADAPTER_MODE: "mock" } }),
      rules: loadRules(),
      db: (fn: Parameters<TestDb["as"]>[1], o?: { readOnly?: boolean }) => db.as("test_worker", fn, { viewer: "system", ...o }),
      fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true, scenario: null,
    } as unknown as JobContext;
    await runCycle({ ctx, only: ["disclosures.inbox"], jobs });
    const ids = (await rows(s, "notifications")).filter((n) => n.template === "disclosure-missed").map((n) => (n.params as Row).messageId);
    expect(ids).toEqual(["<ir-0001@example.com>"]);
  });
});
