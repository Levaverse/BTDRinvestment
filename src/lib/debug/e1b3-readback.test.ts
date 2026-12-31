import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createBootstrapTestDb, type TestDb } from "@/lib/testing/pglite";

// E1b 第三轮返修（G3-c-04）：S-82 按范围读回原来每张表无排序地截取 500 行。prices:split 的 two-step 两步分别写两个来源的整段日线
// （256、261 个交易日 × 2 = 512、522 行 price_bars），按交易日顺序写入的合规实现读不到锁定断言要的 2027-01-08。price_bars 放宽到 2000 行。
// 用只装地基引导迁移的库（createBootstrapTestDb）自建合成的 price_bars（按 docs/wiring.md G2-g6-06 的最少列），prices 交付正式表后这里不受影响。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));
const { readBack, readBackLimit, registerRun, READ_BACK_LIMIT } = await import("./run");

const table = (name: string, cols: string) => `create table ${name} (id uuid primary key default gen_random_uuid(), scope text not null, produced_by text not null, ${cols}, check (scope = 'live' or scope like 'e2e-%'));
alter table ${name} enable row level security;
grant select, insert, update, delete on ${name} to test_web, test_worker;
create policy ${name}_worker_all on ${name} for all to test_worker using (scope like 'e2e-%' and current_user = 'test_worker') with check (scope like 'e2e-%' and current_user = 'test_worker');`;
const PRICE_BARS = table("price_bars", "trading_day date not null, source text not null, adj_close numeric not null, unique (scope, source, trading_day)");
const PROBE = table("g3c04_probe", "n integer not null, unique (scope, n)");

beforeAll(async () => {
  tdb = await createBootstrapTestDb("test", { extraMigrations: [PRICE_BARS, PROBE] });
}, 120_000);
afterAll(() => tdb.close());

describe("G3-c-04 S-82 price_bars 的读回配额", () => {
  it("配额表只放宽 price_bars（2000 行），其余表仍是 500 行", () => {
    expect(READ_BACK_LIMIT).toEqual({ price_bars: 2000 });
    expect(readBackLimit("price_bars")).toBe(2000);
    for (const t of ["price_readings", "job_runs", "constructor", "toString"]) expect(readBackLimit(t), t).toBe(500);
  });

  it("两个来源按交易日顺序写满一年多的日线（超过 522 行）：读回全部行，含最后一天 2027-01-08 的两条；普通表照旧最多 500 行", async () => {
    const scope = "e2e-g3c04-bars";
    await registerRun(scope);
    await tdb.as("test_worker", async (q) => {
      // 2026-01-02 到 2027-01-08 的每个工作日（多于 261 天），两个来源按日期顺序逐行写入（合规实现的写法），总行数超过 500。
      const days: string[] = [];
      for (let t = Date.UTC(2026, 0, 2); t <= Date.UTC(2027, 0, 8); t += 86_400_000) {
        const d = new Date(t);
        if (d.getUTCDay() % 6 !== 0) days.push(d.toISOString().slice(0, 10));
      }
      expect(days.length * 2).toBeGreaterThan(522);
      for (const source of ["tiingo", "alpaca"]) for (const day of days) await q.query("insert into price_bars (scope, produced_by, trading_day, source, adj_close) values ($1, 'prices.daily', $2, $3, 3.00)", [scope, day, source]);
      for (let n = 0; n < 520; n += 1) await q.query("insert into g3c04_probe (scope, produced_by, n) values ($1, 'fixture', $2)", [scope, n]);
    });
    const back = await readBack(scope);
    const bars = back.tables.price_bars ?? [];
    expect(bars.length).toBeGreaterThan(522);
    expect(bars.filter((b) => b.trading_day === "2027-01-08").map((b) => b.source).sort()).toEqual(["alpaca", "tiingo"]);
    expect(back.tables.g3c04_probe).toHaveLength(500);
  }, 120_000);
});
