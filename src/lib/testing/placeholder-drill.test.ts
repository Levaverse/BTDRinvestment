import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createBootstrapTestDb, type TestDb } from "./pglite";
import { priceReadingsCompatSql } from "./price-readings-compat";

// W-05 到 W-11 的占位演练（E1b G-g7-02、G-g6-10、G-g4-01）：在一次性测试库（PGlite，或 TEST_POSTGRES_URL 指的本机库）里，
// W-05 先装兼容表（src/lib/testing/price-readings-compat.sql，正式表由 prices 的迁移交付），W-06 到 W-11 用地基迁移；
// 每一行都照 docs/wiring.md 的"最小合成输入"经调试入口的同一条路（registerRun → runScenario → 登记的读取入口 → cleanupRun → readBack）走一遍：
// 预置能读回、拒绝的那一半按接线表的"拒绝或清理结果"判、另一个运行的行读不到、清理之后读回为空而另一个运行还在。
// E2 演练把这里的逐行结果抄进记录；prices 交付后以它自己的迁移跑 prices:readings 的双视口验收（锁定证明不变）。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));

const { cleanupRun, readBack, registerRun, runScenario } = await import("@/lib/debug/run");
const { insertRow } = await import("@/lib/debug/seed");
const { applyVariant, loadScenario, resolveValues, SCENARIO_DIR } = await import("@/lib/debug/scenario");
const { latestReading } = await import("@/lib/contracts/price-reading");
const { readComplete } = await import("@/lib/contracts/disclosure");
const { confirmedFacts } = await import("@/lib/contracts/fact");
const { activeDecision } = await import("@/lib/contracts/decision");
const { PositionMismatchError, readPositions } = await import("@/lib/contracts/position");
const { verifiedCommands } = await import("@/lib/contracts/command");
const { openProposal, reminderCandidates } = await import("@/lib/contracts/sell-proposal");
const { decisionsInMonth, latestDecision } = await import("@/lib/contracts/decision");

beforeAll(async () => {
  // E1b 第二轮（l3）G2-g6-01：只装引导迁移再装兼容表；prices 的正式迁移进了 db/migrations 之后，全部迁移的库里已有同名表。
  tdb = await createBootstrapTestDb("test", { extraMigrations: [priceReadingsCompatSql("test")] });
}, 120_000);
afterAll(() => tdb.close());

const worker = <T,>(fn: (q: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { viewer: "system" });
const web = <T,>(fn: (q: Queryable) => Promise<T>) => tdb.as("test_web", fn, { viewer: "system" });
const idOf = async (scope: string, table: string) => String((await readBack(scope)).tables[table]?.[0]?.id ?? "");

type Row = {
  w: string;
  /** 同一个 W 编号有几行时用来区分（运行范围、用例标题）；没给就用 w。 */
  key?: string;
  scenario: string;
  /**
   * E1b 第二轮收尾 G2-g5-05：只灌场景起点的种子、不跑步骤。月报、提醒场景的每一步都点名 notify 的任务，经 runScenario 跑会依赖
   * notify 交付没有（没交付回 400 jobs-not-delivered，交付了就真跑任务）；演练要的只是"种子经登记的入口读得回"，与上游交付状态无关。
   */
  seedOnly?: boolean;
  /** 入口要先知道编号的（W-11 的建议编号）：这张表第一行的 id，在进事务之前经读回取好。 */
  idFrom?: string;
  /** 登记的读取入口：读到了返回 true。 */
  reads: (q: Queryable, scope: string, id: string) => Promise<boolean>;
  /** 接线表"拒绝或清理结果"那一半：在同一个运行里按拒绝条件调用，返回 true 表示照契约拒绝了。 */
  refuses: (q: Queryable, scope: string, id: string) => Promise<boolean>;
  /**
   * E1b 第二轮（l3）G2-g7-02：灌完场景之后、读之前，在同一个运行里再加几行"已存在但不合格"的行（读不全的披露、待核实或作废的事实）。
   * reads 仍要求只读到合格的那些、refuses 点名这些行也读不到：去掉入口里的完整性或确认状态过滤，这一行就变红。
   */
  ineligible?: (q: Queryable, scope: string) => Promise<void>;
};

// G2-g7-02 W-06 的不合格披露：披露头读全但有一份附件没读全、披露头没读全、读全了但没有附件。编号与场景里合格的那份不同。
const W06_INELIGIBLE = { attachmentIncomplete: "0001899123-27-000012", headerIncomplete: "0001899123-27-000013", noDocuments: "0001899123-27-000014" };
const disclosureHead = (accession: string, complete: boolean) => ({
  accession,
  form: "6-K",
  filed_at: "2027-01-05T21:10:00.000Z",
  url: `https://www.sec.gov/Archives/edgar/data/1899123/${accession.replaceAll("-", "")}/synthetic6k.htm`,
  source_hash: "d".repeat(64),
  complete,
  fetched_at: "2027-01-05T21:20:00.000Z",
});
const disclosureDoc = (accession: string, name: string, complete: boolean) => ({ accession, name, content_type: "text/html", bytes: 64, sha256: "e".repeat(64), body: "<p>Synthetic.</p>", complete });
// G2-g7-02 W-07 的不合格事实：场景里已确认的两个键，各加一条另一期间的待核实、作废记录（同键同期间不能重复，用 2026-Q4）。
const W07_INELIGIBLE = [
  { fact_key: "current_ratio", value: "0.90", unit: "ratio", period: "2026-Q4", accession: "0001899123-27-000031", quote: "synthetic pending quote", method: "code+models", status: "pending", reason: "models-disagree" },
  { fact_key: "share_growth_yoy_pct", value: "45", unit: "pct", period: "2026-Q4", accession: "0001899123-27-000031", quote: "synthetic void quote", method: "code+models", status: "void", reason: "quote-missing" },
];

const CLOCK = new Date("2027-01-06T15:05:00.000Z");
const ROWS: Row[] = [
  {
    w: "W-05",
    scenario: "readings",
    reads: async (q, s) => {
      const r = await latestReading(q, s);
      return "tradingDay" in r && r.tradingDay === "2027-01-05" && r.usable && r.producedBy === "fixture";
    },
    // 没有那天以前的读数：无法判断。不可用的读数另在下面单独证明。
    refuses: async (q, s) => {
      const r = await latestReading(q, s, "2026-11-30");
      return "status" in r && r.status === "unavailable" && r.reason === "no-reading";
    },
  },
  {
    w: "W-06",
    scenario: "disclosure-6k",
    ineligible: async (q, s) => {
      await insertRow(q, "disclosures", s, disclosureHead(W06_INELIGIBLE.attachmentIncomplete, true));
      await insertRow(q, "disclosure_documents", s, disclosureDoc(W06_INELIGIBLE.attachmentIncomplete, "synthetic6k.htm", true));
      await insertRow(q, "disclosure_documents", s, disclosureDoc(W06_INELIGIBLE.attachmentIncomplete, "ex99-1.htm", false));
      await insertRow(q, "disclosures", s, disclosureHead(W06_INELIGIBLE.headerIncomplete, false));
      await insertRow(q, "disclosure_documents", s, disclosureDoc(W06_INELIGIBLE.headerIncomplete, "synthetic6k.htm", true));
      await insertRow(q, "disclosures", s, disclosureHead(W06_INELIGIBLE.noDocuments, true));
    },
    reads: async (q, s) => (await readComplete(q, s)).map((d) => d.accession).join() === "0001899123-27-000011",
    // 不存在的编号，以及已存在但没读全的三份（点名读也读不到）。
    refuses: async (q, s) => {
      const named = [W06_INELIGIBLE.attachmentIncomplete, W06_INELIGIBLE.headerIncomplete, W06_INELIGIBLE.noDocuments, "0001899123-27-999999"];
      for (const accession of named) if ((await readComplete(q, s, accession)).length !== 0) return false;
      return true;
    },
  },
  {
    w: "W-07",
    scenario: "facts-tiers",
    ineligible: async (q, s) => {
      for (const f of W07_INELIGIBLE) await insertRow(q, "facts", s, f, "facts.extract");
    },
    // 恰好是场景里已确认的那 10 条：同范围已存在的待核实、作废记录不算进来。
    reads: async (q, s) => {
      const got = await confirmedFacts(q, s);
      return got.length === 10 && got.every((f) => f.status === "confirmed" && f.period === "2026-Q3");
    },
    // 不存在的键；点名那两个键时只返回已确认的那一期，待核实、作废的那一期不返回。
    refuses: async (q, s) => {
      if ((await confirmedFacts(q, s, ["no_such_fact"])).length !== 0) return false;
      const named = await confirmedFacts(q, s, W07_INELIGIBLE.map((f) => f.fact_key));
      return named.length === 2 && named.every((f) => f.period === "2026-Q3" && f.status === "confirmed");
    },
  },
  {
    w: "W-08",
    scenario: "decision-buy",
    reads: async (q, s) => (await activeDecision(q, s, "2027-01-06", "rules.v1"))?.conclusion === "buy",
    // 过期（有效期到 2027-01-19）和规则修订号不符的都不返回。
    refuses: async (q, s) => (await activeDecision(q, s, "2027-01-20", "rules.v1")) === null && (await activeDecision(q, s, "2027-01-06", "rules.v2")) === null,
  },
  {
    w: "W-09",
    scenario: "position-scout",
    reads: async (q, s) => (await readPositions(q, s)).some((p) => p.tier === "scout-1" && Number(p.shares) === 32),
    refuses: async (q, s) => {
      // 成交与订单对不上（这笔成交指向的订单不存在）时抛错：在保存点里加一条，读完撤回。
      await q.query("savepoint drill");
      await insertRow(q, "fills", s, { execution_id: "exec-orphan", order_intent_id: "00000000-0000-4000-8000-00000000dead", client_order_id: "x-1", quantity: "1", price: "3.00", filled_at: "2027-01-05T15:40:00.000Z" });
      try {
        await readPositions(q, s);
        return false;
      } catch (error) {
        return error instanceof PositionMismatchError;
      } finally {
        await q.query("rollback to savepoint drill");
      }
    },
  },
  {
    w: "W-10",
    scenario: "command-verified",
    reads: async (q, s) => (await verifiedCommands(q, s, new Date("2027-01-06T15:05:00.000Z"))).length === 1,
    // 过期（payload.expiresAt 是场景时钟 +5 小时）的不返回。
    refuses: async (q, s) => (await verifiedCommands(q, s, new Date("2027-01-06T20:06:00.000Z"))).length === 0,
  },
  {
    w: "W-11",
    scenario: "sell-proposal",
    idFrom: "sell_proposals",
    reads: async (q, s, id) => {
      const r = await openProposal(q, s, id, CLOCK);
      return "id" in r && r.status === "open";
    },
    // 有效期是场景时钟（2027-01-06T01:30Z）+20 小时：之后返回"已失效"。
    refuses: async (q, s, id) => (await openProposal(q, s, id, new Date("2027-01-07T00:00:00.000Z"))).status === "invalid",
  },
  // E1b 第二轮收尾 G2-g5-05：notify 的月报、提醒经 W-08、W-09、W-11 的新导出读它们的种子（上游 rules、trading 还没交付时也一样）。
  {
    w: "W-08",
    key: "W-08-monthly",
    scenario: "notify-quiet-month",
    seedOnly: true,
    // 别的月份的决策（2 月 1 日）与 1 月的同在一个运行里：按月读不进来。
    ineligible: async (q, s) => {
      await insertRow(q, "decisions", s, { decision_date: "2027-02-01", rule_version: "rules.v1", results: [], condition_states: [], conclusion: "no-buy" }, "rules.decide");
    },
    // 当月三条逐条依据（每条 12 项、都有理由），最近一条是 1 月 29 日的不买。
    reads: async (q, s) => {
      const month = await decisionsInMonth(q, s, "2027-01");
      const last = await latestDecision(q, s, { month: "2027-01" });
      return month.map((d) => d.decisionDate).join() === "2027-01-04,2027-01-15,2027-01-29" && month.every((d) => d.conclusion === "no-buy" && d.results.length === 12) && last?.decisionDate === "2027-01-29";
    },
    refuses: async (q, s) => (await decisionsInMonth(q, s, "2026-12")).length === 0 && (await latestDecision(q, s, { month: "2026-12" })) === null,
  },
  {
    w: "W-09",
    key: "W-09-monthly",
    scenario: "notify-monthly-shares",
    seedOnly: true,
    // 月报的持仓：种子里那一笔成交按档读得到，股数为正。
    reads: async (q, s) => (await readPositions(q, s)).some((p) => Number(p.shares) > 0) && (await decisionsInMonth(q, s, "2027-01")).length === 3,
    refuses: async (q, s) => {
      await q.query("savepoint drill");
      await insertRow(q, "fills", s, { execution_id: "exec-orphan-m", order_intent_id: "00000000-0000-4000-8000-00000000beef", client_order_id: "x-m", quantity: "1", price: "3.00", filled_at: "2027-01-20T15:40:00.000Z" });
      try {
        await readPositions(q, s);
        return false;
      } catch (error) {
        return error instanceof PositionMismatchError;
      } finally {
        await q.query("rollback to savepoint drill");
      }
    },
  },
  {
    w: "W-11",
    key: "W-11-reminders",
    scenario: "notify-reminders",
    seedOnly: true,
    // 已拒绝的、已过有效期的建议与它同在一个运行里：都不是提醒候选。
    ineligible: async (q, s) => {
      await insertRow(q, "sell_proposals", s, { source: "rules", tier: "scout-1", shares: "10", reason: "合成：已拒绝", reason_key: "drill-rejected", valid_until: "2027-03-01T21:00:00.000Z", status: "rejected" }, "rules.decide");
      await insertRow(q, "sell_proposals", s, { source: "rules", tier: "confirm", shares: "10", reason: "合成：已过期", reason_key: "drill-expired", valid_until: "2027-01-05T21:00:00.000Z", status: "open" }, "rules.decide");
    },
    // 1 月 6 日：恰好一条候选，带创建时间、有效期，没有暂缓。
    reads: async (q, s) => {
      const c = await reminderCandidates(q, s, new Date("2027-01-06T14:00:00.000Z"));
      return c.length === 1 && c[0]?.status === "open" && c[0]?.createdAt === "2027-01-05T14:00:00.000Z" && c[0]?.validUntil === "2027-03-01T21:00:00.000Z" && c[0]?.paused === false;
    },
    // 有效期过后没有候选。
    refuses: async (q, s) => (await reminderCandidates(q, s, new Date("2027-03-02T00:00:00.000Z"))).length === 0,
  },
  {
    w: "W-11",
    key: "W-11-later",
    scenario: "notify-reminders-later",
    seedOnly: true,
    // 点过"稍后"：暂缓截止（1 月 12 日 14:00）之前是候选但标着暂缓。
    reads: async (q, s) => {
      const c = await reminderCandidates(q, s, new Date("2027-01-11T14:00:00.000Z"));
      return c.length === 1 && c[0]?.status === "later" && c[0]?.remindAfter === "2027-01-12T14:00:00.000Z" && c[0]?.paused === true;
    },
    // 暂缓截止之后不再标暂缓（7 天后恢复提醒）。
    refuses: async (q, s) => {
      const c = await reminderCandidates(q, s, new Date("2027-01-12T14:00:01.000Z"));
      return c.length === 1 && c[0]?.paused === false;
    },
  },
];

/** 只灌场景起点的种子（seedOnly 的行）：与调试入口同一套编号推导和 insertRow。 */
async function seedOnly(scope: string, name: string): Promise<void> {
  const s = loadScenario(name);
  const seed = resolveValues(s.seed, { scope, clock: s.clock, refs: {}, data: s.data });
  await worker(async (q) => {
    for (const [table, rows] of Object.entries(seed)) for (const r of rows) await insertRow(q, table, scope, r);
  });
}

describe("W-05 到 W-11 占位演练：预置、读取、拒绝、隔离、清理", () => {
  it.each(ROWS.map((r) => [r.key ?? r.w, r] as const))("%s", async (w, row) => {
    const a = `e2e-drill-${w.toLowerCase()}-a`;
    const b = `e2e-drill-${w.toLowerCase()}-b`;
    for (const s of [a, b]) {
      await registerRun(s);
      if (row.seedOnly) await seedOnly(s, row.scenario);
      else await runScenario({ scope: s, scenario: row.scenario });
      if (row.ineligible) await worker((q) => (row.ineligible as NonNullable<Row["ineligible"]>)(q, s));
    }
    const idA = row.idFrom ? await idOf(a, row.idFrom) : "";
    const idB = row.idFrom ? await idOf(b, row.idFrom) : "";
    expect(await worker((q) => row.reads(q, a, idA)), `${w} 预置后经登记的入口读回`).toBe(true);
    expect(await worker((q) => row.refuses(q, a, idA)), `${w} 拒绝的那一半`).toBe(true);
    // 编号按运行范围推导：同一个场景在两个运行里的编号不同，拿 a 的编号去 b 里读不到。
    if (row.idFrom) expect(await worker((q) => row.reads(q, b, idA))).toBe(false);
    // 另一个运行的行读不到：清掉 a 之后，a 读不到，b 照样读得到。
    expect(await cleanupRun(a)).toMatchObject({ status: "cleaned" });
    const back = await readBack(a);
    expect(back.status).toBe("cleaned");
    expect(Object.entries(back.tables).filter(([, rows]) => rows.length > 0).map(([t]) => t)).toEqual([]);
    expect(await worker((q) => row.reads(q, a, idA))).toBe(false);
    expect(await worker((q) => row.reads(q, b, idB)), `${w} 清理 a 之后 b 还在`).toBe(true);
    await cleanupRun(b);
    expect(Object.values((await readBack(b)).tables).every((rows) => rows.length === 0)).toBe(true);
  });
});

describe("G-g6-10 W-05 占位读回的拒绝一半与读回里的行情表", () => {
  it("G-g6-10 不可用的读数返回无法判断；网页角色读得到同范围的可用读数；别的运行的不返回", async () => {
    const s = "e2e-drill-w05-unusable";
    const other = "e2e-drill-w05-usable";
    await registerRun(s);
    await registerRun(other);
    await worker((q) => insertRow(q, "price_readings", s, { trading_day: "2027-01-05", usable: false, reason: "sources-apart" }));
    await worker((q) => insertRow(q, "price_readings", other, { trading_day: "2027-01-06", usable: true, close_primary: "3.20", close_secondary: "3.20", source_primary: "tiingo", source_secondary: "alpaca" }));
    expect(await worker((q) => latestReading(q, s))).toEqual({ status: "unavailable", reason: "reading-not-usable" });
    expect(await web((q) => latestReading(q, other))).toMatchObject({ tradingDay: "2027-01-06", closePrimary: "3.20", usable: true });
    // 读回把兼容表一并列出，trading_day 是业务日字符串；清理一并删掉。
    expect((await readBack(other)).tables.price_readings?.[0]).toMatchObject({ trading_day: "2027-01-06", produced_by: "fixture" });
    await cleanupRun(s);
    await cleanupRun(other);
    expect((await readBack(other)).tables.price_readings).toEqual([]);
  });
  it("G-g6-10 没装兼容表、也没有 prices 迁移的库：返回 price-readings-missing（对照）", async () => {
    // G2-g6-01：缺表对照只装引导迁移；prices 交付后全部迁移的库里有正式表，读不到 price-readings-missing。
    const bare = await createBootstrapTestDb("test");
    try {
      expect(await bare.as("test_worker", (q) => latestReading(q, "e2e-drill-bare"))).toEqual({ status: "unavailable", reason: "price-readings-missing" });
    } finally {
      await bare.close();
    }
  });
});

describe("G-g4-01 兼容表的权限与 S-04 同一口径", () => {
  it("G-g4-01 测试角色对 e2e- 行可读写可删；live 行网页只能读、后台不能删；不合规的范围被拒", async () => {
    const r = await tdb.as("test_web", async (q) => {
      const out: string[] = [];
      const probe = async (label: string, sql: string, params: unknown[]) => {
        await q.query("savepoint p");
        try {
          const res = await q.query(sql, params);
          out.push(`${label}:${res.rowCount ?? 0}`);
          await q.query("release savepoint p");
        } catch {
          out.push(`${label}:rejected`);
          await q.query("rollback to savepoint p");
        }
      };
      await probe("web-insert-e2e", "insert into price_readings (scope, produced_by, trading_day) values ('e2e-drill-perm', 'fixture', '2027-01-05')", []);
      await probe("web-delete-e2e", "delete from price_readings where scope = 'e2e-drill-perm'", []);
      await probe("web-insert-live", "insert into price_readings (scope, produced_by, trading_day) values ('live', 'fixture', '2027-01-05')", []);
      await probe("web-insert-bad-scope", "insert into price_readings (scope, produced_by, trading_day) values ('other', 'fixture', '2027-01-05')", []);
      return out;
    });
    expect(r).toEqual(["web-insert-e2e:1", "web-delete-e2e:1", "web-insert-live:rejected", "web-insert-bad-scope:rejected"]);
    await tdb.as("test_migrator", (q) => q.query("insert into price_readings (scope, produced_by, trading_day) values ('live', 'prices.daily', '2027-01-05')"));
    const live = await tdb.as("test_worker", async (q) => {
      const del = await q.query("delete from price_readings where scope = 'live'");
      return del.rowCount ?? 0;
    });
    expect(live).toBe(0);
    expect(await tdb.as("test_web", async (q) => (await q.query("select 1 from price_readings where scope = 'live'")).rows.length)).toBe(1);
    await tdb.as("test_migrator", (q) => q.query("delete from price_readings where scope = 'live'"));
  });
  it("G-g4-01 已有 price_readings（prices 的正式表或装过一次）时兼容表拒绝再装；不给生产范围", async () => {
    await expect(tdb.pg.exec(`begin; set local role test_migrator; set local search_path to ${tdb.schema}, pg_catalog;\n${priceReadingsCompatSql("test")}\ncommit;`)).rejects.toThrow(/price_readings 已存在/);
    await tdb.pg.exec("rollback");
    expect(() => priceReadingsCompatSql("prod" as "test")).toThrow(/test 或 preview/);
  });
});

describe("G-g4-01 预置了 price_readings 的场景（含每个变体、每一步）都灌得进兼容表", () => {
  const combos: Array<[string, string | undefined]> = [];
  for (const f of readdirSync(SCENARIO_DIR).filter((x) => x.endsWith(".json")).sort()) {
    const name = f.slice(0, -5);
    const s = loadScenario(name);
    for (const v of [undefined, ...Object.keys(s.variants)]) {
      const applied = applyVariant(s, v);
      if (applied.seed.price_readings?.length || applied.steps.some((st) => st.seed?.price_readings?.length)) combos.push([name, v]);
    }
  }
  it("场景数量没有少", () => {
    expect(combos.length).toBeGreaterThanOrEqual(60);
  });
  it.each(combos.map(([n, v], i) => [v ? `${n}#${v}` : n, n, v, i] as const))("%s", async (_label, name, variant, i) => {
    const scope = `e2e-w05-seed-${i}`;
    const s = applyVariant(loadScenario(name), variant);
    const refs: Record<string, string> = {};
    await tdb.as(
      "test_worker",
      async (q) => {
        const seeds = [resolveValues(s.seed, { scope, clock: s.clock, refs })];
        for (const step of s.steps) if (step.seed) seeds.push(resolveValues(step.seed, { scope, clock: s.clock, refs, data: s.data }));
        for (const seed of seeds) for (const r of seed.price_readings ?? []) await insertRow(q, "price_readings", scope, r);
      },
      { commit: false, viewer: "system" },
    );
  });
});
