import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdapters, type MockSpec } from "@/lib/adapters";
import { fixedClock } from "@/lib/adapters/clock";
import { latestReading } from "@/lib/contracts/price-reading";
import { applyVariant, deepMerge, loadScenario, mergeMocks, resolveValues } from "@/lib/debug/scenario";
import { insertSeed } from "@/lib/debug/seed";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext, JobResult, JsonValue } from "@/lib/runner/types";
import { createTestDb, rejected, type TestDb } from "@/lib/testing/pglite";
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

async function play(scope: string, name: string, opts: { variant?: string; step?: string } = {}): Promise<JobResult[]> {
  const s = applyVariant(loadScenario(name), opts.variant);
  const ctxValues = { scope, clock: s.clock, refs: {} };
  const seeded = await db.as("test_migrator", async (q) => (await q.query("select 1 from system_state where scope = $1", [scope])).rows.length > 0);
  if (!seeded) await db.as("test_migrator", (q) => insertSeed(q, scope, resolveValues(s.seed, ctxValues)));
  const results: JobResult[] = [];
  for (const step of s.steps.filter((x) => !opts.step || x.name === opts.step)) {
    const clock = fixedClock(step.clock ?? s.clock);
    const mocks = mergeMocks(s.mocks, step.mocks ?? {}) as MockSpec;
    const ctx = {
      scope, cycleId: `${name}:${step.name}`, now: clock.now(), clock,
      adapters: createAdapters({ mocks, clock, env: { ADAPTER_MODE: "mock" } }),
      rules: loadRules(),
      db: (fn: Parameters<TestDb["as"]>[1]) => db.as("test_worker", fn, { viewer: "system" }),
      fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true,
      scenario: { name, step: step.name, data: deepMerge(s.data, step.data ?? {}) as Record<string, JsonValue> },
    } as unknown as JobContext;
    results.push(await runDaily(ctx));
  }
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

describe("行级权限", () => {
  it("网页角色读得到 live 行、写不了 live 行；后台删不了 live 行", async () => {
    await db.as("test_worker", (q) => q.query("insert into price_readings (scope, produced_by, trading_day, usable, reason) values ('live', 'prices.daily', '2027-01-04', false, 'x')"));
    expect(await db.as("test_web", async (q) => (await q.query("select 1 from price_readings where scope = 'live'")).rows.length)).toBe(1);
    expect(await db.as("test_web", (q) => rejected(q, "insert into price_bars (scope, produced_by, trading_day, source, adj_close) values ('live', 'x', '2027-01-04', 'tiingo', 3)"))).not.toBeNull();
    const deleted = await db.as("test_worker", async (q) => (await q.query("delete from price_readings where scope = 'live'")).rowCount);
    expect(deleted).toBe(0);
  });
});
