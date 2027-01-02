import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { dayOf, find, newRun, play, workerMock } from "./scenario-run";

// 锁定场景（e2e/fixtures/scenarios/rules-*.json）在 PGlite 上经同一个调试入口跑，按 e2e/acceptance/rules.spec.ts 的断言核对；浏览器验收由 CI 跑。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => workerMock(() => tdb));
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb?.close());

describe("买入（锁定场景）", () => {
  it("scout-buy：有 V-13 买先锋仓第一笔 10%，上限 3.77；没有就不买", async () => {
    const d = await (await play("rules-scout", "with-v13")).decision("2027-01-05");
    expect(d).toMatchObject({ conclusion: "buy", tier: "scout-1", tranche: 1, produced_by: "rules.decide", rule_version: "rules.v1" });
    expect([Number(d.ratio), Number(d.chase_cap), dayOf(d.valid_until)]).toEqual([0.1, 3.77, "2027-01-19"]);
    for (const key of ["phase1-delivered", "financing-rate", "no-large-low-offering"]) expect(find(d, "scout-1", key)).toMatchObject({ state: "met", ruleRevision: "rules.v1+v13-0001899123-27-000021" });
    const without = await (await play("rules-scout")).decision("2027-01-05");
    expect(without.conclusion).toBe("no-buy");
    expect(find(without, "scout-1", "financing-rate")).toMatchObject({ state: "unmet", basis: "V-13 未完成" });
  }, 60_000);

  it("confirm-buy、upgrade-buy：各 40%；条件齐备各发一封通知", async () => {
    const run = await play("rules-confirm");
    const d = await run.decision("2027-01-05");
    expect(d).toMatchObject({ conclusion: "buy", tier: "confirm" });
    expect([Number(d.ratio), Number(d.chase_cap)]).toEqual([0.4, 3.45]);
    expect((await run.mine("notifications")).map((n) => n.event_key)).toEqual(["rules.tier-ready:confirm:2027-01-05"]);
    expect(await (await play("rules-upgrade")).decision("2027-01-05")).toMatchObject({ conclusion: "buy", tier: "upgrade" });
  }, 60_000);

  it.each([
    ["rules-scout-missing", "scout-1", ["phase1-delivered", "financing-rate", "no-large-low-offering"]],
    ["rules-confirm-missing", "confirm", ["rent-collected", "ai-cloud-margin-2q", "operating-cash-improved", "trend-confirmed"]],
    ["rules-upgrade-missing", "upgrade", ["current-ratio", "share-growth", "cash-runway", "revenue-or-margin", "trend-confirmed"]],
  ])("%s：逐条缺一项或待核实都不买，指出缺哪条", async (scenario, tier, keys) => {
    for (const key of keys) {
      for (const variant of key === "trend-confirmed" ? [key] : [key, `${key}-pending`]) {
        const d = await (await play(scenario, variant)).decision("2027-01-05");
        expect(d.conclusion, variant).toBe("no-buy");
        expect(find(d, tier, key)?.state, variant).toBe(variant.endsWith("-pending") ? "pending" : "unmet");
        expect(find(d, tier, key)?.basis, variant).toBeTruthy();
      }
    }
  }, 120_000);

  it("current-no-buy：2026-12 真实读数不买，逐条有原因", async () => {
    const d = await (await play("rules-current")).decision("2026-12-22");
    expect(d.conclusion).toBe("no-buy");
    for (const [tier, key] of [["scout-1", "phase1-delivered"], ["confirm", "operating-cash-improved"], ["upgrade", "current-ratio"], ["upgrade", "share-growth"]] as const) expect(find(d, tier, key)).toMatchObject({ state: "unmet" });
    for (const key of ["current-ratio", "share-growth"]) expect(find(d, "upgrade", key)?.basis).toContain("0001899123-26-000090");
  }, 60_000);

  it("once-a-day：同一天跑两次只有一条，第二轮 ok", async () => {
    const run = await play("rules-once-a-day");
    expect((await run.jobs("rules.decide")).map((j) => j.status)).toEqual(["ok", "ok"]);
    expect(await run.rows("decisions")).toHaveLength(1);
  }, 60_000);

  it("chase-cap：等于上限可以买，高出 0.01 不买", async () => {
    expect(await (await play("rules-chase-cap")).decision("2027-01-05")).toMatchObject({ conclusion: "buy", tier: "confirm" });
    const over = await (await play("rules-chase-cap-over")).decision("2027-01-05");
    expect(over.conclusion).toBe("no-buy");
    expect(find(over, "confirm", "chase-cap")?.basis).toContain("3.46");
  }, 60_000);

  it("跟投截止：写出第一笔买入决策的同一事务里截止，时刻等于决策写入时间", async () => {
    const run = await newRun("lock");
    await run.scenario("follow-lock", { step: "close" });
    const [d] = await run.mine("decisions");
    const lock = (await run.rows("follow_locks")).find((l) => l.is_current === true);
    expect(lock).toMatchObject({ state: "closed", decision_id: d?.id });
    expect(new Date(String(lock?.closed_at)).toISOString()).toBe("2027-02-02T01:30:00.000Z");
  }, 60_000);
});
