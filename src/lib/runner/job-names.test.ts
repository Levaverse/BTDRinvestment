import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applyVariant, loadScenario, SCENARIO_DIR } from "@/lib/debug/scenario";
import { allJobs } from "./registry";

// 锁定场景点名的任务都有着落（E1b G-g1-07、G-g1-05）：要么已在 allJobs() 里（地基的样板任务），
// 要么列在 docs/wiring.md"任务名"一节的表里、板块与名字前缀一致，由那个板块的 jobs.ts 交付。
// 没交付之前，调试入口按"场景点名的任务还没交付时"先拒绝（400 jobs-not-delivered），不灌种子。
function wiringJobs(): Map<string, string> {
  const text = readFileSync("docs/wiring.md", "utf8");
  const start = text.indexOf("## 任务名");
  const section = text.slice(start, text.indexOf("\n## ", start + 1));
  const out = new Map<string, string>();
  for (const m of section.matchAll(/^\| `([a-z]+)` \| `([a-z]+\.[a-z0-9-]+)` \|/gm)) out.set(m[2] as string, m[1] as string);
  return out;
}

function scenarioJobs(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const f of readdirSync(SCENARIO_DIR).filter((x) => x.endsWith(".json")).sort()) {
    const name = f.slice(0, -5);
    const s = loadScenario(name);
    for (const v of [undefined, ...Object.keys(s.variants)]) {
      for (const step of applyVariant(s, v).steps) for (const job of step.jobs ?? []) out.set(job, (out.get(job) ?? new Set()).add(name));
    }
  }
  return out;
}

describe("场景点名的任务都有着落", () => {
  it("G-g1-07 每个任务要么已登记，要么在任务名表里且板块一致", () => {
    const registered = new Set(allJobs().map((j) => j.name));
    const table = wiringJobs();
    expect(table.size).toBeGreaterThanOrEqual(24);
    const orphans: string[] = [];
    for (const [job, scenarios] of scenarioJobs()) {
      if (registered.has(job)) continue;
      const owner = table.get(job);
      if (!owner) orphans.push(`${job}（${[...scenarios].slice(0, 3).join("、")}）：任务名表里没有`);
      else if (!job.startsWith(`${owner}.`)) orphans.push(`${job}：任务名表写的板块是 ${owner}`);
    }
    expect(orphans).toEqual([]);
  });
  it("G-g1-07 两条链路场景点名的上游任务，在任务名一节的开跑前提里逐个写明", () => {
    const text = readFileSync("docs/wiring.md", "utf8");
    const note = text.slice(text.indexOf("**场景点名的任务还没交付时**"));
    for (const [scenario, label] of [["trading-full-chain", "`trading:full-chain`："], ["trading-follow-chain", "`trading:follow-chain`："]] as const) {
      const line = note.split("\n").find((l) => l.includes(label)) ?? "";
      const s = loadScenario(scenario);
      for (const job of new Set(s.steps.flatMap((st) => st.jobs ?? []))) expect(line, `${scenario} ${job}`).toContain(`\`${job}\``);
    }
  });
});
