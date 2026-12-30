import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { applyVariant, loadScenario, SCENARIO_DIR } from "./scenario";

// W-05 的开跑前提（E1b G-g2-01、G-g4-05、G-g1-05、G-g1-01、G-g1-07）：预置了 price_readings 的场景在 prices 的迁移建表之前
// 灌种就返回 400（"场景要预置的表不存在"），用这些场景的锁定用例都要经 W-05 登记这个前提：接线表 W-05 的消费者用例列出它、
// 验收登记的 contracts 引用 W-05（两边互指，required-tests.mjs check 的 contract-mismatch），契约矩阵才看得见。
// 用例用了哪些场景：test 块里出现的、等于某个场景文件名的字符串（辅助函数的场景名也写在块里，如 eachMissing(run, "rules-scout-missing")）。
type Tok = { type: string; value: string };
type Block = { id: string | null; startTok: number; endTok: number };
type Lib = { parseWiring(text: string): { links: Array<{ id: string; consumerCases: string[]; cells: string[] }> }; testBlocks(text: string): { blocks: Block[]; tokens: Tok[] } };
type Case = { id: string; module: string; contracts: string[] };

const LIB = "../../../.ai/bin/acceptance-lib.mjs";
let lib: Lib;
beforeAll(async () => {
  lib = (await import(/* @vite-ignore */ LIB)) as Lib;
});
const registry = JSON.parse(readFileSync("e2e/support/required-tests.json", "utf8")) as { cases: Case[] };
const NAMES = new Set(readdirSync(SCENARIO_DIR).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)));

/** 这个场景（含每个变体、每一步的种子）有没有预置 price_readings。 */
function seedsReadings(name: string): boolean {
  const s = loadScenario(name);
  return [undefined, ...Object.keys(s.variants)].some((v) => {
    const a = applyVariant(s, v);
    return (a.seed.price_readings?.length ?? 0) > 0 || a.steps.some((st) => (st.seed?.price_readings?.length ?? 0) > 0);
  });
}

function scenariosByCase(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const f of readdirSync("e2e/acceptance").filter((x) => x.endsWith(".spec.ts"))) {
    const { blocks, tokens } = lib.testBlocks(readFileSync(`e2e/acceptance/${f}`, "utf8"));
    for (const b of blocks) {
      if (!b.id) continue;
      const found = new Set<string>();
      for (let k = b.startTok; k <= b.endTok; k++) {
        const t = tokens[k];
        if (t && (t.type === "str" || t.type === "tpl") && NAMES.has(t.value)) found.add(t.value);
      }
      out.set(b.id, [...found]);
    }
  }
  return out;
}

describe("预置 price_readings 的锁定用例都经 W-05 登记开跑前提", () => {
  it("G-g2-01、G-g4-05、G-g1-05 每条这样的用例：W-05 的消费者用例列出它，登记的 contracts 引用 W-05", () => {
    const w05 = lib.parseWiring(readFileSync("docs/wiring.md", "utf8")).links.find((l) => l.id === "W-05");
    const byCase = scenariosByCase();
    const missing: string[] = [];
    let seeding = 0;
    for (const c of registry.cases) {
      if (!(byCase.get(c.id) ?? []).some(seedsReadings)) continue;
      seeding += 1;
      if (!c.contracts.includes("W-05")) missing.push(`${c.id}：contracts 没有 W-05`);
      if (!w05?.consumerCases.includes(c.id)) missing.push(`${c.id}：W-05 的消费者用例没列它`);
    }
    // rules 16 条、trading:follow-chain、follow 14 条（审计 G-g2-01 列的 14 条，含原有的 follow:approved-view）、rules:red-flags 与 red-flag-ack。
    expect(seeding).toBeGreaterThanOrEqual(33);
    expect(missing).toEqual([]);
  });
  it("W-05 的说明写明开跑前提、兼容表与演练、不预置行情的三条消费者走哪条接线", () => {
    const text = readFileSync("docs/wiring.md", "utf8");
    const note = text.slice(text.indexOf("**W-05 的开跑前提**"), text.indexOf("## 服务端契约"));
    expect(note.length).toBeGreaterThan(200);
    for (const needle of ["场景要预置的表不存在", "price-readings-compat.sql", "scripts/w05-compat.mjs", "placeholder-drill.test.ts", "trading:guards", "W-02", "W-15", "W-08", "trading:full-chain", "prices.daily", "console:status"]) {
      expect(note, needle).toContain(needle);
    }
  });
});

describe("G-g1-01 trading:guards 不读 W-05：盘中价差与偏离走 W-02、W-15，日线输入经 W-08 的预置决策", () => {
  it("全部变体都没有预置 price_readings；每个变体都有带防追高上限的买入决策，行情和交易所的 Mock 都在", () => {
    const s = loadScenario("trading-guards");
    for (const v of [undefined, ...Object.keys(s.variants)]) {
      const a = applyVariant(s, v);
      expect(a.seed.price_readings ?? [], String(v)).toEqual([]);
      expect(a.steps.every((st) => !st.seed?.price_readings), String(v)).toBe(true);
      const d = a.seed.decisions?.[0] as Record<string, unknown> | undefined;
      expect(d?.conclusion, String(v)).toBe("buy");
      expect(Number(d?.chase_cap), String(v)).toBeGreaterThan(0);
      expect(Object.keys(a.mocks), String(v)).toEqual(expect.arrayContaining(["market", "exchange"]));
    }
  });
});
