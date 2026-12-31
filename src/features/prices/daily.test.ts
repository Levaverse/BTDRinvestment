import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdapters, type MockSpec } from "@/lib/adapters";
import { fixedClock } from "@/lib/adapters/clock";
import { latestReading } from "@/lib/contracts/price-reading";
import { applyVariant, deepMerge, loadScenario, mergeMocks, resolveValues } from "@/lib/debug/scenario";
import { insertSeed } from "@/lib/debug/seed";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext, JobResult, JsonValue } from "@/lib/runner/types";
import { createTestDb, rejected, type TestDb } from "@/lib/testing/pglite";
import { runCycle } from "@/lib/runner/run-cycle";
import { cleanShadowDays, SCAN_JOB, SHADOW_DAY_JOBS } from "@/runner/evidence";
import { isDue, readingDay, runDaily } from "./daily";
import { jobs } from "./jobs";

// prices.daily 在 PGlite 上照锁定验收的场景跑（e2e/fixtures/scenarios/prices-*.json），只用 Mock 行情。
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());

type Row = Record<string, unknown>;
const rows = (scope: string, table: string) => db.as("test_migrator", async (q) => (await q.query<Row>(`select * from ${table} where scope = $1`, [scope])).rows);
const readings = async (scope: string) => (await db.as("test_migrator", async (q) => (await q.query<Row>("select *, trading_day::text as day from price_readings where scope = $1 order by trading_day", [scope])).rows));
const on = async (scope: string, day: string) => (await readings(scope)).find((r) => r.day === day);

type PlayOpts = { variant?: string; step?: string; mocks?: (m: MockSpec) => MockSpec; clock?: string };

async function contexts(scope: string, name: string, opts: PlayOpts = {}): Promise<JobContext[]> {
  const s = applyVariant(loadScenario(name), opts.variant);
  const ctxValues = { scope, clock: s.clock, refs: {} };
  const seeded = await db.as("test_migrator", async (q) => (await q.query("select 1 from system_state where scope = $1", [scope])).rows.length > 0);
  if (!seeded) await db.as("test_migrator", (q) => insertSeed(q, scope, resolveValues(s.seed, ctxValues)));
  return s.steps.filter((x) => !opts.step || x.name === opts.step).map((step) => {
    const clock = fixedClock(opts.clock ?? step.clock ?? s.clock);
    const merged = mergeMocks(s.mocks, step.mocks ?? {}) as MockSpec;
    const mocks = opts.mocks ? opts.mocks(merged) : merged;
    return {
      scope, cycleId: `${name}:${step.name}`, now: clock.now(), clock,
      adapters: createAdapters({ mocks, clock, env: { ADAPTER_MODE: "mock" } }),
      rules: loadRules(),
      db: (fn: Parameters<TestDb["as"]>[1]) => db.as("test_worker", fn, { viewer: "system" }),
      fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true,
      scenario: { name, step: step.name, data: deepMerge(s.data, step.data ?? {}) as Record<string, JsonValue> },
    } as unknown as JobContext;
  });
}

async function play(scope: string, name: string, opts: PlayOpts = {}): Promise<JobResult[]> {
  const results: JobResult[] = [];
  for (const ctx of await contexts(scope, name, opts)) results.push(await runDaily(ctx));
  return results;
}

describe("排程与读数日", () => {
  it("交易日美东 20:30 之后才到点；读数日是已收盘的那个交易日", () => {
    expect(isDue(new Date("2027-01-05T01:30:00Z"))).toBe(true);
    expect(isDue(new Date("2027-01-05T01:00:00Z"))).toBe(false);
    expect(isDue(new Date("2027-01-10T02:00:00Z"))).toBe(false); // 周六
    expect(readingDay(new Date("2027-01-05T01:30:00Z"))).toBe("2027-01-04");
    expect(readingDay(new Date("2027-01-04T15:00:00Z"))).toBe("2026-12-31");
    expect(jobs.map((j) => j.name)).toEqual(["prices.daily"]);
  });
});

describe("prices.daily", () => {
  it("行情正常：写出当日指标、两源收盘价和来源；重复运行仍只有一条；契约读得到", async () => {
    const s = "e2e-prices-normal";
    expect((await play(s, "prices-normal"))[0]?.status).toBe("ok");
    await play(s, "prices-normal");
    const today = (await readings(s)).filter((r) => r.day === "2027-01-04");
    expect(today).toHaveLength(1);
    expect(today[0]).toMatchObject({ usable: true, produced_by: "prices.daily", source_primary: "tiingo", source_secondary: "alpaca", reason: null });
    expect(Number(today[0]?.close_primary)).toBeCloseTo(3.0, 2);
    expect(Number(today[0]?.close_secondary)).toBeCloseTo(3.01, 2);
    for (const k of ["high_13w", "ma_10w", "ma_10m"]) expect(today[0]?.[k], k).not.toBeNull();
    const latest = await db.as("test_worker", (q) => latestReading(q, s), { viewer: "system" });
    expect(latest).toMatchObject({ tradingDay: "2027-01-04", usable: true, producedBy: "prices.daily" });
  });

  it("两源不一致：相差超过 0.5% 标无法判断并写原因", async () => {
    const s = "e2e-prices-mismatch";
    await play(s, "prices-mismatch");
    expect(await on(s, "2027-01-04")).toMatchObject({ usable: false, reason: "source-mismatch", weekly_signal: false, high_13w: null });
  });

  it("固定历史：13 周高点、10 周均线、10 个月均线与手算一致", async () => {
    const s = "e2e-prices-history";
    await play(s, "prices-history");
    const r = await on(s, "2027-01-29");
    expect(r).toMatchObject({ usable: true });
    expect(Math.abs(Number(r?.high_13w) - 2.54)).toBeLessThanOrEqual(0.001);
    expect(Math.abs(Number(r?.ma_10w) - 2.505)).toBeLessThanOrEqual(0.001);
    expect(Math.abs(Number(r?.ma_10m) - 2.357)).toBeLessThanOrEqual(0.001);
  });

  it("周线突破：第一周不确认，第二周站稳才确认，突破点是被突破的 13 周高点；第二周跌回则不确认", async () => {
    const s = "e2e-prices-weekly";
    await play(s, "prices-weekly-breakout");
    expect(await on(s, "2027-01-15")).toMatchObject({ weekly_signal: false });
    const confirmed = await on(s, "2027-01-22");
    expect(confirmed).toMatchObject({ weekly_signal: true });
    expect(Number(confirmed?.breakout)).toBeCloseTo(3.0, 2);
    const f = "e2e-prices-weekly-fallback";
    await play(f, "prices-weekly-breakout", { variant: "fallback" });
    expect(await on(f, "2027-01-22")).toMatchObject({ weekly_signal: false, breakout: null });
  });

  it("拆合股：两步之间复权口径变了，已有读数与日线整体重算，同一天只有一条，不误报突破", async () => {
    const main = "e2e-prices-split";
    await play(main, "prices-split");
    expect(await on(main, "2027-01-15")).toMatchObject({ usable: true, weekly_signal: false });
    const s = "e2e-prices-split-two";
    await play(s, "prices-split", { variant: "two-step", step: "before-split" });
    expect(Number((await on(s, "2027-01-08"))?.close_primary)).toBeCloseTo(0.3, 2);
    const [after] = await play(s, "prices-split", { variant: "two-step", step: "after-split" });
    expect(after?.details).toMatchObject({ revised: true, recomputed: 1 });
    const all = await readings(s);
    expect(all.map((r) => r.day)).toEqual(["2027-01-08", "2027-01-15"]);
    expect(Number(all[0]?.close_primary)).toBeCloseTo(3.0, 2);
    expect(all[1]).toMatchObject({ usable: true, weekly_signal: false });
    expect(Number(all[1]?.high_13w)).toBeCloseTo(3.0, 2);
    const bars = await rows(s, "price_bars");
    expect(bars).toHaveLength(new Set(bars.map((b) => `${String(b.source)}|${String(b.trading_day)}`)).size);
    const jan8 = await db.as("test_migrator", async (q) => (await q.query<Row>("select source, adj_close::text as adj from price_bars where scope = $1 and trading_day = '2027-01-08' order by source", [s])).rows);
    expect(jan8.map((b) => [b.source, Number(b.adj)])).toEqual([["alpaca", 3], ["tiingo", 3]]);
  });

  it.each(["missing-day", "zero-close", "bad-shape"])("缺一天数据（%s）：标无法判断，不用旧数据顶替", async (variant) => {
    const s = `e2e-prices-missing-${variant}`;
    await play(s, "prices-missing", { variant });
    const r = await on(s, "2027-01-06");
    expect(r).toMatchObject({ usable: false, produced_by: "prices.daily" });
    expect(Number(r?.close_primary)).not.toBe(3.0);
    expect(String(r?.reason)).not.toBe("");
  });

  it("连续 3 个交易日无法判断就停买，只停一次、通知一次；重跑不再多记", async () => {
    const s = "e2e-prices-three";
    await play(s, "prices-missing", { variant: "three-days", step: "day-1" });
    await play(s, "prices-missing", { variant: "three-days", step: "day-2" });
    expect((await rows(s, "system_state"))[0]).toMatchObject({ pause_level: "none" });
    await play(s, "prices-missing", { variant: "three-days", step: "day-3" });
    await play(s, "prices-missing", { variant: "three-days", step: "day-3" });
    expect((await rows(s, "system_state"))[0]).toMatchObject({ pause_level: "buy", produced_by: "fixture" });
    const events = await rows(s, "state_events");
    expect(events.filter((e) => e.to_value === "buy" && e.produced_by === "prices.daily")).toHaveLength(1);
    expect((await rows(s, "notifications")).filter((n) => n.template === "auto-pause")).toHaveLength(1);
  });
});

// ── 第 1 轮审查返修（PR #54）回归 ──
type TiingoRow = { date: string; close: number; adjClose: number };
const weekdays = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d = new Date(d.getTime() + 86_400_000)) if (d.getUTCDay() % 6 !== 0) out.push(d.toISOString().slice(0, 10));
  return out;
};
const market = (days: string[], price: number): MockSpec => ({
  market: {
    "GET tiingo /daily/prices": { body: days.map((d) => ({ date: `${d}T00:00:00.000Z`, close: price, adjClose: price })) },
    "GET alpaca /v2/stocks/bars": { body: { bars: { BTDR: days.map((d) => ({ t: `${d}T05:00:00Z`, c: price })) }, next_page_token: null } },
  },
} as unknown as MockSpec);
const withTiingo = (m: MockSpec, extra: TiingoRow[]): MockSpec => {
  const spec = structuredClone(m) as unknown as { market: Record<string, { body: unknown[] }> };
  const tiingo = spec.market["GET tiingo /daily/prices"];
  if (tiingo) tiingo.body = [...tiingo.body, ...extra];
  return spec as unknown as MockSpec;
};

describe("F1：无法判断的那天任务记失败，不算进 shadow 准入", () => {
  it("runCycle 把两源不一致记成 failed；同一天其他任务齐备时，这天不算正常交易日，正常行情的对照算", async () => {
    const count = async (scope: string, name: string) => {
      const [ctx] = await contexts(scope, name);
      const report = await runCycle({ ctx: ctx as JobContext, only: ["prices.daily"], jobs });
      const day = "2027-01-04";
      await db.as("test_migrator", async (q) => {
        // 场景里的任务完成时刻是真实时钟；改到被测交易日，再补齐同一天其余日常任务与四次扫描。
        await q.query("update job_runs set created_at = $2, finished_at = $3 where scope = $1 and job = 'prices.daily'", [scope, `${day}T23:00:00Z`, `${day}T23:05:00Z`]);
        await q.query("insert into state_events (scope, produced_by, kind, from_value, to_value, reason, actor, at) values ($1, 'fixture', 'mode', 'watch', 'shadow', 'x', 'operator', '2027-01-01T15:00:00Z')", [scope]);
        for (const job of SHADOW_DAY_JOBS.filter((j) => j !== "prices.daily"))
          await q.query("insert into job_runs (scope, produced_by, created_at, cycle_id, job, expected, status, finished_at) values ($1, 'fixture', $2, $3, $4, true, 'ok', $5)", [scope, `${day}T23:00:00Z`, `c-${job}`, job, `${day}T23:05:00Z`]);
        for (const t of ["08:05", "12:05", "16:35", "20:05"]) {
          const at = new Date(`${day}T${t}:00-05:00`);
          await q.query("insert into job_runs (scope, produced_by, created_at, cycle_id, job, expected, status, started_at, finished_at) values ($1, 'fixture', $2, $3, $4, true, 'ok', $2, $5)", [scope, at.toISOString(), `c-scan-${t}`, SCAN_JOB, new Date(at.getTime() + 300_000).toISOString()]);
        }
      });
      const days = await db.as("test_migrator", (q) => cleanShadowDays(q, scope, new Date("2027-01-05T15:00:00Z")));
      return { status: report.jobs[0]?.status, reason: report.jobs[0]?.reason, days };
    };
    expect(await count("e2e-prices-f1-bad", "prices-mismatch")).toEqual({ status: "failed", reason: "source-mismatch", days: 0 });
    expect(await count("e2e-prices-f1-good", "prices-normal")).toEqual({ status: "ok", reason: null, days: 1 });
    expect(await on("e2e-prices-f1-bad", "2027-01-04")).toMatchObject({ usable: false, reason: "source-mismatch" });
  });
});

describe("F3：拆合股重算补齐前置历史", () => {
  const old = "2026-08-07";
  const before = { clock: "2026-08-08T01:30:00Z" };
  const after = { clock: "2027-10-30T01:30:00Z" };
  const preSplit = market(weekdays("2025-06-02", old), 0.3);
  const ind = async (scope: string, day: string) => {
    const r = await on(scope, day);
    return { usable: r?.usable, close: Number(r?.close_primary), high: r?.high_13w !== null, ma10w: r?.ma_10w !== null, ma10m: r?.ma_10m !== null };
  };
  it("窗口边缘的历史读数：补取更早的日线后按新口径整体重算，指标都还在", async () => {
    const s = "e2e-prices-f3-full";
    await play(s, "prices-normal", { ...before, mocks: () => preSplit });
    expect(await ind(s, old)).toEqual({ usable: true, close: 0.3, high: true, ma10w: true, ma10m: true });
    const [r] = await play(s, "prices-normal", { ...after, mocks: () => market(weekdays("2025-06-02", "2027-10-29"), 3) });
    expect(r).toMatchObject({ status: "ok", details: { revised: true, recomputed: 1, historyIncomplete: false } });
    expect(await ind(s, old)).toEqual({ usable: true, close: 3, high: true, ma10w: true, ma10m: true });
    const bar = await db.as("test_migrator", async (q) => (await q.query<Row>("select adj_close::text as a from price_bars where scope = $1 and trading_day = $2 and source = 'tiingo'", [s, old])).rows);
    expect(bar.map((b) => Number(b.a))).toEqual([3]);
  });
  it("补取后仍缺前置历史：旧历史（读数与日线）原样保留，当天无法判断、任务记失败", async () => {
    const s = "e2e-prices-f3-short";
    await play(s, "prices-normal", { ...before, mocks: () => preSplit });
    const [r] = await play(s, "prices-normal", { ...after, mocks: () => market(weekdays("2026-08-03", "2027-10-29"), 3) });
    expect(r).toMatchObject({ status: "failed", reason: "split-history-incomplete", details: { historyIncomplete: true, recomputed: 0 } });
    expect(await ind(s, old)).toEqual({ usable: true, close: 0.3, high: true, ma10w: true, ma10m: true });
    expect(await on(s, "2027-10-29")).toMatchObject({ usable: false, reason: "split-history-incomplete", close_primary: null });
    const bar = await db.as("test_migrator", async (q) => (await q.query<Row>("select adj_close::text as a from price_bars where scope = $1 and trading_day = $2", [s, old])).rows);
    expect(bar.map((b) => Number(b.a))).toEqual([0.3, 0.3]);
    expect((await rows(s, "price_bars")).some((b) => String(b.trading_day).startsWith("2027-10"))).toBe(false);
  });
});

describe("F4：畸形日期按这一源形状不对处理", () => {
  const bad = [{ date: "2026-12-XXT00:00:00.000Z", close: 3, adjClose: 3 }, { date: "2027-02-30T00:00:00.000Z", close: 3, adjClose: 3 }];
  it.each(bad)("Tiingo 混进 $date：当天写无法判断（primary-bad-date），任务记失败，不中止事务", async (row) => {
    const s = `e2e-prices-f4-${row.date.slice(5, 10).toLowerCase()}`;
    const [r] = await play(s, "prices-normal", { mocks: (m) => withTiingo(m, [row]) });
    expect(r).toMatchObject({ status: "failed", reason: "primary-bad-date" });
    expect(await on(s, "2027-01-04")).toMatchObject({ usable: false, reason: "primary-bad-date", close_primary: null });
    expect((await rows(s, "price_bars")).every((b) => b.source === "alpaca")).toBe(true);
  });
  it("连着三天都带畸形日期：第 3 天照常停买", async () => {
    const s = "e2e-prices-f4-three";
    for (const step of ["day-1", "day-2", "day-3"]) await play(s, "prices-missing", { variant: "three-days", step, mocks: (m) => withTiingo(m, [bad[0] as TiingoRow]) });
    expect((await rows(s, "system_state"))[0]).toMatchObject({ pause_level: "buy" });
    expect((await readings(s)).map((r) => r.reason)).toEqual(["primary-bad-date", "primary-bad-date", "primary-bad-date"]);
  });
});

describe("行级权限", () => {
  it("网页角色读得到 live 行、写不了 live 行；后台删不了 live 行", async () => {
    await db.as("test_worker", (q) => q.query("insert into price_readings (scope, produced_by, trading_day, usable, reason) values ('live', 'prices.daily', '2027-01-04', false, 'x')"));
    expect(await db.as("test_web", async (q) => (await q.query("select 1 from price_readings where scope = 'live'")).rows.length)).toBe(1);
    expect(await db.as("test_web", (q) => rejected(q, "insert into price_bars (scope, produced_by, trading_day, source, adj_close) values ('live', 'x', '2027-01-04', 'tiingo', 3)"))).not.toBeNull();
    const deleted = await db.as("test_worker", async (q) => (await q.query("delete from price_readings where scope = 'live'")).rowCount);
    expect(deleted).toBe(0);
  });
});
