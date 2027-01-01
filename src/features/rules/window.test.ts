import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { dayOf, find, play, workerMock } from "./scenario-run";

// 锁定场景（e2e/fixtures/scenarios/rules-*.json）在 PGlite 上经同一个调试入口跑，按 e2e/acceptance/rules.spec.ts 的断言核对；浏览器验收由 CI 跑。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => workerMock(() => tdb));
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb?.close());

describe("时间窗口与回放（锁定场景）", () => {
  it("scout-second：满 28 天起 10 个交易日内买；期间的否决都不买", async () => {
    const normal = await play("rules-scout-second", "normal");
    expect((await normal.decision("2027-02-01")).conclusion).toBe("no-buy");
    expect(await normal.decision("2027-02-02")).toMatchObject({ conclusion: "buy", tier: "scout-2", tranche: 2 });
    expect(await normal.decision("2027-02-16")).toMatchObject({ conclusion: "buy", tier: "scout-2" });
    expect((await normal.decision("2027-02-17")).conclusion).toBe("no-buy");
    for (const variant of ["red-flag", "offering", "terms-withdrawn"]) expect((await (await play("rules-scout-second", variant)).decision("2027-02-02")).conclusion, variant).toBe("no-buy");
    for (const [variant, key, accession] of [["offering-after-fill", "no-large-low-offering", "0001899123-27-000035"], ["terms-withdrawn-after-fill", "terms-unchanged", "0001899123-27-000036"]] as const) {
      const d = await (await play("rules-scout-second", variant)).decision("2027-02-02");
      expect(d.conclusion, variant).toBe("no-buy");
      expect(find(d, "scout-2", key), variant).toMatchObject({ state: "unmet", basis: expect.stringContaining(accession) });
    }
    expect((await (await play("rules-scout-second-cap")).decision("2027-02-02")).conclusion).toBe("no-buy");
  }, 120_000);

  it("window：第 10 个交易日仍可买，第 11 个不买；中断后重新满足开新一轮；新决策让旧的买入决策失效", async () => {
    const run = await play("rules-window");
    const seen = [];
    for (const d of ["2027-01-05", "2027-01-19", "2027-01-20", "2027-01-21", "2027-01-22"]) seen.push((await run.decision(d)).conclusion);
    expect(seen).toEqual(["buy", "buy", "no-buy", "no-buy", "buy"]);
    const rounds = (await run.mine("buy_rounds")).filter((b) => b.tier === "confirm");
    // 01-20 过期；01-21 条件明确不满足，中断依据记在这一档最近的（已过期的）一轮上，记成作废（第 7 轮审查 F3）。
    expect(rounds.map((b) => [dayOf(b.opened_on), b.status]).sort()).toEqual([["2027-01-05", "void"], ["2027-01-22", "open"]]);
    expect(dayOf((await run.decision("2027-01-05")).valid_until)).toBe("2027-01-19");
  }, 60_000);

  it("tier-gap：上一档最后一次成交不满 28 天不买下一档", async () => {
    const run = await play("rules-tier-gap");
    const early = await run.decision("2027-01-25");
    expect(early.conclusion).toBe("no-buy");
    expect(find(early, "confirm", "tier-gap")?.basis).toContain("2027-02-02");
    expect(await run.decision("2027-02-02")).toMatchObject({ conclusion: "buy", tier: "confirm" });
  }, 60_000);

  it("expiry：2030-01-01 之后不买，卖出建议照常", async () => {
    const run = await play("rules-expiry");
    expect((await run.decision("2030-01-02")).conclusion).not.toBe("buy");
    expect((await run.mine("sell_proposals")).filter((p) => p.tier === "scout-1")).toHaveLength(1);
    const ready = await (await play("rules-expiry-ready")).decision("2030-01-02");
    expect([ready.conclusion, ready.red_flags]).toEqual(["no-buy", []]);
    const before = await (await play("rules-expiry-ready", "before-expiry")).decision("2029-12-28");
    expect(before).toMatchObject({ conclusion: "buy", tier: "scout-1", red_flags: [] });
  }, 60_000);

  it("replay：触发日随输入移动，不提前用后来公布的事实；两次一致，不写决策", async () => {
    for (const [scenario, first] of [["rules-replay", "2027-01-11"], ["rules-replay-late-trend", "2027-01-19"], ["rules-replay-late-fact", "2027-01-25"]] as const) {
      const run = await play(scenario);
      const jobs = await run.jobs("rules.replay");
      expect(jobs.map((j) => j.status), scenario).toEqual(["ok", "ok"]);
      const [a, b] = jobs.map((j) => (j.details as { triggers: Array<{ date: string; tier: string }> }).triggers);
      expect(a?.map((t) => [t.date, t.tier]), scenario).toEqual([[first, "confirm"]]);
      expect(b).toEqual(a);
      expect(await run.rows("decisions")).toEqual([]);
    }
  }, 120_000);
});
