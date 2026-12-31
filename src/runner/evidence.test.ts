import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { AUTH_MARKER, cleanShadowDays, heartbeatSince, parseAdminInput, readDelivered, SCAN_JOB, SCAN_SLOTS, scanSlot, SHADOW_DAY_JOBS, trialEvidence } from "./evidence";

describe("交付开关（审查返修 R1-F10/R2-F2）", () => {
  it("仓库里的开关是 {\"delivered\": …} 对象：foundation 判为已交付，其余按各自文件读", () => {
    const dir = join(process.cwd(), "e2e/acceptance/delivered");
    const d = readDelivered(dir);
    expect(d.foundation).toBe(true);
    // E1b 第二轮收尾：原来写死 prices 为 false，prices 一交付（把自己的开关改成 true）这条就变红。
    // 改成逐个与文件内容对照：只认 delivered 正好为 true，与哪个板块交付没有无关。
    for (const [m, v] of Object.entries(d)) {
      const raw = JSON.parse(readFileSync(join(dir, `${m}.json`), "utf8")) as { delivered?: unknown };
      expect(v, m).toBe(raw.delivered === true);
    }
    expect(Object.keys(d).sort()).toHaveLength(9);
  });
  it("只认 delivered 正好为 true；裸 true、字符串、坏 JSON、未登记的板块名都不算", () => {
    const dir = mkdtempSync(join(tmpdir(), "delivered-"));
    try {
      writeFileSync(join(dir, "prices.json"), "true");
      writeFileSync(join(dir, "facts.json"), '{"delivered": "true"}');
      writeFileSync(join(dir, "rules.json"), "{bad");
      writeFileSync(join(dir, "trading.json"), '{"delivered": true}');
      writeFileSync(join(dir, "other.json"), '{"delivered": true}');
      expect(readDelivered(dir)).toEqual({ prices: false, facts: false, rules: false, trading: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("连续正常的 shadow 交易日（审查返修 R1-F11/R2-F3）", () => {
  let db: TestDb;
  // 2027-01-04（周一）切到 shadow；"现在"是 2027-01-08（周五），可算的是 01-05、01-06、01-07 三个交易日。
  const SHADOW_AT = "2027-01-04T15:00:00Z";
  const NOW = new Date("2027-01-08T15:00:00Z");
  const DAYS = ["2027-01-05", "2027-01-06", "2027-01-07"];
  let n = 0;
  const scope = () => `e2e-shadow-${++n}`;
  const owner = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_migrator", fn);
  const shadowSince = (s: string) =>
    owner((q) => q.query("insert into state_events (scope, produced_by, kind, from_value, to_value, reason, actor, at) values ($1, 'fixture', 'mode', 'watch', 'shadow', 'x', 'operator', $2)", [s, SHADOW_AT]));
  const run = (s: string, day: string, job: string, status = "ok", expected = true) =>
    owner((q) =>
      q.query(
        "insert into job_runs (scope, produced_by, created_at, cycle_id, job, expected, status, finished_at) values ($1, 'fixture', $2, $3, $4, $5, $6, $7)",
        [s, `${day}T23:00:00Z`, `c-${day}-${job}`, job, expected, status, status === "pending" ? null : `${day}T23:05:00Z`],
      ),
    );
  // 美东时刻（一月是 UTC-5）开始、5 分钟后结束的一次成功扫描。
  const scan = (s: string, day: string, hhmm: string) => {
    const start = new Date(`${day}T${hhmm}:00-05:00`);
    return owner((q) =>
      q.query(
        "insert into job_runs (scope, produced_by, created_at, cycle_id, job, expected, status, started_at, finished_at) values ($1, 'fixture', $2, $3, $4, true, 'ok', $2, $5)",
        [s, start.toISOString(), `c-${day}-${hhmm}-scan`, SCAN_JOB, new Date(start.getTime() + 5 * 60_000).toISOString()],
      ),
    );
  };
  const scansAt = ["08:05", "12:05", "16:35", "20:05"];
  // 一个正常的 shadow 交易日：三个日常任务各成功一次，四个扫描时段各扫过一次（第四次审查 F4 起扫描也是必要证据）。
  const fullDay = async (s: string, day: string, skipScan?: string) => {
    for (const job of SHADOW_DAY_JOBS) await run(s, day, job);
    for (const t of scansAt) if (t !== skipScan) await scan(s, day, t);
  };

  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  it("停机三天、一条任务记录都没有：0 天（旧实现算作 3 天）", async () => {
    const s = scope();
    await shadowSince(s);
    expect(await owner((q) => cleanShadowDays(q, s, NOW))).toBe(0);
  });

  it("每天三个日常任务都成功：3 天", async () => {
    const s = scope();
    await shadowSince(s);
    for (const d of DAYS) await fullDay(s, d);
    expect(await owner((q) => cleanShadowDays(q, s, NOW))).toBe(3);
  });

  it("缺一个日常任务、有失败、有漏跑（应跑停在 pending）或有自动暂停的那天都会截断", async () => {
    const missing = scope();
    await shadowSince(missing);
    await fullDay(missing, DAYS[2] as string);
    await run(missing, DAYS[1] as string, "prices.daily");
    await run(missing, DAYS[1] as string, "rules.decide");
    expect(await owner((q) => cleanShadowDays(q, missing, NOW))).toBe(1);

    const pending = scope();
    await shadowSince(pending);
    for (const d of DAYS) await fullDay(pending, d);
    await run(pending, DAYS[2] as string, "notify.heartbeat", "pending");
    expect(await owner((q) => cleanShadowDays(q, pending, NOW))).toBe(0);

    const paused = scope();
    await shadowSince(paused);
    for (const d of DAYS) await fullDay(paused, d);
    await owner((q) => q.query("insert into state_events (scope, produced_by, kind, to_value, reason, actor, at) values ($1, 'fixture', 'pause', 'buy', 'x', 'auto', $2)", [paused, `${DAYS[1]}T20:00:00Z`]));
    expect(await owner((q) => cleanShadowDays(q, paused, NOW))).toBe(1);

    const failed = scope();
    await shadowSince(failed);
    for (const d of DAYS) await fullDay(failed, d);
    await run(failed, DAYS[2] as string, "disclosures.scan", "failed");
    expect(await owner((q) => cleanShadowDays(q, failed, NOW))).toBe(0);
  });

  it("三天日常任务都在、却一次披露都没扫：0 天（第四次审查 F4）", async () => {
    const s = scope();
    await shadowSince(s);
    for (const d of DAYS) for (const job of SHADOW_DAY_JOBS) await run(s, d, job);
    expect(await owner((q) => cleanShadowDays(q, s, NOW))).toBe(0);
  });

  it("某天缺一个扫描时段（16:30 那段停机）就截断；早于 08:00 的扫描不顶任何时段", async () => {
    const gap = scope();
    await shadowSince(gap);
    await fullDay(gap, DAYS[0] as string);
    await fullDay(gap, DAYS[1] as string, "16:35");
    await fullDay(gap, DAYS[2] as string);
    expect(await owner((q) => cleanShadowDays(q, gap, NOW))).toBe(1);

    const early = scope();
    await shadowSince(early);
    for (const d of DAYS) await fullDay(early, d, d === DAYS[2] ? "08:05" : undefined);
    await scan(early, DAYS[2] as string, "07:30");
    expect(await owner((q) => cleanShadowDays(q, early, NOW))).toBe(0);
    expect([scanSlot("07:59"), scanSlot("08:00"), scanSlot("16:29"), scanSlot("16:30"), scanSlot("23:59")]).toEqual([-1, 0, 1, 2, 3]);
    expect(SCAN_SLOTS).toHaveLength(4);
  });

  it("没切过 shadow：0 天", async () => {
    expect(await owner((q) => cleanShadowDays(q, scope(), NOW))).toBe(0);
  });
});

describe("进 live 的试单证据（第四次审查 F3）", () => {
  let db: TestDb;
  let n = 0;
  const scope = () => `e2e-trial-${++n}`;
  const owner = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_migrator", fn);
  const trial = (s: string, status: string, at: string) =>
    owner((q) => q.query("insert into trial_runs (scope, produced_by, status, updated_at) values ($1, 'fixture', $2, $3)", [s, status, at]));
  const reconcile = (s: string, status: string, at: string) =>
    owner((q) => q.query("insert into job_runs (scope, produced_by, cycle_id, job, status, finished_at) values ($1, 'fixture', $2, 'trading.reconcile', $3, $4)", [s, `c-${at}`, status, at]));
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  it("对账成功但早于试单记成通过：不算账实相符（旧实现只看最近一次对账是不是 ok）", async () => {
    const s = scope();
    await reconcile(s, "ok", "2027-01-01T02:00:00Z");
    await trial(s, "passed", "2027-01-02T15:00:00Z");
    expect(await owner((q) => trialEvidence(q, s))).toEqual({ status: "passed", ledgerMatches: false });
  });
  it("试单通过之后又对账成功：相符；之后最近一次对账失败：不相符", async () => {
    const s = scope();
    await trial(s, "passed", "2027-01-02T15:00:00Z");
    await reconcile(s, "ok", "2027-01-03T02:00:00Z");
    expect(await owner((q) => trialEvidence(q, s))).toEqual({ status: "passed", ledgerMatches: true });
    await reconcile(s, "failed", "2027-01-04T02:00:00Z");
    expect((await owner((q) => trialEvidence(q, s))).ledgerMatches).toBe(false);
  });
  it("试单还没通过、或没有试单：不相符", async () => {
    const s = scope();
    await trial(s, "awaiting_settlement", "2027-01-02T15:00:00Z");
    await reconcile(s, "ok", "2027-01-03T02:00:00Z");
    expect(await owner((q) => trialEvidence(q, s))).toEqual({ status: "awaiting_settlement", ledgerMatches: false });
    expect(await owner((q) => trialEvidence(q, scope()))).toEqual({ status: null, ledgerMatches: false });
  });
  it("心跳变绿只认 since 之后成功的心跳任务记录（第四次审查 F7）", async () => {
    const s = scope();
    const hb = (status: string, at: string) =>
      owner((q) => q.query("insert into job_runs (scope, produced_by, cycle_id, job, status, finished_at) values ($1, 'fixture', $2, 'notify.heartbeat', $3, $4)", [s, `hb-${at}`, status, at]));
    await hb("ok", "2027-01-05T14:00:00Z");
    await hb("failed", "2027-01-05T16:00:00Z");
    expect(await owner((q) => heartbeatSince(q, s, new Date("2027-01-05T15:00:00Z")))).toBe(false);
    await hb("ok", "2027-01-05T17:00:00Z");
    expect(await owner((q) => heartbeatSince(q, s, new Date("2027-01-05T15:00:00Z")))).toBe(true);
  });

  // ---- 第 12 轮审查 F2（plan 1.3 进 live"账本与余额一致"）：最近一次对账还没完成（pending，包括中断后停在 pending）、
  // 推迟或跳过，都不是"最近一次对账成功"；旧的成功记录不能放行。原来只看有完成时间的记录，把没完成的那次排除在外。
  const reconcileRow = (s: string, status: string, createdAt: string, finishedAt: string | null) =>
    owner((q) => q.query("insert into job_runs (scope, produced_by, created_at, cycle_id, job, status, finished_at) values ($1, 'fixture', $2, $3, 'trading.reconcile', $4, $5)", [s, createdAt, `c-${createdAt}`, status, finishedAt]));
  it("最近一次对账还停在 pending（没有完成时间）：不相符（审查 F2 的复现）", async () => {
    const s = scope();
    await trial(s, "passed", "2027-01-05T10:00:00Z");
    await reconcileRow(s, "ok", "2027-01-05T11:00:00Z", "2027-01-05T11:01:00Z");
    expect(await owner((q) => trialEvidence(q, s))).toEqual({ status: "passed", ledgerMatches: true });
    await reconcileRow(s, "pending", "2027-01-05T12:00:00Z", null);
    expect(await owner((q) => trialEvidence(q, s))).toEqual({ status: "passed", ledgerMatches: false });
  });
  it.each(["crashed", "deferred", "skipped", "failed"])("最近一次对账是 %s：不相符；之后又有一次成功：相符", async (status) => {
    const s = scope();
    await trial(s, "passed", "2027-01-05T10:00:00Z");
    await reconcileRow(s, "ok", "2027-01-05T11:00:00Z", "2027-01-05T11:01:00Z");
    await reconcileRow(s, status, "2027-01-06T02:00:00Z", status === "crashed" ? null : "2027-01-06T02:01:00Z");
    expect((await owner((q) => trialEvidence(q, s))).ledgerMatches).toBe(false);
    await reconcileRow(s, "ok", "2027-01-07T02:00:00Z", "2027-01-07T02:01:00Z");
    expect((await owner((q) => trialEvidence(q, s))).ledgerMatches).toBe(true);
  });
  it("完成时间相同的一次成功和一次没成功：按没成功算", async () => {
    const s = scope();
    await trial(s, "passed", "2027-01-05T10:00:00Z");
    await reconcileRow(s, "ok", "2027-01-05T11:00:00Z", "2027-01-05T11:01:00Z");
    await reconcileRow(s, "failed", "2027-01-05T11:00:30Z", "2027-01-05T11:01:00Z");
    expect((await owner((q) => trialEvidence(q, s))).ledgerMatches).toBe(false);
  });
  it("举一反三：成功的对账之后，runner 停机漏掉了一次该跑对账的时刻（foundation.cycle 的漏跑行）：不相符", async () => {
    const s = scope();
    await trial(s, "passed", "2027-01-05T10:00:00Z");
    await reconcileRow(s, "ok", "2027-01-05T11:00:00Z", "2027-01-05T11:01:00Z");
    const missed = (at: string, due: string[]) =>
      owner((q) => q.query("insert into job_runs (scope, produced_by, created_at, cycle_id, job, expected, status, reason, details) values ($1, 'foundation.run-cycle', $2, $3, 'foundation.cycle', true, 'pending', 'runner-not-running', $4::jsonb)", [s, at, `live:${at}`, JSON.stringify({ due })]));
    // 漏掉的时刻没有对账要跑、或早于那次成功：不影响。
    await missed("2027-01-05T12:00:00.000Z", ["disclosures.scan"]);
    await missed("2027-01-05T10:30:00.000Z", ["trading.reconcile"]);
    expect((await owner((q) => trialEvidence(q, s))).ledgerMatches).toBe(true);
    await missed("2027-01-06T02:00:00.000Z", ["trading.reconcile", "notify.heartbeat"]);
    expect((await owner((q) => trialEvidence(q, s))).ledgerMatches).toBe(false);
  });
  it("举一反三：心跳在 since 之后成功过、但之后最近一次心跳任务失败或中断：不算绿；还在跑（pending）的那一轮不算失败", async () => {
    const s = scope();
    const hb = (status: string, createdAt: string, finishedAt: string | null) =>
      owner((q) => q.query("insert into job_runs (scope, produced_by, created_at, cycle_id, job, status, finished_at) values ($1, 'fixture', $2, $3, 'notify.heartbeat', $4, $5)", [s, createdAt, `hb-${createdAt}`, status, finishedAt]));
    const since = new Date("2027-01-05T15:00:00Z");
    await hb("ok", "2027-01-05T16:00:00Z", "2027-01-05T16:00:05Z");
    await hb("pending", "2027-01-05T16:05:00Z", null);
    expect(await owner((q) => heartbeatSince(q, s, since))).toBe(true);
    await hb("failed", "2027-01-05T16:10:00Z", "2027-01-05T16:10:05Z");
    expect(await owner((q) => heartbeatSince(q, s, since))).toBe(false);
    await hb("ok", "2027-01-05T16:15:00Z", "2027-01-05T16:15:05Z");
    expect(await owner((q) => heartbeatSince(q, s, since))).toBe(true);
    await hb("crashed", "2027-01-05T16:20:00Z", null);
    expect(await owner((q) => heartbeatSince(q, s, since))).toBe(false);
  });
});

describe("管理命令的标准输入（第四次审查 F2）", () => {
  const md = "| P16-1 | 自动买入 | runner | BTDR | 交易密钥 | 1000 | 2026-01-01 | 2030-01-01 | | 发起人 |";
  it("没有 origin/main 那一段就是没有授权；只收日期和提交号形状的核对记录", () => {
    expect(parseAdminInput('{"V-2":"2027-01-04","migration":"' + "a".repeat(40) + '","note":"x","n":1}')).toEqual({ attest: { "V-2": "2027-01-04", migration: "a".repeat(40) }, authorizationsMain: null });
    expect(parseAdminInput("")).toEqual({ attest: {}, authorizationsMain: null });
  });
  it("有标记行时，后面的整段是 main 上的授权清单", () => {
    const parsed = parseAdminInput(`{"V-11":"2027-02-01"}\n${AUTH_MARKER}\n# 授权清单\n${md}\n`);
    expect(parsed.attest).toEqual({ "V-11": "2027-02-01" });
    expect(parsed.authorizationsMain).toContain(md);
    expect(parseAdminInput(`{}\n${AUTH_MARKER}\n  \n`).authorizationsMain).toBeNull();
  });
  it("admin.ts 不再读发布目录里的授权清单副本", () => {
    const text = readFileSync(join(process.cwd(), "src/runner/admin.ts"), "utf8");
    expect(text).not.toMatch(/docs\/ops\/authorizations\.md/);
    expect(text).not.toMatch(/heartbeat\.ping/);
  });
});
