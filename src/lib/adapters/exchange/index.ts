import { createHmac } from "node:crypto";
import type { Transport } from "../transport";
import {
  collectTrades, FIXED_ORDER, parseBalances, parseBinance, parseCorpActions, parseDepositConfig, parseDepositHistory, parseExchangeInfo, parseOrderDetail, parsePermissions, parsePlace, parseQuote,
  validateOrderRequest, type Balances, type CorpActions, type Deposit, type NetworkConfig, type OrderDetail, type Parsed, type Permissions, type PlaceOutcome, type Quote, type SymbolRules, type Trade,
} from "./parse";

// 交易所适配器（W-15、W-25）：权限、规则、报价、余额、公司行动、下单、查单、撤单、成交、充值设置与充值记录。
// 真实下单只有 placeOrder 一个出口：标的、币种、tokenize=false 写死在里面；没有 ALLOW_MAINNET=true 且模式为 trial、live 时直接抛错（plan 3.1）。
export type ExchangeAdapter = {
  readonly real: boolean;
  /** 核对哪一把密钥的权限：默认是实际下单用的交易密钥（plan 2.6 第 11 项）；V-2 只读核对传 "read"。 */
  permissions(which?: "read" | "trade"): Promise<Parsed<Permissions>>;
  rules(): Promise<Parsed<SymbolRules>>;
  quote(): Promise<Parsed<Quote | null>>;
  balances(): Promise<Parsed<Balances>>;
  corpActions(): Promise<Parsed<CorpActions["rows"]>>;
  placeOrder(order: { side: "BUY" | "SELL"; price: string; quantity: string; clientOrderId: string }, gate: { mode: string }): Promise<Parsed<PlaceOutcome>>;
  orderDetail(clientOrderId: string): Promise<Parsed<OrderDetail>>;
  cancelOrder(clientOrderId: string): Promise<Parsed<{ accepted: boolean }>>;
  tradeHistory(startTime: number, endTime: number): Promise<Parsed<{ trades: Trade[]; complete: boolean }>>;
  depositConfig(): Promise<Parsed<NetworkConfig[]>>;
  depositHistory(startTime: number, endTime: number): Promise<Parsed<Deposit[]>>;
};

export class MainnetBlockedError extends Error {
  constructor(reason: string) {
    super(`真实下单被交易闸拦下：${reason}`);
    this.name = "MainnetBlockedError";
  }
}

/** 交易闸：只有 runner 上 ALLOW_MAINNET=true、库里的模式与 TRADING_MODE 一致且为 trial 或 live 时才放行。 */
export function assertMainnetAllowed(mode: string, env: Record<string, string | undefined> = process.env): void {
  if (env.ALLOW_MAINNET !== "true") throw new MainnetBlockedError("ALLOW_MAINNET 不是 true");
  if (mode !== "trial" && mode !== "live") throw new MainnetBlockedError(`模式是 ${mode}`);
  if (env.TRADING_MODE !== mode) throw new MainnetBlockedError("库里的模式与 runner 配置不一致");
}

const BASE = "https://api.binance.com";

export function signQuery(params: Record<string, string>, secret: string, timestamp: number): string {
  const q = new URLSearchParams({ ...params, recvWindow: "5000", timestamp: String(timestamp) }).toString();
  return q + "&signature=" + createHmac("sha256", secret).update(q).digest("hex");
}

type Keys = { readKey?: string; readSecret?: string; tradeKey?: string; tradeSecret?: string };

export function createExchange(transport: Transport, opts: { real: boolean; keys?: Keys; now?: () => number }): ExchangeAdapter {
  const now = opts.now ?? Date.now;
  const call = async (method: "GET" | "POST", path: string, params: Record<string, string> = {}, trade = false) => {
    const key = trade ? opts.keys?.tradeKey : opts.keys?.readKey;
    const secret = trade ? opts.keys?.tradeSecret : opts.keys?.readSecret;
    if (opts.real && (!key || !secret)) throw new Error(trade ? "没有交易密钥" : "没有只读密钥");
    const query = opts.real ? signQuery(params, secret as string, now()) : new URLSearchParams(params).toString();
    const url = `${BASE}${path}${method === "GET" && query ? "?" + query : ""}`;
    return transport({
      key: `${method} ${path}`,
      method,
      url,
      headers: opts.real ? { "X-MBX-APIKEY": key as string, "content-type": "application/x-www-form-urlencoded" } : {},
      body: method === "POST" ? query : undefined,
      timeoutMs: 10_000,
    });
  };
  const json = async <T,>(p: Promise<Awaited<ReturnType<Transport>>>, map: (v: unknown) => T): Promise<Parsed<T>> => {
    const parsed = parseBinance(await p);
    return parsed.ok ? { ok: true, value: map(parsed.value) } : parsed;
  };
  return {
    real: opts.real,
    permissions: (which = "trade") => json(call("GET", "/sapi/v1/account/apiRestrictions", {}, which === "trade"), parsePermissions),
    rules: () => json(call("GET", "/sapi/v1/equity/market/exchangeInfo", { symbol: FIXED_ORDER.symbol }), (v) => parseExchangeInfo(v)),
    async quote() {
      const res = await call("GET", "/sapi/v1/equity/market/quote", { symbol: FIXED_ORDER.symbol });
      if (res.status === 200 && res.text.trim() === "") return { ok: true, value: null };
      const parsed = parseBinance(res);
      return parsed.ok ? { ok: true, value: parseQuote(res) } : parsed;
    },
    balances: () => json(call("POST", "/sapi/v1/asset/get-funding-asset"), parseBalances),
    async corpActions() {
      const rows: CorpActions["rows"] = [];
      let params: Record<string, string> = { symbol: FIXED_ORDER.symbol };
      for (let page = 0; page < 20; page++) {
        const parsed = parseBinance(await call("GET", "/sapi/v1/equity/corp-action/history", params));
        if (!parsed.ok) return parsed;
        const p = parseCorpActions(parsed.value);
        if (p.malformed) return { ok: false, failure: { kind: "malformed" } };
        rows.push(...p.rows);
        if (!p.next) return { ok: true, value: rows };
        params = { symbol: FIXED_ORDER.symbol, nextTime: String(p.next.time), nextId: p.next.id };
      }
      return { ok: false, failure: { kind: "malformed" } };
    },
    async placeOrder(order, gate) {
      if (opts.real) assertMainnetAllowed(gate.mode);
      const req = { ...FIXED_ORDER, side: order.side, price: order.price, quantity: order.quantity, clientOrderId: order.clientOrderId };
      const problems = validateOrderRequest(req);
      if (problems.length) throw new Error("下单请求不合规：" + problems.join("、"));
      const params = Object.fromEntries(Object.entries(req).map(([k, v]) => [k, String(v)]));
      const parsed = parseBinance(await call("POST", "/sapi/v1/equity/order/place", params, true));
      if (!parsed.ok) return parsed;
      const outcome = parsePlace(parsed.value);
      return outcome ? { ok: true, value: outcome } : { ok: false, failure: { kind: "unknown", reason: "place-shape" } };
    },
    orderDetail: (clientOrderId) => json(call("GET", "/sapi/v1/equity/order/detail", { clientOrderId }), parseOrderDetail),
    async cancelOrder(clientOrderId) {
      const parsed = parseBinance(await call("POST", "/sapi/v1/equity/order/cancel", { clientOrderId }, true));
      if (!parsed.ok) return parsed;
      return { ok: true, value: { accepted: (parsed.value as { status?: unknown })?.status === "S" } };
    },
    async tradeHistory(startTime, endTime) {
      const pages: unknown[] = [];
      for (let page = 1; page <= 50; page++) {
        const parsed = parseBinance(await call("GET", "/sapi/v1/equity/trade/history", { startTime: String(startTime), endTime: String(endTime), page: String(page), limit: "100" }));
        if (!parsed.ok) return parsed;
        pages.push(parsed.value);
        const r = collectTrades(pages);
        if (r.complete) return { ok: true, value: r };
        const rows = (parsed.value as { rows?: unknown[] })?.rows;
        if (!Array.isArray(rows) || rows.length === 0) return { ok: true, value: r };
      }
      return { ok: true, value: collectTrades(pages) };
    },
    depositConfig: () => json(call("GET", "/sapi/v1/capital/config/getall"), (v) => parseDepositConfig(v)),
    depositHistory: (startTime, endTime) => json(call("GET", "/sapi/v1/capital/deposit/hisrec", { coin: "USDC", startTime: String(startTime), endTime: String(endTime), includeSource: "false" }), parseDepositHistory),
  };
}
