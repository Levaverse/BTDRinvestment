import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// prices.daily 按锁定场景实跑（PGlite 里的 test_worker；调试入口的 runScenario 照旧，只把后台事务换成测试库）。
// 断言与 e2e/acceptance/prices.spec.ts 的六条锁定验收一一对应，验收本身由 CI 在预览上跑。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));

const { registerRun, runScenario } = await import("@/lib/debug/run");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

type Row = Record<string, unknown>;
const rows = (table: string, scope: string) =>
  tdb.as("test_migrator", async (q) => (await q.query<Row>(`select *, ${table === "price_readings" || table === "price_bars" ? "to_char(trading_day, 'YYYY-MM-DD') as day" : "null as day"} from ${table} where scope = $1`, [scope])).rows);
const reading = async (scope: string, day: string) => (await rows("price_readings", scope)).filter((r) => r.day === day);
const job = async (scope: string, name: string) =>
  tdb.as("test_migrator", async (q) => (await q.query<Row>("select status, reason from job_runs where scope = $1 and job = $2 order by started_at desc nulls last limit 1", [scope, name])).rows[0]);
const run = async (scope: string, scenario: string, extra: Record<string, unknown> = {}) => {
  await registerRun(scope);
  return runScenario({ scope, scenario, ...extra });
};
const num = (v: unknown) => Number(v);

describe("prices.daily 锁定场景", () => {
  it("prices:readings 写出当日指标、两源收盘价和来源；重复运行仍只有一条", async () => {
    const s = "e2e-prices-unit-normal";
    await run(s, "prices-normal");
    await run(s, "prices-normal", { attempt: 2 });
    const today = await reading(s, "2027-01-04");
    expect(today).toHaveLength(1);
    const r = today[0] as Row;
    expect(r).toMatchObject({ usable: true, produced_by: "prices.daily", source_primary: "tiingo", source_secondary: "alpaca" });
    expect(num(r.close_primary)).toBeCloseTo(3.0, 2);
    expect(num(r.close_secondary)).toBeCloseTo(3.01, 2);
    for (const k of ["high_13w", "ma_10w", "ma_10m"]) expect(r[k], k).not.toBeNull();
    expect((await job(s, "prices.daily"))?.status).toBe("ok");
  });

  it("prices:source-mismatch 相差超过 0.5% 标无法判断", async () => {
    const s = "e2e-prices-unit-mismatch";
    await run(s, "prices-mismatch");
    const [r] = await reading(s, "2027-01-04");
    expect(r).toMatchObject({ usable: false, produced_by: "prices.daily", weekly_signal: false });
    expect(String(r?.reason ?? "")).toMatch(/sources-mismatch/);
  });

  it("prices:indicators 与手算一致（误差不超过 0.01）", async () => {
    const s = "e2e-prices-unit-history";
    await run(s, "prices-history");
    const [r] = await reading(s, "2027-01-29");
    expect(r).toMatchObject({ usable: true, produced_by: "prices.daily" });
    expect(Math.abs(num(r?.high_13w) - 2.54)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(num(r?.ma_10w) - 2.505)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(num(r?.ma_10m) - 2.357)).toBeLessThanOrEqual(0.01);
  });

  it("prices:signals 第一周不确认，第二周站稳才确认；第二周跌回则不确认", async () => {
    const s = "e2e-prices-unit-breakout";
    await run(s, "prices-weekly-breakout");
    expect((await reading(s, "2027-01-15"))[0]).toMatchObject({ weekly_signal: false, produced_by: "prices.daily" });
    const [confirmed] = await reading(s, "2027-01-22");
    expect(confirmed).toMatchObject({ weekly_signal: true, produced_by: "prices.daily" });
    expect(num(confirmed?.breakout)).toBeCloseTo(3.0, 2);
    const f = "e2e-prices-unit-breakout-fallback";
    await run(f, "prices-weekly-breakout", { variant: "fallback" });
    expect((await reading(f, "2027-01-22"))[0]).toMatchObject({ weekly_signal: false, produced_by: "prices.daily" });
  });

  it("prices:split 历史价整体重算，不误报突破；两步时旧口径的读数与日线都被改写", async () => {
    const s = "e2e-prices-unit-split";
    await run(s, "prices-split");
    const [r] = await reading(s, "2027-01-15");
    expect(r).toMatchObject({ usable: true, weekly_signal: false, produced_by: "prices.daily" });
    expect(num(r?.close_primary)).toBeCloseTo(3.0, 2);
    expect(num(r?.high_13w)).toBeCloseTo(3.0, 2);

    const t = "e2e-prices-unit-split-two";
    await run(t, "prices-split", { variant: "two-step", step: "before-split" });
    const old = await reading(t, "2027-01-08");
    expect(old).toHaveLength(1);
    expect(num(old[0]?.close_primary)).toBeCloseTo(0.3, 2);
    const barsOld = (await rows("price_bars", t)).filter((b) => b.day === "2027-01-08");
    expect(barsOld.map((b) => b.source).sort()).toEqual(["alpaca", "tiingo"]);
    for (const b of barsOld) expect(num(b.adj_close)).toBeCloseTo(0.3, 2);
    await run(t, "prices-split", { variant: "two-step", step: "after-split" });
    const after = await rows("price_readings", t);
    expect(after).toHaveLength(new Set(after.map((x) => x.day)).size);
    const redone = after.filter((x) => x.day === "2027-01-08");
    expect(redone).toHaveLength(1);
    expect(num(redone[0]?.close_primary)).toBeCloseTo(3.0, 2);
    const today = after.find((x) => x.day === "2027-01-15");
    expect(today).toMatchObject({ usable: true, weekly_signal: false, produced_by: "prices.daily" });
    expect(num(today?.high_13w)).toBeCloseTo(3.0, 2);
    const bars = await rows("price_bars", t);
    expect(bars).toHaveLength(new Set(bars.map((x) => `${String(x.source)}|${String(x.day)}`)).size);
    const barsNew = bars.filter((x) => x.day === "2027-01-08");
    expect(barsNew.map((b) => b.source).sort()).toEqual(["alpaca", "tiingo"]);
    for (const b of barsNew) expect(num(b.adj_close)).toBeCloseTo(3.0, 2);
    expect((await job(t, "prices.daily"))?.status).toBe("ok");
  });

  it.each(["missing-day", "zero-close", "bad-shape"])("prices:missing %s 标无法判断，不用旧数据顶替", async (variant) => {
    const s = `e2e-prices-unit-${variant}`;
    await run(s, "prices-missing", { variant });
    const [r] = await reading(s, "2027-01-06");
    expect(r).toMatchObject({ usable: false, produced_by: "prices.daily" });
    expect(num(r?.close_primary)).not.toBe(3.0);
  });

  it("prices:missing 连续 3 个交易日不可用就停买，只停一次", async () => {
    const s = "e2e-prices-unit-three";
    await run(s, "prices-missing", { variant: "three-days", step: "day-1" });
    await run(s, "prices-missing", { variant: "three-days", step: "day-2" });
    expect((await rows("system_state", s))[0]).toMatchObject({ pause_level: "none" });
    await run(s, "prices-missing", { variant: "three-days", step: "day-3" });
    await run(s, "prices-missing", { variant: "three-days", step: "day-3", attempt: 2 });
    expect((await rows("system_state", s))[0]).toMatchObject({ pause_level: "buy", produced_by: "fixture" });
    const events = await rows("state_events", s);
    expect(events.filter((e) => e.to_value === "buy" && e.produced_by === "prices.daily")).toHaveLength(1);
  });
});
