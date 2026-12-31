import Decimal from "decimal.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Bar, Read } from "@/lib/adapters/market/parse";
import type { Queryable } from "@/lib/db/types";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { readingFor, runDaily } from "./daily";

// 审查第 1 轮的边界（F2–F5）：月末缺数、漏跑、单源修订历史时另一源失败、停买通知。
let tdb: TestDb;
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

const db = <T,>(fn: (q: Queryable) => Promise<T>) => tdb.as("test_worker", fn);
const ok = (value: Bar[]): Read<Bar[]> => ({ ok: true, value }) as Read<Bar[]>;
const bar = (date: string, p: string): Bar => ({ date, close: p, adjClose: p }) as Bar;
const daily = (scope: string, now: string, primary: Read<Bar[]>, secondary: Read<Bar[]>) =>
  runDaily({ scope, db, now: new Date(now), rules: loadRules(), adapters: { market: { readDailyBars: async () => ({ primary, secondary }) } } } as unknown as JobContext);
const one = async (sql: string, params: unknown[]) => (await db((q) => q.query<Record<string, unknown>>(sql, params))).rows;

describe("prices.daily 边界", () => {
  it("F2 月末交易日缺数：不拿前一天顶替，月线信号按不满足", () => {
    const dates = ["2026-04-30", "2026-05-29", "2026-06-30", "2026-07-31", "2026-08-31", "2026-09-30", "2026-10-30", "2026-11-30", "2026-12-31", "2027-01-28", "2027-02-01"];
    const bars = new Map(dates.map((date, i) => [date, bar(date, i === 9 ? "4" : "2")]));
    const s = { ok: true as const, bars };
    const row = readingFor("2027-02-01", s, s, { scope: "e2e-edge-f2", mismatchMaxPct: new Decimal("0.5"), signals: { weeklyHighWeeks: 13, weeklyMaWeeks: 10, monthlyMaMonths: 10 } });
    expect(row.usable).toBe(true);
    expect(row.monthly_signal).toBe(false);
  });

  it("F3 连续三个交易日没有可用读数，中间一天漏跑也停买", async () => {
    const scope = "e2e-edge-f3";
    for (const d of ["05", "07"]) await daily(scope, `2027-01-${d}T01:30:00Z`, ok([]), ok([]));
    expect((await one("select pause_level from system_state where scope = $1", [scope]))[0]?.pause_level).toBe("buy");
  });

  it("F3 第一条读数之前的日子不算缺数", async () => {
    const scope = "e2e-edge-f3-fresh";
    await daily(scope, "2027-01-07T01:30:00Z", ok([]), ok([]));
    expect((await one("select pause_level from system_state where scope = $1", [scope]))[0]?.pause_level ?? "none").not.toBe("buy");
  });

  it("F4 一源修订历史、另一源失败：历史读数不被改写为不可用；两源都取到后按新口径重算", async () => {
    const scope = "e2e-edge-f4";
    await daily(scope, "2027-01-05T01:30:00Z", ok([bar("2027-01-04", "3")]), ok([bar("2027-01-04", "3")]));
    const revised = ok([bar("2027-01-04", "3.01"), bar("2027-01-05", "3")]);
    await daily(scope, "2027-01-06T01:30:00Z", revised, { ok: false, reason: "http-503" } as Read<Bar[]>);
    const mid = await one("select usable, close_primary from price_readings where scope = $1 and trading_day = '2027-01-04'", [scope]);
    expect(mid[0]).toMatchObject({ usable: true });
    expect(num(mid[0]?.close_primary)).toBe(3);
    await daily(scope, "2027-01-06T01:30:00Z", revised, ok([bar("2027-01-04", "3"), bar("2027-01-05", "3")]));
    const after = await one("select usable, close_primary from price_readings where scope = $1 and trading_day = '2027-01-04'", [scope]);
    expect(after[0]).toMatchObject({ usable: true });
    expect(num(after[0]?.close_primary)).toBe(3.01);
  });

  it("F5 停买时入队一封 auto-pause，重跑不重复", async () => {
    const scope = "e2e-edge-f5";
    for (const d of ["05", "06", "07", "07"]) await daily(scope, `2027-01-${d}T01:30:00Z`, ok([]), ok([]));
    expect((await one("select pause_level from system_state where scope = $1", [scope]))[0]?.pause_level).toBe("buy");
    const n = await one("select template, level, event_key from notifications where scope = $1", [scope]);
    expect(n).toEqual([{ template: "auto-pause", level: "immediate", event_key: "prices-unusable-3d:2027-01-04" }]);
  });
});

const num = (v: unknown) => Number(v);
