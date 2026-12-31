import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseBalances, parseDepositConfig, withdrawReadiness } from "@/lib/adapters/exchange/parse";
import { confirmPriceFloor, latestConfirmQuote } from "@/lib/contracts/confirm-quote";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { applyVariant, loadScenario, resolveValues, SCENARIO_DIR, type Scenario } from "./scenario";
import { insertRow } from "./seed";

// E1b 返修（收尾）：l1 报告"需要别的线配合"里归场景的两条（docs/stage0-fixes/e1b-l1.md），收尾补在夹具里。
// 先在补之前的夹具上跑过：G-g2-07 的三条和 G-g3-03 都失败（没写 withdrawEnable、没有 not-withdrawable 这一步、console-sell 没有确认报价）。
type Row = Record<string, unknown>;
const GETALL = "GET /sapi/v1/capital/config/getall";
const FUNDING = "POST /sapi/v1/asset/get-funding-asset";
const names = () => readdirSync(SCENARIO_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();

/** 场景起点和各步里交易所 Mock 的 networkList（每条链一项），带出处。 */
function networkLists(s: Scenario): Array<{ where: string; nets: Row[] }> {
  const out: Array<{ where: string; nets: Row[] }> = [];
  const pick = (where: string, mocks: unknown) => {
    const ex = (mocks as Record<string, Record<string, { body?: unknown }>> | undefined)?.exchange;
    const body = ex?.[GETALL]?.body;
    if (Array.isArray(body)) for (const coin of body as Row[]) if (Array.isArray(coin.networkList)) out.push({ where, nets: coin.networkList as Row[] });
  };
  pick(`${s.name}（起点）`, s.mocks);
  for (const step of s.steps) pick(`${s.name}#${step.name}`, step.mocks);
  return out;
}
const stepMocks = (s: Scenario, step: string) => {
  const found = s.steps.find((t) => t.name === step);
  expect(found, `${s.name} 没有步骤 ${step}`).toBeDefined();
  return (found?.mocks as Record<string, Record<string, { body?: unknown }>>).exchange ?? {};
};

describe("G-g2-07 交割与可提现分别覆盖（发起人照推荐）", () => {
  it("凡是写了交易所 networkList 的场景（含变体），每条链都明确写 withdrawEnable（布尔）", () => {
    const missing: string[] = [];
    let seen = 0;
    for (const name of names()) {
      const base = loadScenario(name);
      for (const s of [base, ...Object.keys(base.variants).map((v) => applyVariant(base, v))]) {
        for (const { where, nets } of networkLists(s)) {
          for (const n of nets) {
            seen++;
            if (typeof n.withdrawEnable !== "boolean") missing.push(`${where} ${String(n.network)}`);
          }
        }
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  it("follow-payout-sheet：unsettled 只是没交割、not-withdrawable 只是不能提现、settled 两个都满足（应付 619.00 + 提现费 1.00）", () => {
    const s = loadScenario("follow-payout-sheet");
    const readiness = (step: string) => {
      const ex = stepMocks(s, step);
      const network = parseDepositConfig(ex[GETALL]?.body).find((n) => n.network === "BASE");
      return withdrawReadiness({ balances: parseBalances(ex[FUNDING]?.body), network, amount: "619.00" });
    };
    expect(readiness("unsettled")).toMatchObject({ ready: false, reason: "not-settled" });
    expect(readiness("not-withdrawable")).toMatchObject({ ready: false, reason: "not-withdrawable" });
    expect(readiness("settled")).toMatchObject({ ready: true });
    // 反例这一步余额已经够了：只看余额的实现会在这里生成付款单。
    expect(parseBalances(stepMocks(s, "not-withdrawable")[FUNDING]?.body).usdcFree).toBe("5000.00");
    const order = s.steps.map((t) => t.name);
    expect(order.indexOf("not-withdrawable")).toBeGreaterThan(order.indexOf("unsettled"));
    expect(order.indexOf("not-withdrawable")).toBeLessThan(order.indexOf("settled"));
  });
});

describe("G-g3-03 console-sell 的合成确认报价（发起人照推荐：runner 保存、网页只读、按运行范围隔离）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  async function seed(scope: string, clock: string) {
    const s = loadScenario("console-sell");
    const rows = resolveValues(s.seed, { scope, clock, refs: {}, data: s.data }) as Record<string, Row[]>;
    await db.as("test_migrator", async (q) => {
      for (const [table, list] of Object.entries(rows)) for (const r of list) await insertRow(q, table, scope, r);
    });
  }

  it("灌种后经 latestConfirmQuote 读到 3.00、价格下限 2.94，与预置建议的价格下限一致；超过 120 秒、别的运行都读不到", async () => {
    const clock = "2027-01-12T15:00:00.000Z";
    const now = new Date(clock);
    await seed("e2e-wrap-quote-a", clock);
    const q = await db.as("test_web", (x) => latestConfirmQuote(x, "e2e-wrap-quote-a", now));
    expect(q).toMatchObject({ price: "3.00", priceFloor: "2.94", capturedAt: clock, producedBy: "fixture" });
    expect(confirmPriceFloor("3.00")).toBe("2.94");
    const floors = (loadScenario("console-sell").seed.sell_proposals ?? []).map((p) => p.price_floor);
    expect(floors.length).toBeGreaterThan(0);
    for (const f of floors) expect(f).toBe("2.94");
    expect(await db.as("test_web", (x) => latestConfirmQuote(x, "e2e-wrap-quote-a", new Date(now.getTime() + 121_000)))).toEqual({ status: "unavailable", reason: "quote-stale" });
    expect(await db.as("test_web", (x) => latestConfirmQuote(x, "e2e-wrap-quote-b", now))).toEqual({ status: "unavailable", reason: "no-confirm-quote" });
  });
});
