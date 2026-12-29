import { parseJson, type Transport } from "../transport";
import { alpacaBarsQuery, alpacaHeaders, parseAlpacaBarsPage, parseAlpacaCalendar, parseAlpacaQuote, parseTiingoDaily, tiingoHeaders, type Bar, type CalendarDay, type Read, type ReferenceQuote } from "./parse";

// 行情适配器（W-02）：两源日线（Tiingo 为主、Alpaca 核对）与一次下单参考价（IEX 买卖价的中间价，取自 Alpaca）。
// 统一限速，遇 429 按提示等待（http.ts）；Tiingo 与 Alpaca 各算各的限速和冷却（bucket），Tiingo 限频不挡 Alpaca 的下单参考价（第四次审查 F9）；
// 参考价在 Alpaca 排队时优先（priority 0），日线与日历在后。
export type DailyBars = { primary: Read<Bar[]> & { source: "tiingo" }; secondary: Read<Bar[]> & { source: "alpaca" } };

export type MarketAdapter = {
  readonly real: boolean;
  readDailyBars(symbol: string, start: string, end: string): Promise<DailyBars>;
  readReference(symbol: string): Promise<Read<ReferenceQuote>>;
  readCalendar(start: string, end: string): Promise<Read<CalendarDay[]>>;
};

/** 限速与冷却的分桶：同属 market 适配器，但是两家服务商。 */
export const TIINGO = "market:tiingo";
export const ALPACA = "market:alpaca";

/** 一次读日线最多翻几页；超过就判为读不全。 */
export const MAX_BAR_PAGES = 20;

export function createMarket(transport: Transport, opts: { real: boolean; tiingoToken?: string; alpacaKey?: string; alpacaSecret?: string }): MarketAdapter {
  const tiingo = () => (opts.real ? (opts.tiingoToken ? tiingoHeaders(opts.tiingoToken) : null) : {});
  const alpaca = () => (opts.real ? (opts.alpacaKey && opts.alpacaSecret ? alpacaHeaders(opts.alpacaKey, opts.alpacaSecret) : null) : {});
  return {
    real: opts.real,
    async readDailyBars(symbol, start, end) {
      let primary: Read<Bar[]>;
      const th = tiingo();
      if (!th) primary = { ok: false, reason: "tiingo-token-missing" };
      else primary = parseTiingoDaily(await transport({ key: "GET tiingo /daily/prices", method: "GET", url: `https://api.tiingo.com/tiingo/daily/${symbol}/prices?startDate=${start}&endDate=${end}`, headers: th, bucket: TIINGO, priority: 1 }));
      let secondary: Read<Bar[]>;
      const ah = alpaca();
      const q = alpacaBarsQuery({ symbols: symbol, timeframe: "1Day", start, end, feed: "sip", adjustment: "all", limit: "1000" });
      if (!ah) secondary = { ok: false, reason: "alpaca-keys-missing" };
      else if (!q.ok) secondary = q;
      else {
        const bars: Bar[] = [];
        let token: string | null = null;
        secondary = { ok: true, value: bars };
        for (let page = 0; page < MAX_BAR_PAGES; page++) {
          const url = `https://data.alpaca.markets/v2/stocks/bars?${q.value}${token ? `&page_token=${encodeURIComponent(token)}` : ""}`;
          const r = parseAlpacaBarsPage(await transport({ key: "GET alpaca /v2/stocks/bars", method: "GET", url, headers: ah, bucket: ALPACA, priority: 1 }), symbol);
          if (!r.ok) {
            secondary = r;
            break;
          }
          bars.push(...r.value.bars);
          token = r.value.next;
          if (!token) break;
        }
        // 翻到保护上限还有下一页：日线不完整，不拿去算指标，判"无法判断"（第二次审查 F18）。
        if (secondary.ok && token) secondary = { ok: false, reason: "pages-unfinished" };
      }
      return { primary: { ...primary, source: "tiingo" }, secondary: { ...secondary, source: "alpaca" } } as DailyBars;
    },
    async readReference(symbol) {
      const ah = alpaca();
      if (!ah) return { ok: false, reason: "alpaca-keys-missing" };
      return parseAlpacaQuote(await transport({ key: "GET alpaca /v2/stocks/quotes/latest", method: "GET", url: `https://data.alpaca.markets/v2/stocks/quotes/latest?symbols=${symbol}&feed=iex`, headers: ah, bucket: ALPACA, priority: 0 }), symbol);
    },
    async readCalendar(start, end) {
      const ah = alpaca();
      if (!ah) return { ok: false, reason: "alpaca-keys-missing" };
      const res = await transport({ key: "GET alpaca /v2/calendar", method: "GET", url: `https://paper-api.alpaca.markets/v2/calendar?start=${start}&end=${end}`, headers: ah, bucket: ALPACA, priority: 1 });
      if (res.timedOut) return { ok: false, reason: "timeout" };
      if (res.status !== 200) return { ok: false, reason: `http-${res.status}` };
      const json = parseJson(res.text);
      if (!json.ok) return { ok: false, reason: "not-json" };
      // 不是数组（例如 {}）或有一天写法不对：取不到日历，不当成休市（plan 2.6 第 7 项，第四次审查 F13）。
      const days = parseAlpacaCalendar(json.value);
      return days ? { ok: true, value: days } : { ok: false, reason: "malformed" };
    },
  };
}
