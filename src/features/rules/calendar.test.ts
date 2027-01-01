import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RuleFact } from "@/lib/contracts/fact";
import type { Position } from "@/lib/contracts/position";
import { loadRules } from "@/lib/policy/rules";
import { nextTrading, previousTrading, shiftTrading, tradingOn } from "./calendar";
import { evaluateTier, scoutSecondWindow } from "./conditions";
import { decisionDay, isDue } from "./decide";
import { decideDay } from "./engine";
import { FactBook } from "./facts-book";
import { completedWeeks, sellReasons, weekEnd } from "./sell";

// 第 5 轮审查 F1、F2：rules 查交易日历统一走 calendar.ts，日历覆盖不到时返回"不可用"，只拦依赖它的那一项，不抛错。
const V13 = { completedOn: "2027-01-05", accession: "0001899123-27-000001", fieldNote: "合成" };
const rules = loadRules({ v13: V13 });
const fact = (key: string, value: string, filedAt: string, accession = "0001899123-27-000009", status: RuleFact["status"] = "confirmed"): RuleFact =>
  ({ key, value, status, period: "2025-Q4", accession, filedAt }) as RuleFact;
const scoutFacts = (filedAt: string) => [fact("phase1_delivered", "true", filedAt), fact("financing_effective_rate_pct", "8.5", filedAt), fact("large_low_offering", "false", filedAt)];
const position = (over: Partial<Position>): Position => ({ scope: "e2e-x", tier: "confirm", shares: "10", cost: "30", boughtOn: "2030-12-20", lastBoughtOn: "2030-12-20", conditionsAtBuy: [], ...over });
const unavailable = { status: "unavailable" as const, reason: "没有读数" };

describe("统一查询：日历覆盖不到返回不可用", () => {
  it("早于起点、晚于终点、途中越界都为 null；日历里照常；写法不对照旧抛错", () => {
    expect([tradingOn("2025-12-31"), tradingOn("2031-01-02"), tradingOn("2027-01-05"), tradingOn("2027-01-09")]).toEqual([null, null, true, false]);
    expect([previousTrading("2026-01-02"), nextTrading("2030-12-31"), shiftTrading("2030-12-24", 9), nextTrading("2027-01-08")]).toEqual([null, null, null, "2027-01-11"]);
    expect(() => tradingOn("2027/01/05")).toThrow("YYYY-MM-DD");
  });

  it("本目录只有 calendar.ts 直接用地基里会因日历不足抛错的查询", () => {
    const dir = join(process.cwd(), "src/features/rules");
    const throwing = /\b(tradingDay|isTradingDay|addTradingDays|nextTradingDay|previousTradingDay|tradingDaysBetween|orderWindow|inOrderWindow)\b/;
    const offenders = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "calendar.ts")
      .filter((f) => [...readFileSync(join(dir, f), "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*"@\/lib\/calendar"/g)].some((m) => throwing.test(m[1] ?? "")));
    expect(offenders).toEqual([]);
  });
});

describe("F1：防追高基准早于日历", () => {
  it("审查复现：先锋仓事件 2025-12-30 公布，基准不可用，只拦先锋仓（防追高），不抛错", async () => {
    const day = "2027-01-05";
    const out = await decideDay({
      rules, day, book: new FactBook(scoutFacts("2025-12-30T13:00:00Z"), new Date(`${day}T23:00:00Z`)), reading: unavailable,
      positions: [], flags: [], flagHistory: [], rounds: new Map(), broken: new Set(), closeOn: async () => "1",
    });
    expect(out.candidate).toBeNull();
    expect(out.gates).toContainEqual(expect.objectContaining({ tier: "scout-1", key: "chase-cap", basis: expect.stringContaining("算不出") }));
    expect(out.rounds.find((r) => r.tier === "scout-1")).toMatchObject({ status: "open", eventClose: null });
  });
});

describe("F2：周收盘日跨到日历外", () => {
  it("2030-12-30 那周定不下来：周线证据缺失，不抛错；日历起点之前的周到此为止", () => {
    expect(weekEnd("2030-12-30")).toBeNull();
    expect(completedWeeks("2030-12-20", "2030-12-30")).toBeNull();
    expect(weekEnd("2026-01-01")).toEqual({ end: "2026-01-02" });
    expect(completedWeeks("2025-12-01", "2026-01-09")).toEqual(["2026-01-09", "2026-01-02"]);
  });

  it("审查复现：红线卖出理由照常生成；基本面理由也照常；周线理由不提", async () => {
    const day = "2030-12-30";
    const book = new FactBook([fact("current_ratio", "0.5", "2030-12-01T13:00:00Z")], new Date(`${day}T23:00:00Z`));
    let weeklyReads = 0;
    const input = { rules, day, book, reading: unavailable, positions: [], flags: [{ code: "R2" as const, basis: "demo", reason: "red flag", events: [] }], readingOn: async () => ((weeklyReads += 1), unavailable) };
    expect((await sellReasons(input, position({})))[0]?.id).toBe("R2:demo");
    const upgrade = await sellReasons(input, position({ tier: "upgrade", conditionsAtBuy: ["current-ratio"] }));
    expect(upgrade.map((r) => r.id)).toEqual(["R2:demo", "condition:current-ratio:0001899123-27-000009"]);
    expect(weeklyReads).toBe(0);
  });
});

describe("其他调用点：日历覆盖不到只拦依赖它的那一项", () => {
  it("先锋仓第二笔窗口越出日历：窗口为 null，条件按无法判断", () => {
    expect(scoutSecondWindow(rules, "2030-12-10")).toBeNull();
    const book = new FactBook(scoutFacts("2030-11-01T13:00:00Z"), new Date("2031-01-10T00:00:00Z"));
    const out = evaluateTier({ rules, day: "2030-12-31", book, reading: unavailable, positions: [position({ tier: "scout-1", boughtOn: "2030-12-10", lastBoughtOn: "2030-12-10" })], flags: [], flagHistory: [] }, "scout-2");
    expect(out.find((c) => c.key === "scout1-filled-28d")).toMatchObject({ state: "unknown", basis: expect.stringContaining("交易日历覆盖不到") });
  });

  it("有效期越出日历（授权延到日历之后时）：这一轮开不了，记 calendar 补充项，不抛错", async () => {
    const day = "2030-12-24";
    const later = { ...rules, authorization: { ...rules.authorization, lastBuyDay: "2031-12-31" } };
    const out = await decideDay({
      rules: later, day, book: new FactBook(scoutFacts("2030-12-01T13:00:00Z"), new Date(`${day}T23:00:00Z`)), reading: unavailable,
      positions: [], flags: [], flagHistory: [], rounds: new Map(), broken: new Set(), closeOn: async () => "1",
    });
    expect(out.opened).toEqual([]);
    expect(out.gates).toContainEqual(expect.objectContaining({ tier: "scout-1", key: "calendar" }));
  });

  it("决策日与排程：今天不在日历里，决策日为 null；工作日的检查时刻仍到点，周末不跑，都不抛错", () => {
    expect(decisionDay(new Date("2031-01-07T01:30:00Z"))).toBeNull();
    expect(decisionDay(new Date("2026-01-02T13:00:00Z"))).toBeNull();
    expect(["2031-01-06T13:00:00Z", "2031-01-06T13:10:00Z", "2031-01-07T01:30:00Z", "2031-01-04T13:00:00Z"].map((t) => isDue(new Date(t)))).toEqual([true, false, true, false]);
  });
});
