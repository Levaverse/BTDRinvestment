import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createBootstrapTestDb, type TestDb } from "@/lib/testing/pglite";
import { priceReadingsCompatSql } from "@/lib/testing/price-readings-compat";

// E1c 实跑返修（foundation-asks.md）：调试入口与数据库的往返次数。多子运行的锁定用例在远程测试库上撞 60 秒时限，
// 根因是种子逐行先查列、读回逐表先查列、清理逐表开事务。这里在 PGlite 上统计一次"子运行"实际发出的查询与事务数，
// 证明降下来了，并核对批量写入、共用列清单、单事务清理之后读回的内容与原来逐行、逐表时一样。
// 用只装地基引导迁移的库（加 W-05 兼容表）：表数不随板块追加迁移变化，下面写死的改前数字才可比。
let tdb: TestDb;
const stats = { tx: 0, queries: 0 };
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      stats.tx += 1;
      const counted: Queryable = {
        query: (sql, params) => {
          stats.queries += 1;
          return q.query(sql, params);
        },
      };
      if (opts.prepare) await opts.prepare(counted);
      return fn(counted, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));

const { cleanupRun, readBack, registerRun, runScenario } = await import("./run");
const { insertRow, insertRows, insertSeed } = await import("./seed");
const { loadScenario, resolveValues } = await import("./scenario");

beforeAll(async () => {
  tdb = await createBootstrapTestDb("test", { extraMigrations: [priceReadingsCompatSql("test")] });
}, 120_000);
afterAll(() => tdb.close());

// 真实连接上每个事务另有 begin、set local statement_timeout、commit 三次往返（src/lib/db/core.ts#runTransaction；
// 本地角色、槽位各再加一次，这里不算）。bindViewer 经 prepare 发出，已计入 queries。
const roundTrips = () => stats.queries + 3 * stats.tx;
const reset = () => {
  stats.tx = 0;
  stats.queries = 0;
};

/** 与多子运行的锁定用例同样的一次子运行：登记、跑场景、按表读三次（job()/rows()）、整读一次、清理、清理后整读核对（cleanupAll）。 */
async function subRun(scope: string, scenario: string): Promise<void> {
  await registerRun(scope);
  await runScenario({ scope, scenario });
  for (let i = 0; i < 3; i++) await readBack(scope, { table: "job_runs" });
  await readBack(scope);
  await cleanupRun(scope);
  const after = await readBack(scope);
  expect(after.status).toBe("cleaned");
  expect(Object.values(after.tables).every((rows) => rows.length === 0)).toBe(true);
}

const scopedTableCount = async () =>
  tdb.as("test_worker", async (q) =>
    Number((await q.query<{ n: string }>("select count(distinct table_name)::text as n from information_schema.columns where table_schema = current_schema() and column_name = 'scope'")).rows[0]?.n),
  );

describe("E1c 实跑返修：调试入口的往返次数", () => {
  it("一次子运行（follow-view，78 行种子、9 张表）：往返次数在按表数算的上限之内，远低于改前", async () => {
    const tables = await scopedTableCount();
    const subRuns = 6;
    reset();
    for (let i = 0; i < subRuns; i++) await subRun(`e2e-roundtrips-sub-${i}`, "follow-view");
    const perSubRun = Math.round(roundTrips() / subRuns);
    // 改前（249ec61，同一段 subRun、同一个库，T = 带 scope 的表数，这个库上 T = 40）：种子每行先查列再写（78 行 × 2），
    //   读回每张表先查列再 select（每次整读约 2T + 2，那时 rows() 也是整读），清理每张表一个事务、最后再整体扫一遍；
    //   实测每个子运行 721 次查询、50 个事务，合 871 次往返。
    // 改后：种子一次查列、每张表一条 insert；读回一次查回表与列；按表读只 select 一张；清理两个事务。
    //   实测每个子运行 160 次查询、12 个事务，合 196 次往返（约为改前的 22%）。
    // 上限按 T 写（以后板块追加表时 T 变大，这个上限跟着变）：两次整读 2 × (T + 2)、一次清理 T + 7，再留 T + 60 的余量。
    expect(tables).toBeGreaterThan(30);
    expect(perSubRun).toBeLessThanOrEqual(4 * tables + 60);
    // 至少降到改前（871）的 30% 以下。
    expect(perSubRun).toBeLessThan(871 * 0.3);
  }, 120_000);

  it("种子：一张表一条 insert，列信息整个场景只查一次", async () => {
    const scope = "e2e-roundtrips-seed";
    await registerRun(scope);
    const scenario = loadScenario("follow-view");
    const seed = resolveValues(scenario.seed, { scope, clock: scenario.clock, refs: {} }) as Record<string, Array<Record<string, unknown>>>;
    const sqls: string[] = [];
    await tdb.as("test_worker", async (q) => {
      const spy: Queryable = { query: (sql, params) => (sqls.push(sql), q.query(sql, params)) };
      await insertSeed(spy, scope, seed);
    }, { viewer: "system" });
    const inserts = sqls.filter((s) => s.startsWith("insert into"));
    expect(inserts).toHaveLength(Object.keys(seed).length);
    expect(sqls.filter((s) => s.includes("information_schema.columns"))).toHaveLength(1);
    expect(sqls).toHaveLength(Object.keys(seed).length + 1);
    await cleanupRun(scope);
  });
});

describe("E1c 实跑返修：行为与返回形状不变", () => {
  it("批量写入与逐行写入读回一样（同一份种子先逐行写、清掉，再批量写进同一个范围；种子给了的列逐列相同）", async () => {
    const scope = "e2e-roundtrips-eq";
    await registerRun(scope);
    const scenario = loadScenario("follow-view");
    // 种子里的编号按范围推导，所以两次都写进同一个范围；读回、清理不看登记状态是否 active（清理可以重复调用）。
    const seed = resolveValues(scenario.seed, { scope, clock: scenario.clock, refs: {} }) as Record<string, Array<Record<string, unknown>>>;
    // 种子没给的列取默认值（随机 id、now() 的时刻），两次不同，不比；其余列（种子给的、scope、produced_by）逐列比，没给值的表必须是空的。
    const given = (t: string) => new Set(["scope", "produced_by", ...(seed[t] ?? []).flatMap((r) => Object.keys(r))]);
    const strip = (tables: Record<string, Array<Record<string, unknown>>>) =>
      Object.fromEntries(Object.entries(tables).map(([t, rows]) => [t, rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => given(t).has(k))))).sort()]));
    await tdb.as("test_worker", async (q) => {
      for (const [table, rows] of Object.entries(seed)) for (const r of rows) await insertRow(q, table, scope, r);
    }, { viewer: "system" });
    const perRow = strip((await readBack(scope)).tables);
    await cleanupRun(scope);
    await tdb.as("test_worker", (q) => insertSeed(q, scope, seed), { viewer: "system" });
    const batched = strip((await readBack(scope)).tables);
    expect(Object.values(batched).flat()).toHaveLength(78);
    expect(batched).toEqual(perRow);
    await cleanupRun(scope);
  });

  it("各行给的列不同：没给的列取默认值（不是 null），与逐行写入省略那一列一样", async () => {
    const scope = "e2e-roundtrips-default";
    await registerRun(scope);
    await tdb.as("test_worker", (q) =>
      insertRows(q, "job_runs", scope, [
        { cycle_id: "c1", job: "x.one", status: "ok", expected: false, details: { a: 1 } },
        { cycle_id: "c2", job: "x.two", status: "ok" },
      ]), { viewer: "system" });
    const rows = (await readBack(scope, { table: "job_runs" })).tables.job_runs ?? [];
    const byJob = Object.fromEntries(rows.map((r) => [r.job, r]));
    expect(byJob["x.one"]).toMatchObject({ expected: false, details: { a: 1 }, produced_by: "fixture" });
    expect(byJob["x.two"]).toMatchObject({ expected: true, details: {}, produced_by: "fixture" });
    await cleanupRun(scope);
  });

  it("报错的先后与逐行写入相同：自带 scope、没有的列、不存在的表、不合格的表名", async () => {
    const scope = "e2e-roundtrips-errors";
    await registerRun(scope);
    const tryIt = (fn: (q: Queryable) => Promise<void>) => tdb.as("test_worker", fn, { viewer: "system", commit: false });
    await expect(tryIt((q) => insertRow(q, "job_runs", scope, { scope: "e2e-x", cycle_id: "c", job: "j", status: "ok" }))).rejects.toThrow("job_runs：场景不能自己写 scope 或 produced_by");
    await expect(tryIt((q) => insertRows(q, "job_runs", scope, [{ cycle_id: "c", job: "j", status: "ok" }, { cycle_id: "d", job: "j", status: "ok", nope: 1 }]))).rejects.toThrow("job_runs 没有列 nope");
    // 前面合格的行先写（数据库的拒绝先报）：第一行状态不合 check，第二行列名不对，报的是数据库的拒绝。
    await expect(tryIt((q) => insertRows(q, "job_runs", scope, [{ cycle_id: "c", job: "j", status: "bogus" }, { cycle_id: "d", job: "j", status: "ok", nope: 1 }]))).rejects.toThrow(/check constraint/);
    await expect(tryIt((q) => insertSeed(q, scope, { job_runs: [{ cycle_id: "c", job: "j", status: "ok", nope: 1 }], no_such_table: [{ a: 1 }] }))).rejects.toThrow("job_runs 没有列 nope");
    await expect(tryIt((q) => insertSeed(q, scope, { no_such_table: [{ a: 1 }] }))).rejects.toThrow("场景要预置的表不存在：no_such_table");
    await expect(tryIt((q) => insertSeed(q, scope, { "Bad-Name": [{ a: 1 }] }))).rejects.toMatchObject({ status: 400, message: "bad-table" });
    await cleanupRun(scope);
  });

  it("按表读回：tables 里只有这一张，行与整读里的这一张相同；不是带 scope 的基表（含 e2e_runs）时 tables 为空", async () => {
    const scope = "e2e-roundtrips-table";
    await registerRun(scope);
    await runScenario({ scope, scenario: "follow-view" });
    const full = await readBack(scope);
    const one = await readBack(scope, { table: "followers" });
    expect(Object.keys(one.tables)).toEqual(["followers"]);
    expect(one.tables.followers).toEqual(full.tables.followers);
    expect({ ...one, tables: undefined }).toEqual({ ...full, tables: undefined });
    for (const t of ["e2e_runs", "no_such_table", "x; drop table followers"]) expect((await readBack(scope, { table: t })).tables).toEqual({});
    expect(Object.keys((await readBack(scope, { table: null })).tables)).toEqual(Object.keys(full.tables));
    await cleanupRun(scope);
  });

  it("清理：一个事务删完并标 cleaned，进度记全；failAfter 先删前 n 张、留在 cleaning，续清后为空", async () => {
    const scope = "e2e-roundtrips-cleanup";
    await registerRun(scope);
    await runScenario({ scope, scenario: "follow-view" });
    await expect(cleanupRun(scope, { failAfter: 2 })).rejects.toMatchObject({ message: "cleanup-interrupted", done: expect.any(Array) });
    const mid = await tdb.as("test_migrator", async (q) => (await q.query<{ status: string; cleanup_progress: string[] }>("select status, cleanup_progress from e2e_runs where scope = $1", [scope])).rows[0]);
    expect(mid?.status).toBe("cleaning");
    expect(mid?.cleanup_progress).toHaveLength(2);
    reset();
    const done = await cleanupRun(scope);
    expect(stats.tx).toBe(2);
    expect(done).toMatchObject({ scope, status: "cleaned" });
    const end = await tdb.as("test_migrator", async (q) => (await q.query<{ status: string; cleanup_progress: string[] }>("select status, cleanup_progress from e2e_runs where scope = $1", [scope])).rows[0]);
    expect(end?.status).toBe("cleaned");
    expect(new Set(end?.cleanup_progress).size).toBe(done.tables);
    expect(end?.cleanup_progress).toHaveLength(done.tables);
    expect(Object.values((await readBack(scope)).tables).every((rows) => rows.length === 0)).toBe(true);
  });
});
