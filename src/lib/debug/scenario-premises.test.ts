import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createChain } from "@/lib/adapters/chain";
import { createEdgar } from "@/lib/adapters/edgar";
import { parseCodexRun, quoteInSource, type CodexRun } from "@/lib/adapters/llm/parse";
import { parseAlpacaBarsPage, parseTiingoDaily } from "@/lib/adapters/market/parse";
import { mockTransport, UnscriptedRequestError } from "@/lib/adapters/transport";
import { easternDate, tradingDaysBetween } from "@/lib/calendar";
import { applyVariant, loadScenario, mergeMocks, resolveValues, type Scenario } from "./scenario";

// 锁定场景的前提要真的成立，验收才证明得了计划要的东西（地基返修 a7，对应 a7-result.md 的 F1–F26）。
// 这里只核对场景文件本身：时间先后、数字口径、Mock 的形状；业务结果由各板块交付时的锁定验收证明。
type Row = Record<string, unknown>;
const HOUR = 3_600_000;
const ctx = (s: Scenario) => ({ scope: "e2e-premise", clock: s.clock, refs: {} as Record<string, string>, data: s.data });
const at = (s: Scenario, v: string | undefined) => Date.parse(resolveValues(v ?? s.clock, ctx(s)));
const stepAt = (s: Scenario, name: string) => at(s, s.steps.find((x) => x.name === name)?.clock);
type Daily = { date: string; close: number; adjClose: number };
const tiingo = (mocks: Record<string, unknown>) => ((mocks.market as Row)["GET tiingo /daily/prices"] as { body: Daily[] }).body;
/** 周收盘：每周最后一个交易日的收盘（美东日期按 UTC 日期写在行情里）。 */
function weekly(bars: Daily[], key: "close" | "adjClose" = "adjClose"): Array<{ day: string; close: number }> {
  const out: Array<{ day: string; close: number }> = [];
  let prevWeek = "";
  for (const b of bars) {
    const d = new Date(b.date.slice(0, 10) + "T00:00:00Z");
    const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
    if (monday !== prevWeek) out.push({ day: b.date.slice(0, 10), close: b[key] });
    else out[out.length - 1] = { day: b.date.slice(0, 10), close: b[key] };
    prevWeek = monday;
  }
  return out;
}
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

describe("F1 链上样板：Mock 只回应按窗口换算出的区块范围，转账都在范围里", () => {
  const s = loadScenario("chain-sample");
  const script = (s.mocks.chain as Record<string, Record<string, unknown>>)["8453"] as Record<string, never>;
  const queries = (s.data.queries as Array<Record<string, string>>).filter((q) => Number(q.chainId) === 8453);
  it("区块时间线逐块递增，最新块是场景时钟这一刻", () => {
    const blocks = Object.entries(script).filter(([k]) => /^rpc eth_getBlockByNumber:0x/.test(k)).map(([, v]) => (v as { body: { result: { number: string; timestamp: string } } }).body.result);
    for (let i = 1; i < blocks.length; i++) expect(parseInt(blocks[i]!.timestamp, 16)).toBeGreaterThan(parseInt(blocks[i - 1]!.timestamp, 16));
    const latest = (script["rpc eth_getBlockByNumber:latest"] as unknown as { body: { result: { timestamp: string } } }).body.result;
    expect(parseInt(latest.timestamp, 16) * 1000).toBe(Date.parse(s.clock));
  });
  it.each(queries.map((q) => [q.name, q] as const))("%s：返回的每笔转账都落在 fromBlock..toBlock 里", async (_n, q) => {
    const chain = createChain(() => mockTransport(script, () => new Date(s.clock)), { real: false });
    const r = await chain.usdcTransfersTo({ chainId: 8453, to: q.to!, usdc: q.usdc!, windowStart: q.windowStart!, windowEnd: q.windowEnd!, amount: q.amount });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.transfers.length).toBeGreaterThan(0);
    for (const t of r.value.transfers) {
      expect(t.blockNumber).toBeGreaterThanOrEqual(r.value.fromBlock ?? Infinity);
      expect(t.blockNumber).toBeLessThanOrEqual(r.value.toBlock ?? -Infinity);
    }
  });
  it("范围换错（例如从创世块查起）时 Mock 不回应", async () => {
    const t = mockTransport(script, () => new Date(s.clock));
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "alchemy_getAssetTransfers", params: [{ fromBlock: "0x0", toBlock: "0xe", withMetadata: true, maxCount: "0x3e8", excludeZeroValue: true }] });
    await expect(t({ key: "rpc alchemy_getAssetTransfers", method: "POST", url: "https://chain-8453.mock.invalid", headers: {}, body })).rejects.toBeInstanceOf(UnscriptedRequestError);
  });
});

describe("F2 合并仓位占位夹具：预置订单不超过它那一档的金额", () => {
  const RATIO: Record<string, number> = { "scout-1": 0.1, "scout-2": 0.1, confirm: 0.4, upgrade: 0.4 };
  it.each(["allocation-pool", "redemption-verified"])("%s", (name) => {
    const s = loadScenario(name);
    const lock = s.seed.follow_locks?.[0] as Row;
    for (const o of s.seed.order_intents ?? []) {
      const ratio = RATIO[String(o.intent_key)];
      expect(ratio, String(o.intent_key)).toBeDefined();
      // plan 2.1：股数 × 限价 + 0.50 手续费预留不超过本档金额（比例 × 锁定总本金）
      expect(Number(o.quantity) * Number(o.limit_price) + 0.5).toBeLessThanOrEqual(Number(lock.total_principal) * (ratio ?? 0));
      for (const f of (s.seed.fills ?? []).filter((x) => x.order_intent_id === o.id)) expect(f.client_order_id).toBe(o.client_order_id);
    }
  });
});

describe("F3 跨轮恢复：第一轮读不到，下一轮（重建 Mock）读得到", () => {
  it.each([
    ["disclosures-resume", "0001899123-27-000012"],
    ["disclosures-attachment-missing", "0001899123-27-000011"],
  ])("%s", async (name, accession) => {
    const s = loadScenario(name);
    const results: boolean[] = [];
    for (const step of s.steps) {
      const edgar = createEdgar(mockTransport(mergeMocks(s.mocks, step.mocks ?? {}).edgar as Record<string, never>, () => new Date(at(s, step.clock))), { real: false });
      results.push((await edgar.document(accession, "ex99-1.htm")).ok);
    }
    expect(results).toEqual([false, true]);
  });
});

describe("F4 没读全的披露不交给取数（由取数一侧证明）", () => {
  it("facts-sample-report 里有一份没读全、却给了另一个一年前股数的招股书，两家 Mock 都会读出它", () => {
    const s = loadScenario("facts-sample-report");
    const d = (s.seed.disclosures ?? []).find((x) => x.accession === "0001899123-25-000204");
    expect(d).toMatchObject({ complete: false });
    const docs = (s.seed.disclosure_documents ?? []).filter((x) => x.accession === d?.accession);
    expect(docs.some((x) => x.complete === false)).toBe(true);
    const text = docs.map((x) => String(x.body ?? "")).join("");
    expect(text).toContain("As of September 30, 2025, there were 198,000,000");
    const codex = s.mocks.codex as Array<{ match?: string }>;
    const claude = (s.mocks.claude as Row)["POST /v1/messages"] as Array<{ match?: string }>;
    for (const list of [codex, claude]) expect(list.some((m) => m.match && text.includes(m.match))).toBe(true);
  });
});

describe("F5 IR 邮件先到：24 小时内 EDGAR 补上的不提醒，只有过了 24 小时仍没有的才提醒", () => {
  const s = loadScenario("disclosures-ir-first");
  const inboxAt = (step: string) => (mergeMocks(s.mocks, s.steps.find((x) => x.name === step)?.mocks ?? {}).inbox as Array<{ messageId: string; receivedAt: string }>).map((m) => ({ id: m.messageId, at: at(s, m.receivedAt) }));
  const filings = (step: string) => {
    const r = ((mergeMocks(s.mocks, s.steps.find((x) => x.name === step)?.mocks ?? {}).edgar as Row)["GET /submissions"] as { body: { filings: { recent: { acceptanceDateTime: string[] } } } }).body.filings.recent;
    return r.acceptanceDateTime.map((t) => Date.parse(t));
  };
  it("第一轮时收到的邮件都还不到 24 小时，EDGAR 也没有对应披露", () => {
    const now = stepAt(s, "early");
    const mails = inboxAt("early");
    expect(mails.length).toBeGreaterThan(0);
    for (const m of mails) {
      expect(now - m.at).toBeLessThan(24 * HOUR);
      expect(filings("early").some((t) => t >= m.at)).toBe(false);
    }
  });
  it("最后一轮：一封在 24 小时内有了对应披露，另一封超过 24 小时仍没有", () => {
    const now = stepAt(s, "main");
    const f = filings("main");
    const matched = inboxAt("main").map((m) => ({ ...m, age: now - m.at, matched: f.some((t) => t >= m.at && t - m.at <= 24 * HOUR) }));
    expect(matched.filter((m) => m.matched)).toHaveLength(1);
    const missing = matched.filter((m) => !m.matched);
    expect(missing).toHaveLength(1);
    expect(missing[0]?.age).toBeGreaterThan(24 * HOUR);
    // 没对应上的那封之后（前后 24 小时内）也没有任何披露，按时间就近匹配的实现也认不到别的披露上
    expect(f.some((t) => Math.abs(t - (missing[0]?.at ?? 0)) <= 24 * HOUR)).toBe(false);
  });
});

describe("F6 缺数三种情形各自独立", () => {
  const s = loadScenario("prices-missing");
  it("bad-shape：主源当天数据正常（且不等于旧数据 3.00），只有备源返回形状不对", () => {
    const v = applyVariant(s, "bad-shape");
    const market = v.mocks.market as Record<string, { body: unknown }>;
    const t = parseTiingoDaily({ status: 200, headers: {}, text: JSON.stringify(market["GET tiingo /daily/prices"]?.body) });
    expect(t.ok).toBe(true);
    const today = t.ok ? t.value.find((b) => b.date === "2027-01-06") : undefined;
    expect(Number(today?.close)).toBeGreaterThan(0);
    expect(Number(today?.close)).not.toBe(3);
    const a = parseAlpacaBarsPage({ status: 200, headers: {}, text: JSON.stringify(market["GET alpaca /v2/stocks/bars"]?.body) });
    expect(a.ok && a.value.bars.some((b) => b.date === "2027-01-06")).toBe(false);
  });
  it("missing-day：只缺主源当天，备源有", () => {
    const v = applyVariant(s, "missing-day");
    expect(tiingo(v.mocks).some((b) => b.date.startsWith("2027-01-06"))).toBe(false);
    const bars = ((v.mocks.market as Row)["GET alpaca /v2/stocks/bars"] as { body: { bars: { BTDR: Array<{ t: string }> } } }).body.bars.BTDR;
    expect(bars.some((b) => b.t.startsWith("2027-01-06"))).toBe(true);
  });
});

describe("F7 周线突破：第二周只看 10 周均线", () => {
  const s = loadScenario("prices-weekly-breakout");
  const check = (bars: Daily[]) => {
    const w = weekly(bars);
    const i = w.findIndex((x) => x.day === "2027-01-15");
    const high13 = Math.max(...w.slice(i - 13, i).map((x) => x.close));
    const week2 = w[i + 1]!;
    const ma10 = avg(w.slice(i - 8, i + 2).map((x) => x.close));
    return { breakout: w[i]!.close > high13, high13, week2: week2.close, ma10 };
  };
  it("正例：第一周突破 3.00，第二周站在均线上方", () => {
    const r = check(tiingo(s.mocks));
    expect(r).toMatchObject({ breakout: true, high13: 3 });
    expect(r.week2).toBeGreaterThan(r.ma10);
  });
  it("反例：第二周跌破均线，但仍高于突破点 3.00（误用突破点作门槛会判确认）", () => {
    const r = check(tiingo(applyVariant(s, "fallback").mocks));
    expect(r).toMatchObject({ breakout: true, high13: 3 });
    expect(r.week2).toBeLessThan(r.ma10);
    expect(r.week2).toBeGreaterThan(r.high13);
  });
  it("第一轮（01-15 收盘后）的 Mock 不提前给第二周的数", () => {
    const first = s.steps.find((x) => x.name === "breakout-week");
    const bars = tiingo(mergeMocks(s.mocks, first?.mocks ?? {}));
    expect(bars.at(-1)?.date.slice(0, 10)).toBe("2027-01-15");
    const alpaca = ((mergeMocks(s.mocks, first?.mocks ?? {}).market as Row)["GET alpaca /v2/stocks/bars"] as { body: { bars: { BTDR: Array<{ t: string }> } } }).body.bars.BTDR;
    expect(alpaca.at(-1)?.t.slice(0, 10)).toBe("2027-01-15");
  });
});

describe("F8 拆合股：用未复权原价会误报突破", () => {
  it("读数周之前的 13 周都在拆合股之前：复权后无突破、原价算有突破", () => {
    const bars = tiingo(loadScenario("prices-split").mocks);
    for (const key of ["adjClose", "close"] as const) {
      const w = weekly(bars, key);
      const i = w.findIndex((x) => x.day === "2027-01-15");
      const high13 = Math.max(...w.slice(i - 13, i).map((x) => x.close));
      if (key === "adjClose") expect([w[i]!.close > high13, high13]).toEqual([false, 3]);
      else expect(w[i]!.close > high13).toBe(true);
    }
  });
});

describe("F9 固定历史：13 周高点含不含本周分得开", () => {
  const s = loadScenario("prices-history");
  const bars = tiingo(s.mocks);
  const w = weekly(bars);
  const exp = s.data.expected as Record<string, string>;
  it("按计划 2.3 手算的三个值等于锁定用例里的 2.54、2.505、2.357", () => {
    expect(Math.max(...w.slice(-14, -1).map((x) => x.close))).toBeCloseTo(Number(exp.high13w), 9);
    expect(avg(w.slice(-10).map((x) => x.close))).toBeCloseTo(Number(exp.ma10w), 9);
    const monthEnds = new Map<string, number>();
    for (const b of bars) monthEnds.set(b.date.slice(0, 7), b.adjClose);
    expect(avg([...monthEnds.values()].slice(-10))).toBeCloseTo(Number(exp.ma10m), 9);
    expect(w.at(-1)?.close).toBe(Number(exp.close));
  });
  it("错把本周算进 13 周高点，结果超出 0.01 的容差", () => {
    expect(Math.abs(Math.max(...w.slice(-13).map((x) => x.close)) - Number(exp.high13w))).toBeGreaterThan(0.01);
  });
});

describe("F10 两家不一致：各自的引用都有效，只是数值不同", () => {
  it("facts-models-disagree", () => {
    const s = loadScenario("facts-models-disagree");
    const doc = String(s.seed.disclosure_documents?.[0]?.body ?? "");
    const claudeText = (((s.mocks.claude as Row)["POST /v1/messages"] as Array<{ body: { content: Array<{ text: string }> } }>)[0]?.body.content[0]?.text ?? "");
    const codexText = (s.mocks.codex as Array<{ lastMessage: string }>)[0]?.lastMessage ?? "";
    const field = (text: string) => (JSON.parse(text) as { fields: Array<{ key: string; value: string; quote: string }> }).fields.find((f) => f.key === "current_assets_usd")!;
    const both = [field(claudeText), field(codexText)];
    for (const f of both) {
      expect(quoteInSource(f.quote, doc), f.quote).toBe(true);
      expect(f.quote).toContain((Number(f.value) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 1 }));
      expect(f.quote).toMatch(/September 30, 2026/);
    }
    expect(both[0]?.value).not.toBe(both[1]?.value);
  });
});

describe("F11 Codex 失败事件各自独立：去掉那一处就能读成", () => {
  const schema = z.object({ fields: z.array(z.unknown()) });
  const s = loadScenario("facts-bad-output");
  const run = (v: string) => (applyVariant(s, v).mocks.codex as CodexRun[])[0]!;
  it.each([
    ["codex-exit", "exit-nonzero", (r: CodexRun) => ({ ...r, exitCode: 0 })],
    ["codex-turn-failed", "error-event", (r: CodexRun) => ({ ...r, events: r.events.filter((e) => e.type !== "turn.failed") })],
    ["codex-error", "error-event", (r: CodexRun) => ({ ...r, events: r.events.filter((e) => e.type !== "error") })],
  ] as const)("%s", (variant, reason, fix) => {
    const r = run(variant);
    expect(parseCodexRun(r, schema)).toMatchObject({ ok: false, reason });
    expect(parseCodexRun(fix(r), schema).ok).toBe(true);
  });
});

describe("F12 超时仍占额度", () => {
  it("facts-budget-timeout-call：Claude 每次都超时，事先没有任何调用记录（unknown 行只能由取数自己写）", () => {
    const s = loadScenario("facts-budget-timeout-call");
    expect(s.seed.model_calls ?? []).toEqual([]);
    const claude = (s.mocks.claude as Row)["POST /v1/messages"] as Array<{ timeout?: boolean }>;
    expect(claude.length).toBeGreaterThan(0);
    expect(claude.every((m) => m.timeout === true)).toBe(true);
    expect((s.seed.disclosures ?? []).every((d) => d.complete === true)).toBe(true);
  });
  it("facts-budget-timeout：费用不明的预留合计 1.50，放掉它们就有余量；不放就只剩 0.01", () => {
    const rows = loadScenario("facts-budget-timeout").seed.model_calls ?? [];
    const sum = (f: (r: Row) => boolean) => rows.filter(f).reduce((a, r) => a + Number(r.cost_usd ?? r.reserve_usd ?? 0), 0);
    expect(sum((r) => r.status === "unknown")).toBeCloseTo(1.5, 6);
    expect(sum(() => true)).toBeCloseTo(9.99, 6);
  });
});

describe("F13 并发两份：拆出灌种子的一步，两步取数可以同时启动", () => {
  it("facts-budget-concurrent", () => {
    const s = loadScenario("facts-budget-concurrent");
    expect(s.steps.map((x) => [x.name, x.jobs])).toEqual([["seed", []], ["a", ["facts.extract"]], ["b", ["facts.extract"]]]);
    expect(s.steps.every((x) => !x.seed)).toBe(true);
    expect((s.seed.disclosures ?? []).length).toBe(2);
  });
});

describe("F14 48 小时未解决：第一次运行时还不到 48 小时；另有一件始终不到 48 小时", () => {
  it("facts-escalate", () => {
    const s = loadScenario("facts-escalate");
    const facts = s.seed.facts ?? [];
    const hours = (f: Row, step: string) => (stepAt(s, step) - at(s, String(f.first_seen_at))) / HOUR;
    const a3 = facts.find((f) => f.accession === "0001899123-26-000101")!;
    expect([hours(a3, "first"), hours(a3, "again")]).toEqual([47, 49]);
    const young = facts.filter((f) => f !== a3);
    expect(young.length).toBeGreaterThan(0);
    for (const f of young) {
      expect(f.status).toBe("pending");
      expect(hours(f, "again")).toBeLessThan(48);
      expect((s.seed.disclosures ?? []).some((d) => d.accession === f.accession && d.complete === true)).toBe(true);
    }
  });
});

describe("F15 授权到期：其余条件齐备、没有别的禁买理由", () => {
  const s = loadScenario("rules-expiry-ready");
  it("没有持仓、没有增发公告；决策日在 2030-01-01 之后", () => {
    expect(s.seed.fills ?? []).toEqual([]);
    // E1b 第二轮收尾（E1c rules spec-suspect 第 1 条）：2029-12-28 时二期（2027-06-30）、信用证（2027-10-31）的期限早过了，
    // 原来没有这两项事实，按 plan 2.4 R1 先停买，证明不了"只因到期而不买"；追加两项已确认的事实（都满足），其余三项照旧。
    expect((s.seed.facts ?? []).map((f) => f.fact_key).sort()).toEqual(["financing_effective_rate_pct", "large_low_offering", "lc_effective", "phase1_delivered", "phase2_delivered"]);
    for (const key of ["phase2_delivered", "lc_effective"]) {
      expect((s.seed.facts ?? []).find((f) => f.fact_key === key), key).toMatchObject({ value: "true", unit: "bool", status: "confirmed" });
    }
    expect(easternDate(new Date(stepAt(s, "main"))) >= "2030-01-01").toBe(true);
    expect((s.data.rulesOverride as Row | undefined)?.v13).toBeTruthy();
  });
  it("对照变体 before-expiry 的决策日在到期前，披露也都早于它", () => {
    const v = applyVariant(s, "before-expiry");
    const day = easternDate(new Date(stepAt(v, "main")));
    expect(day < "2030-01-01").toBe(true);
    for (const d of v.seed.disclosures ?? []) expect(Date.parse(String(d.filed_at))).toBeLessThan(stepAt(v, "main"));
    expect((v.seed.price_readings ?? []).some((r) => r.trading_day === day)).toBe(true);
  });
});

describe("F16 先锋仓浮亏边界与周线跌破", () => {
  const s = loadScenario("rules-sell-scout");
  const cost = Number(s.seed.fills?.[0]?.price);
  const closeOn = (v: string, day: string) => Number(applyVariant(s, v).seed.price_readings?.find((r) => r.trading_day === day)?.close_primary);
  it("49.9% 与恰好 50%（按成交价；把手续费算进成本，两边的结论也不变）", () => {
    expect(((1 - closeOn("loss-49-9", "2027-03-01") / cost) * 100).toFixed(2)).toBe("49.90");
    expect(((1 - closeOn("loss-50", "2027-03-01") / cost) * 100).toFixed(2)).toBe("50.00");
    const withFee = (32 * cost + Number(s.seed.order_intents?.[0]?.fee)) / 32;
    expect(1 - closeOn("loss-49-9", "2027-03-01") / withFee).toBeLessThan(0.5);
    expect(1 - closeOn("loss-50", "2027-03-01") / withFee).toBeGreaterThanOrEqual(0.5);
  });
  it("below-ma：买入后周收盘站上过均线，决策前最近两个完整周都收在均线下（换成确认仓就该建议卖）", () => {
    const rows = applyVariant(s, "below-ma").seed.price_readings ?? [];
    const decisionDay = easternDate(new Date(stepAt(s, "main")));
    const bars = rows.filter((r) => String(r.trading_day) < decisionDay).map((r) => ({ date: String(r.trading_day), close: Number(r.close_primary), adjClose: Number(r.close_primary), ma: Number(r.ma_10w) }));
    const w = weekly(bars).map((x) => ({ ...x, ma: bars.find((b) => b.date === x.day)!.ma }));
    const fill = String(s.seed.fills?.[0]?.filled_at).slice(0, 10);
    expect(w.some((x) => x.day > fill && x.close > x.ma)).toBe(true);
    expect(w.slice(-2).every((x) => x.close < x.ma)).toBe(true);
  });
});

describe("F17 买入时满足的条件后来才被破坏", () => {
  it("rules-sell-others#condition-broken：破坏条件的披露晚于最后一笔成交，买入时的依据仍在", () => {
    const v = applyVariant(loadScenario("rules-sell-others"), "condition-broken");
    const lastFill = Math.max(...(v.seed.fills ?? []).map((f) => Date.parse(String(f.filled_at))));
    const ocf = (v.seed.facts ?? []).filter((f) => f.fact_key === "operating_cash_improved");
    const broken = ocf.find((f) => f.value === "false")!;
    const filed = Date.parse(String((v.seed.disclosures ?? []).find((d) => d.accession === broken.accession)?.filed_at));
    expect(filed).toBeGreaterThan(lastFill);
    expect(ocf.some((f) => f.value === "true" && (v.seed.disclosures ?? []).some((d) => d.accession === f.accession && Date.parse(String(d.filed_at)) < lastFill))).toBe(true);
  });
});

describe("F18 档间 28 天从上一档最后一次成交算起", () => {
  it("rules-tier-gap：从第一笔算会在 01-25 放行，从最后一笔算要到 02-02", () => {
    const s = loadScenario("rules-tier-gap");
    const days = (s.seed.fills ?? []).map((f) => String(f.filled_at).slice(0, 10)).sort();
    expect(new Set(days).size).toBeGreaterThan(1);
    const plus28 = (d: string) => new Date(Date.parse(d + "T00:00:00Z") + 28 * 86_400_000).toISOString().slice(0, 10);
    const [d20, d28] = ["day-20", "day-28"].map((n) => easternDate(new Date(stepAt(s, n))));
    expect(plus28(days[0]!) <= d20!).toBe(true);
    expect(plus28(days.at(-1)!) > d20!).toBe(true);
    expect(plus28(days.at(-1)!) <= d28!).toBe(true);
    const qty = (s.seed.fills ?? []).reduce((a, f) => a + Number(f.quantity), 0);
    expect(qty).toBe(32);
  });
});

describe("F19 红线依据第二天消失，也不能自动恢复", () => {
  const s = loadScenario("rules-red-flags");
  it.each(["R1", "R2", "R3"])("%s：第二天有一份新披露推翻依据", (code) => {
    const v = applyVariant(s, code);
    const day2 = v.steps.find((x) => x.name === "day-2")!;
    const fresh = day2.seed?.facts ?? [];
    expect(fresh.length).toBeGreaterThan(0);
    for (const f of fresh) {
      const d = (day2.seed?.disclosures ?? []).find((x) => x.accession === f.accession);
      expect(Date.parse(String(d?.filed_at))).toBeLessThan(at(v, day2.clock));
      expect(Date.parse(String(d?.filed_at))).toBeGreaterThan(at(v, v.steps.find((x) => x.name === "day-1")?.clock));
    }
  });
  it("R4：第二天已在增发公告 60 个交易日之后，那天也有行情", () => {
    const v = applyVariant(s, "R4");
    const announced = String((v.seed.facts ?? []).find((f) => f.fact_key === "offering_announced_on")?.value);
    const day2 = easternDate(new Date(stepAt(v, "day-2")));
    expect(tradingDaysBetween(announced, day2)).toBeGreaterThan(60);
    expect((v.seed.price_readings ?? []).some((r) => r.trading_day === day2)).toBe(true);
    expect((v.seed.facts ?? []).some((f) => f.fact_key === "phase1_delivered" && f.value === "true")).toBe(true);
  });
});

describe("F20 状态页三档逐条条件", () => {
  it("console-status 的最近决策列出三档的全部条件，升级仓四种状态都有", () => {
    const rules = JSON.parse(readFileSync(join(process.cwd(), "src/lib/policy/rules.v1.json"), "utf8")) as { conditions: Record<string, Array<{ key: string }>> };
    const results = (loadScenario("console-status").seed.decisions?.[0]?.results ?? []) as Array<{ tier: string; key: string; state: string }>;
    for (const tier of ["scout-1", "confirm", "upgrade"]) expect(results.filter((r) => r.tier === tier).map((r) => r.key), tier).toEqual(rules.conditions[tier]?.map((c) => c.key));
    expect(new Set(results.filter((r) => r.tier === "upgrade").map((r) => r.state))).toEqual(new Set(["met", "unmet", "pending", "unknown"]));
  });
});

describe("F22 核验途中中断", () => {
  it("console-sell 另有一步在核验事务里（写完、提交前）中断，之后有重跑", () => {
    const steps = loadScenario("console-sell").steps;
    const i = steps.findIndex((x) => x.crashAt === "console.commands.after-verify-writes");
    expect(i).toBeGreaterThan(0);
    expect(steps.slice(i + 1).some((x) => x.name === "rerun" && !x.crashAt)).toBe(true);
  });
});

describe("F23 连续发送失败：每一轮有哪些事件是确定的", () => {
  it("notify-fallback：每条通知都写明产生时间，且早于第一次投递它的那一步", () => {
    const s = loadScenario("notify-fallback");
    const firstDeliver = s.steps.find((x) => x.jobs.includes("notify.deliver"))!;
    for (const n of s.seed.notifications ?? []) expect(at(s, String(n.created_at))).toBeLessThan(at(s, firstDeliver.clock));
    for (const step of s.steps) for (const n of step.seed?.notifications ?? []) expect(at(s, String(n.created_at))).toBeLessThan(at(s, step.clock));
    const order = [...(s.seed.notifications ?? [])].sort((a, b) => at(s, String(a.created_at)) - at(s, String(b.created_at))).map((n) => n.event_key);
    expect(order).toEqual(["e1", "e2", "e3"]);
  });
});

describe("F24 每日上限：计划 4.7（CR-009）锁定的是 26 件", () => {
  it("notify-daily-budget 有 26 件", () => {
    expect(loadScenario("notify-daily-budget").seed.notifications).toHaveLength(26);
  });
});

describe("F25 平静的一个月：月报真的投递", () => {
  it("notify-quiet-month 每一步都跑投递", () => {
    for (const step of loadScenario("notify-quiet-month").steps) expect(step.jobs).toEqual(["notify.monthly", "notify.deliver"]);
  });
});

describe("F26 等你处理：先不到 48 小时，再超过；另有一张始终不到 48 小时", () => {
  it("notify-waiting-owner", () => {
    const s = loadScenario("notify-waiting-owner");
    const payouts = s.seed.payouts ?? [];
    const hours = (p: Row) => s.steps.map((x) => (at(s, x.clock) - at(s, String(p.created_at))) / HOUR);
    expect(hours(payouts.find((p) => p.id === "@payout")!)).toEqual([47, 59, 71]);
    const young = payouts.find((p) => p.id === "@payout-young")!;
    expect(Math.max(...hours(young))).toBeLessThan(48);
    expect(young.status).toBe("pending");
  });
});

// 收尾返修：锁定用例按场景写死了几处数字，这里核对场景本身给得出这些数字（场景以后改了，这里先报）。
describe("收尾：console:status 按档核对的条数就是场景预置的条数", () => {
  it("三档合计满足 3、不满足 4、待核实 2、无法判断 3；升级仓四种状态都有", () => {
    const results = (loadScenario("console-status").seed.decisions ?? []).flatMap((d) => d.results as Array<{ tier: string; state: string }>);
    const count = (f: (r: { tier: string; state: string }) => boolean) => results.filter(f).length;
    expect(["met", "unmet", "pending", "unknown"].map((s) => count((r) => r.state === s))).toEqual([3, 4, 2, 3]);
    const per = (tier: string) => ["met", "unmet", "pending", "unknown"].map((s) => count((r) => r.tier === tier && r.state === s));
    expect(per("scout-1")).toEqual([1, 2, 0, 0]);
    expect(per("confirm")).toEqual([1, 1, 1, 1]);
    expect(per("upgrade")).toEqual([1, 1, 1, 2]);
  });
});

describe("收尾：notify:fallback 逐次投递的前提", () => {
  const s = loadScenario("notify-fallback");
  const outcomes = (name: string) => ((s.steps.find((x) => x.name === name)?.mocks?.mailer ?? []) as Array<{ outcome: string }>).map((m) => m.outcome);
  it("s1 依次失败、不明、失败；s2 一律失败；s4 发成功", () => {
    expect(outcomes("s1")).toEqual(["failed", "unknown", "failed"]);
    expect(outcomes("s2")).toEqual(["failed"]);
    expect(outcomes("s4")).toEqual(["sent"]);
  });
  it("e1–e3 早于 s1，e4 早于 s2，e5 早于 s4，各自晚于前一步", () => {
    const created = (rows: Row[] | undefined, key: string) => at(s, String(rows?.find((r) => r.event_key === key)?.created_at));
    const seedRows = s.seed.notifications as Row[];
    const stepRows = (name: string) => s.steps.find((x) => x.name === name)?.seed?.notifications as Row[] | undefined;
    for (const k of ["e1", "e2", "e3"]) expect(created(seedRows, k)).toBeLessThan(at(s, s.clock));
    expect(created(stepRows("s2"), "e4")).toBeLessThan(stepAt(s, "s2"));
    expect(created(stepRows("s2"), "e4")).toBeGreaterThan(at(s, s.clock));
    expect(created(stepRows("s4"), "e5")).toBeLessThan(stepAt(s, "s4"));
    expect(created(stepRows("s4"), "e5")).toBeGreaterThan(stepAt(s, "restart"));
  });
});
