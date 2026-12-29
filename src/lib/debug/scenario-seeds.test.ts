import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { applyVariant, loadScenario, resolveValues, SCENARIO_DIR } from "./scenario";
import { insertRow } from "./seed";

// 每个场景（含每个变体、每一步的种子）都能按迁移建出的真实表结构灌进 PGlite：列名、类型、约束都对得上。
// price_readings 由 prices 自己的迁移建（plan 3.1），这里跳过那张表。每个组合在自己的事务里灌完就回滚。
// 第一轮审查返修时补的常驻检查（改了 follow-payout-verify、jobs-missed 等夹具）。
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());

const SKIP_TABLES = new Set(["price_readings"]);

function combos(): Array<{ label: string; name: string; variant?: string }> {
  const out: Array<{ label: string; name: string; variant?: string }> = [];
  for (const f of readdirSync(SCENARIO_DIR).filter((x) => x.endsWith(".json")).sort()) {
    const name = f.slice(0, -5);
    const s = loadScenario(name);
    out.push({ label: name, name });
    for (const v of Object.keys(s.variants)) out.push({ label: `${name}#${v}`, name, variant: v });
  }
  return out;
}

describe("场景种子灌得进真实表结构", () => {
  const all = combos();
  it("场景数量没有少", () => {
    expect(all.length).toBeGreaterThanOrEqual(281);
  });
  it.each(all.map((c, i) => [c.label, c, i] as const))("%s", async (_label, c, i) => {
    const scope = `e2e-seed-check-${i}`;
    const s = applyVariant(loadScenario(c.name), c.variant);
    const refs: Record<string, string> = {};
    await db.as(
      "test_migrator",
      async (q) => {
        const seeds = [resolveValues(s.seed, { scope, clock: s.clock, refs })];
        for (const step of s.steps) if (step.seed) seeds.push(resolveValues(step.seed, { scope, clock: s.clock, refs, data: s.data }));
        for (const seed of seeds) for (const [table, rows] of Object.entries(seed)) if (!SKIP_TABLES.has(table)) for (const r of rows) await insertRow(q, table, scope, r);
      },
      { commit: false },
    );
  });
});
