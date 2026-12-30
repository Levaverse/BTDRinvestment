import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { buyLimitPrice } from "@/lib/money";
import type { Transport } from "../transport";
import { ALPACA, createMarket, MAX_BAR_PAGES, TIINGO } from "./index";
import { parseAlpacaBarsPage, parseAlpacaCalendar, parseAlpacaQuote, parseTiingoDaily } from "./parse";

// 第二次审查 F18：行情分页翻到上限还有下一页，日线不完整，要判为读不全。
function alpaca(pagesWithNext: number) {
  let calls = 0;
  const t: Transport = async (req) => {
    if (!req.key.startsWith("GET alpaca /v2/stocks/bars")) return { status: 500, headers: {}, text: "" };
    calls++;
    const bar = { t: `2027-01-${String(4 + (calls % 20)).padStart(2, "0")}T05:00:00Z`, o: 3, h: 3, l: 3, c: 3, v: 1 };
    return { status: 200, headers: {}, text: JSON.stringify({ bars: { BTDR: [bar] }, next_page_token: calls <= pagesWithNext ? `p${calls}` : null }) };
  };
  return { market: createMarket(t, { real: false }), calls: () => calls };
}

describe("Alpaca 日线翻页", () => {
  it("翻到上限还有下一页：第二源不可用（旧实现返回成功）", async () => {
    const a = alpaca(MAX_BAR_PAGES);
    const r = await a.market.readDailyBars("BTDR", "2026-01-01", "2027-01-05");
    expect(r.secondary).toMatchObject({ ok: false, reason: "pages-unfinished" });
    expect(a.calls()).toBe(MAX_BAR_PAGES);
  });
  it("最后一页没有下一页：照常返回全部日线", async () => {
    const a = alpaca(2);
    const r = await a.market.readDailyBars("BTDR", "2026-01-01", "2027-01-05");
    expect(r.secondary.ok).toBe(true);
    expect(a.calls()).toBe(3);
  });
});

describe("参考报价（第三次审查 F12）", () => {
  const quote = (ap: number, bp: number) => parseAlpacaQuote({ status: 200, headers: {}, text: JSON.stringify({ quotes: { BTDR: { ap, bp, t: "2026-12-29T16:00:00.123456789Z" } } }) });
  it("买价高于卖价：不可用", () => {
    expect(quote(3, 3.01)).toEqual({ ok: false, reason: "crossed" });
  });
  it("正常报价、买卖价相等：照常返回，价差不为负", () => {
    // 中间价不提前舍入到分（plan 2.1，第四次审查 F2）：3.00/3.01 的中间价是 3.005，旧期望 "3.01" 是把舍入错误写进了用例。
    expect(quote(3.01, 3)).toMatchObject({ ok: true, value: { mid: "3.005" } });
    expect(quote(3, 3)).toMatchObject({ ok: true, value: { spreadPct: "0.0000" } });
  });
});

// ---- 第四次审查 F2、F9、F12、F13、F14 ----
const raw = (body: unknown, status = 200) => ({ status, headers: {}, text: JSON.stringify(body) });

describe("IEX 中间价不提前舍入（F2，plan 2.1）", () => {
  const ref = (bp: number, ap: number) => parseAlpacaQuote(raw({ quotes: { BTDR: { bp, ap, t: "2027-01-05T15:00:00Z" } } }));
  it("2.99/3.00：中间价 2.995，买入限价 3.05（旧实现 3.06）", () => {
    const r = ref(2.99, 3);
    expect(r).toMatchObject({ ok: true, value: { mid: "2.995" } });
    expect(r.ok && buyLimitPrice(r.value.mid, "4")).toBe("3.05");
  });
  it("略超 2% 的价差按精确值比，不被四位小数压到门槛内", () => {
    const r = ref(99, 101.00001);
    expect(r.ok && new Decimal(r.value.spreadPct).gt(2)).toBe(true);
  });
});

describe("Tiingo 与 Alpaca 分开限速（F9）", () => {
  it("两家的请求各带自己的分桶，参考价排在日线前面", async () => {
    const seen: Array<[string, string | undefined, number | undefined]> = [];
    const t: Transport = async (req) => {
      seen.push([req.key, req.bucket, req.priority]);
      if (req.key.includes("tiingo")) return raw([]);
      if (req.key.includes("quotes")) return raw({ quotes: { BTDR: { bp: 2.99, ap: 3.01, t: "2027-01-05T15:00:00Z" } } });
      if (req.key.includes("calendar")) return raw([]);
      return raw({ bars: { BTDR: [] }, next_page_token: null });
    };
    const m = createMarket(t, { real: false });
    await m.readDailyBars("BTDR", "2027-01-05", "2027-01-05");
    await m.readReference("BTDR");
    await m.readCalendar("2027-01-05", "2027-01-05");
    expect(seen).toEqual([
      ["GET tiingo /daily/prices", TIINGO, 1],
      ["GET alpaca /v2/stocks/bars", ALPACA, 1],
      ["GET alpaca /v2/stocks/quotes/latest", ALPACA, 0],
      ["GET alpaca /v2/calendar", ALPACA, 1],
    ]);
    expect(TIINGO).not.toBe(ALPACA);
  });
});

describe("Alpaca 日线形状（F12，AL-02）", () => {
  it("next_page_token 是数字或对象：判不了是不是最后一页，读不出", () => {
    for (const next_page_token of [123, {}, true]) {
      expect(parseAlpacaBarsPage(raw({ bars: { BTDR: [{ c: 3, t: "2027-01-05T05:00:00Z" }] }, next_page_token }))).toEqual({ ok: false, reason: "bad-page-token" });
    }
  });
  it("代码那一项不是数组、或有一行不是对象：读不出", () => {
    expect(parseAlpacaBarsPage(raw({ bars: { BTDR: { c: 3 } }, next_page_token: null }))).toEqual({ ok: false, reason: "bars-not-array" });
    expect(parseAlpacaBarsPage(raw({ bars: { BTDR: [null] }, next_page_token: null }))).toEqual({ ok: false, reason: "bad-row" });
  });
  it("没列这个代码（没有数据）、游标为 null 或空串：这一页没有日线、是最后一页", () => {
    expect(parseAlpacaBarsPage(raw({ bars: {}, next_page_token: null }))).toEqual({ ok: true, value: { bars: [], next: null } });
    expect(parseAlpacaBarsPage(raw({ bars: { BTDR: [] }, next_page_token: "" }))).toEqual({ ok: true, value: { bars: [], next: null } });
  });
  it("第二页形状不对：整个第二源不可用，不把前一页交给指标计算", async () => {
    let n = 0;
    const m = createMarket(async (req) => (req.key.includes("tiingo") ? raw([]) : raw(n++ === 0 ? { bars: { BTDR: [{ c: 3, t: "2027-01-04T05:00:00Z" }] }, next_page_token: "p2" } : { bars: { BTDR: [] }, next_page_token: 7 })), { real: false });
    expect((await m.readDailyBars("BTDR", "2027-01-01", "2027-01-05")).secondary).toMatchObject({ ok: false, reason: "bad-page-token" });
  });
});

describe("Alpaca 日历（F13，AL-07、plan 2.6 第 7 项）", () => {
  const cal = (status: number, text: string) => createMarket(async () => ({ status, headers: {}, text }), { real: false }).readCalendar("2027-01-05", "2027-01-05");
  it("HTTP 200 的 {}、null、空正文、超时：取不到日历，不当休市", async () => {
    expect(await cal(200, "{}")).toEqual({ ok: false, reason: "malformed" });
    expect(await cal(200, "null")).toEqual({ ok: false, reason: "malformed" });
    expect(await cal(200, "")).toEqual({ ok: false, reason: "not-json" });
    expect(await createMarket(async () => ({ status: 0, headers: {}, text: "", timedOut: true }), { real: false }).readCalendar("2027-01-05", "2027-01-05")).toEqual({ ok: false, reason: "timeout" });
  });
  it("开收盘时间写法不对、日期不对、收盘不晚于开盘：取不到日历", () => {
    for (const day of [{ date: "2027-01-05", open: "late", close: "16:00" }, { date: "2027-01-05", open: "09:30", close: "4pm" }, { date: "01/05/2027", open: "09:30", close: "16:00" }, { date: "2027-01-05", open: "16:00", close: "09:30" }, null]) {
      expect(parseAlpacaCalendar([day]), JSON.stringify(day)).toBeNull();
    }
  });
  it("空数组是休市；正常一天照常", async () => {
    expect(await cal(200, "[]")).toEqual({ ok: true, value: [] });
    expect(await cal(200, JSON.stringify([{ date: "2027-01-05", open: "09:30", close: "16:00" }]))).toEqual({ ok: true, value: [{ date: "2027-01-05", open: "09:30", close: "16:00", halfDay: false }] });
  });
});

describe("Tiingo 日线数组里有 null（F14，TI-04、plan 4.1）", () => {
  it("不抛异常，这一源无法判断", () => {
    expect(parseTiingoDaily(raw([null]))).toEqual({ ok: false, reason: "bad-row" });
    expect(parseTiingoDaily(raw([{ date: "2027-01-05", close: 3, adjClose: 3 }, 7]))).toEqual({ ok: false, reason: "bad-row" });
  });
  it("缺数的那天照旧不给值（不是整源失败）", () => {
    expect(parseTiingoDaily(raw([{ date: "2027-01-05", close: null, adjClose: 3 }]))).toEqual({ ok: true, value: [] });
  });
});

// 第 12 轮审查 F1 举一反三：报价时间也要是真实的日历日，2027-02-29 不被当作 3 月 1 日。
describe("报价时间必须是真实的日历日（第 12 轮审查 F1 举一反三）", () => {
  it("不存在的日历日读不出；真实的闰日照常读", async () => {
    const { parseNanoTime } = await import("./parse");
    expect(parseNanoTime("2027-02-29T15:00:00.123456789Z")).toBeNull();
    expect(parseNanoTime("2027-04-31T15:00:00Z")).toBeNull();
    expect(parseNanoTime("2027-01-05T24:00:00Z")).toBeNull();
    expect(parseNanoTime("2028-02-29T15:00:00.123456789Z")?.toISOString()).toBe("2028-02-29T15:00:00.123Z");
  });
});
