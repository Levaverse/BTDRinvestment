import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { loadScenario } from "./scenario";

// E1b 返修（收尾）：E1b 各线"需要别的线配合"与 E1c 参考实现报的"使用方用例没列全"，统一登在所属的 W 行
// （docs/wiring.md"跨板块接线"表后"E1b 收尾"一段）：消费者、消费者用例两格追加，验收登记的 contracts 引用同一编号。
// 在补之前的 docs/wiring.md 与登记上跑，每一行都报缺（这里列的用例都不在原来的消费者用例里）。
type Link = { id: string; consumers: string[]; consumerCases: string[]; entry: string; proof: string[] };
type Lib = { parseWiring(text: string): { links: Link[] } };
type Case = { id: string; contracts: string[] };

const LIB = "../../../.ai/bin/acceptance-lib.mjs";
let links: Link[];
beforeAll(async () => {
  const lib = (await import(/* @vite-ignore */ LIB)) as Lib;
  links = lib.parseWiring(readFileSync("docs/wiring.md", "utf8")).links;
});
const registry = JSON.parse(readFileSync("e2e/support/required-tests.json", "utf8")) as { cases: Case[] };

const TRADING_ORDER_JOBS = [
  "trading:buy", "trading:timeout-filled", "trading:crash-restart", "trading:duplicate-id", "trading:unknown-halt", "trading:partial", "trading:cap",
  "trading:guards", "trading:stale-evidence", "trading:permissions", "trading:shadow", "trading:trial", "trading:trial-partial", "trading:trial-gate",
  "trading:sell-confirmed", "trading:pool-allocation", "trading:redeem-sell", "trading:lock-wait", "trading:follow-chain", "trading:redeem-guard",
  "trading:sell-denied", "trading:expiry", "trading:two-failures",
];
const ADDED: Record<string, { consumers: string[]; cases: string[]; why: string }> = {
  "W-02": { consumers: ["console"], cases: ["console:manual-sell"], why: "G-g3-03 确认报价" },
  "W-04": {
    consumers: ["trading"],
    cases: ["trading:timeout-filled", "trading:crash-restart", "trading:duplicate-id", "trading:partial", "trading:cap", "trading:guards", "trading:sell-confirmed", "trading:pool-allocation", "trading:lock-wait", "trading:expiry", "trading:paused", "trading:trial", "trading:sell-denied"],
    why: "G-e1c-05 成交、卖出建议、试单结果通知",
  },
  "W-11": { consumers: ["trading"], cases: ["trading:paused", "trading:expiry"], why: "G-e1c-01 执行已确认的卖出" },
  "W-14": { consumers: ["rules"], cases: ["rules:red-flags", "rules:red-flag-ack"], why: "G-g4-05 R4 的 60 个交易日" },
  "W-15": { consumers: ["follow"], cases: ["follow:settlement"], why: "G-g2-07 提现费与可提现" },
  "W-16": { consumers: ["trading"], cases: ["trading:follow-chain"], why: "G-g1-05 buy 步的扫描" },
  "W-19": { consumers: ["console"], cases: ["console:status"], why: "G-e1c-06 失败与中断的任务" },
  "W-20": { consumers: ["trading"], cases: ["trading:follow-chain", "trading:pool-allocation", "trading:lock-wait", "trading:permissions"], why: "G-g1-05、G-g1-02 下单前的扫描回执" },
  "W-21": { consumers: ["trading"], cases: ["trading:sell-denied"], why: "G-g1-03 作废并重问" },
  "W-22": { consumers: ["trading"], cases: TRADING_ORDER_JOBS, why: "G-e1c-05 下单前判暂停" },
  "W-26": { consumers: ["trading"], cases: ["trading:redeem-sell", "trading:redeem-guard", "trading:expiry"], why: "G-e1c-04 冻结快照的版本" },
  "W-33": { consumers: ["trading", "follow"], cases: ["trading:buy", "trading:timeout-filled", "trading:crash-restart", "trading:partial", "trading:sell-confirmed", "follow:settlement"], why: "G-e1c-03、G-g2-06 预留与分成" },
};

describe("E1b 收尾：新出口的使用方用例登在所属的 W 行", () => {
  it.each(Object.entries(ADDED))("%s", (id, want) => {
    const row = links.find((l) => l.id === id);
    expect(row, `${id} 不在接线表里`).toBeDefined();
    for (const m of want.consumers) expect(row?.consumers, `${id} 的消费者缺 ${m}（${want.why}）`).toContain(m);
    const missing = want.cases.filter((c) => !row?.consumerCases.includes(c));
    expect(missing, `${id} 的消费者用例缺这些（${want.why}）`).toEqual([]);
    const unregistered = want.cases.filter((c) => !registry.cases.find((r) => r.id === c)?.contracts.includes(id));
    expect(unregistered, `验收登记里这些用例的 contracts 没引用 ${id}`).toEqual([]);
  });

  it("只追加：提供者、入口、证明用例照旧（W-21 仍由 foundation 提供、证明是 foundation:tables-roundtrip）", () => {
    const w21 = links.find((l) => l.id === "W-21");
    expect(w21?.entry).toBe("`src/lib/contracts/sell-proposal.ts#createProposal`".slice(1, -1));
    expect(w21?.proof).toEqual(["foundation:tables-roundtrip"]);
    expect(w21?.consumers).toEqual(["rules", "console", "trading"]);
  });
});

describe("G-g2-02 follow:lock 的截止依赖真实的 rules.decide（E1b 收尾）", () => {
  it("close 步只跑 rules.decide；任务名一节写明它在同一事务里调用 closeLockOnFirstMet、交付前回 400", () => {
    const close = loadScenario("follow-lock").steps.find((s) => s.name === "close");
    expect(close?.jobs).toEqual(["rules.decide"]);
    const text = readFileSync("docs/wiring.md", "utf8");
    const section = text.slice(text.indexOf("## 任务名"), text.indexOf("## 事实键"));
    const line = section.split("\n").find((l) => l.startsWith("- `follow:lock`"));
    expect(line, "任务名一节缺 follow:lock 的开跑前提").toBeDefined();
    expect(line).toContain("closeLockOnFirstMet");
    expect(line).toContain("jobs-not-delivered:rules.decide");
    expect(links.find((l) => l.id === "W-08")?.consumerCases).toContain("follow:lock");
  });
});
