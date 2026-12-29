import { createHmac } from "node:crypto";
import type { Queryable } from "@/lib/db/types";
import { Deferred } from "@/lib/runner/types";
import { effectivePause } from "@/lib/state/pending-pause";
import { coolDown, coolingDown } from "../http";
import type { Transport } from "../transport";
import {
  collectTrades, FIXED_ORDER, parseBalances, parseBinance, parseCorpActions, parseDepositConfig, parseDepositHistory, parseExchangeInfo, parseOrderDetail, parsePermissions, parsePlace, parseQuote,
  validateOrderRequest, type Balances, type CorpActions, type Deposit, type NetworkConfig, type OrderDetail, type Parsed, type Permissions, type PlaceOutcome, type Quote, type SymbolRules, type Trade,
} from "./parse";

// 交易所适配器（W-15、W-25）：权限、规则、报价、余额、公司行动、下单、查单、撤单、成交、充值设置与充值记录。
// 真实下单只有 placeOrder 一个出口：标的、币种、tokenize=false 写死在里面；没有 ALLOW_MAINNET=true 且模式为 trial、live 时直接抛错（plan 3.1）。
// 发单前一刻 placeOrder 自己再查一次：数据库里的暂停（含没处理的暂停指令，读不到按全停）与 runner 的咨询锁，任一不过就不发（plan 1.4、1.5、2.6 第 2 项）。
// 限频（BN-19）：HTTP 200 带 -1003 也停 5 分钟，冷却期间的请求抛 Deferred；下单请求遇到 -1003 按"不明"返回（按同一编号查单）。
// 只读额度的优先级（plan 3.1）：下单前检查 > 卖出 > 充值和付款核对 > 行情；同一服务商排队时按它先后发。各方法有默认档，调用方可用 withPriority() 指定。
export type ExchangePriority = "pre-order" | "sell" | "deposit" | "market";
export const PRIORITY_RANK: Record<ExchangePriority, number> = { "pre-order": 0, sell: 1, deposit: 2, market: 3 };

/** 发单前一刻要复核的东西：模式、范围、读暂停用的数据库、runner 锁。形状与任务上下文（JobContext）一致，可以直接传 { mode, scope: ctx.scope, db: ctx.db, ensureRunnerLock: ctx.ensureRunnerLock }。 */
export type OrderGate = {
  mode: string;
  scope: string;
  db<T>(fn: (db: Queryable) => Promise<T>, options?: { readOnly?: boolean }): Promise<T>;
  ensureRunnerLock(): Promise<boolean>;
};

export type ExchangeAdapter = {
  readonly real: boolean;
  /** 同一个适配器，换一档排队优先级（plan 3.1）。 */
  withPriority(priority: ExchangePriority): ExchangeAdapter;
  /** 核对哪一把密钥的权限：默认是实际下单用的交易密钥（plan 2.6 第 11 项）；V-2 只读核对传 "read"。 */
  permissions(which?: "read" | "trade"): Promise<Parsed<Permissions>>;
  rules(): Promise<Parsed<SymbolRules>>;
  quote(): Promise<Parsed<Quote | null>>;
  balances(): Promise<Parsed<Balances>>;
  corpActions(): Promise<Parsed<CorpActions["rows"]>>;
  placeOrder(order: { side: "BUY" | "SELL"; price: string; quantity: string; clientOrderId: string }, gate: OrderGate): Promise<Parsed<PlaceOutcome>>;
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

/** 发单前一刻的复核没过（暂停、暂停指令、读不到数据库、锁丢了）：一个请求都没发。 */
export class OrderBlockedError extends Error {
  readonly reason: "paused-buy" | "paused-all" | "runner-lock-lost";
  constructor(reason: OrderBlockedError["reason"]) {
    super(`下单被拦下：${reason}`);
    this.reason = reason;
    this.name = "OrderBlockedError";
  }
}

/** BN-19：遇到 -1003 停 5 分钟。 */
export const RATE_LIMIT_PAUSE_MS = 5 * 60_000;
/** 充值记录一次最多 1000 条（BD-03）；按 offset 翻页，最多翻这么多页，翻不完就判读不全。 */
export const DEPOSIT_PAGE_LIMIT = 1000;
export const MAX_DEPOSIT_PAGES = 20;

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

type Cooldown = { active(): boolean; start(ms: number): void };

export function createExchange(transport: Transport, opts: { real: boolean; keys?: Keys; now?: () => number; priority?: ExchangePriority; cooldown?: Cooldown }): ExchangeAdapter {
  const now = opts.now ?? Date.now;
  // 真实模式的冷却与 http.ts 的 429 冷却共用（按服务商，跨轮保存）；Mock 模式各个适配器各管各的，用场景时钟，不影响别的场景。
  let localUntil = 0;
  const cooldown: Cooldown = opts.cooldown ?? (opts.real
    ? { active: () => coolingDown("exchange"), start: (ms) => coolDown("exchange", ms) }
    : { active: () => now() < localUntil, start: (ms) => (localUntil = Math.max(localUntil, now() + ms)) });
  const rank = (fallback: ExchangePriority) => PRIORITY_RANK[opts.priority ?? fallback];
  const call = async (method: "GET" | "POST", path: string, params: Record<string, string>, trade: boolean, priority: ExchangePriority) => {
    if (cooldown.active()) throw new Deferred("exchange rate-limited");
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
      priority: rank(priority),
    });
  };
  /** 发请求并按 BN-01 解析；-1003 记 5 分钟冷却后抛 Deferred（任务记推迟，第四次审查 F10）。 */
  const send = async (method: "GET" | "POST", path: string, params: Record<string, string> = {}, opts2: { trade?: boolean; priority: ExchangePriority }) => {
    const res = await call(method, path, params, opts2.trade ?? false, opts2.priority);
    const parsed = parseBinance(res);
    if (!parsed.ok && parsed.failure.kind === "rate-limited") {
      cooldown.start(RATE_LIMIT_PAUSE_MS);
      throw new Deferred("exchange rate-limited (-1003)");
    }
    return { res, parsed };
  };
  const json = async <T,>(p: Promise<{ parsed: Parsed<unknown> }>, map: (v: unknown) => T): Promise<Parsed<T>> => {
    const { parsed } = await p;
    return parsed.ok ? { ok: true, value: map(parsed.value) } : parsed;
  };
  const adapter: ExchangeAdapter = {
    real: opts.real,
    withPriority: (priority) => createExchange(transport, { ...opts, priority, cooldown }),
    permissions: (which = "trade") => json(send("GET", "/sapi/v1/account/apiRestrictions", {}, { trade: which === "trade", priority: "pre-order" }), parsePermissions),
    rules: () => json(send("GET", "/sapi/v1/equity/market/exchangeInfo", { symbol: FIXED_ORDER.symbol }, { priority: "pre-order" }), (v) => parseExchangeInfo(v)),
    async quote() {
      const { res, parsed } = await send("GET", "/sapi/v1/equity/market/quote", { symbol: FIXED_ORDER.symbol }, { priority: "market" });
      if (res.status === 200 && res.text.trim() === "") return { ok: true, value: null };
      return parsed.ok ? { ok: true, value: parseQuote(res) } : parsed;
    },
    balances: () => json(send("POST", "/sapi/v1/asset/get-funding-asset", {}, { priority: "pre-order" }), parseBalances),
    async corpActions() {
      const rows: CorpActions["rows"] = [];
      let params: Record<string, string> = { symbol: FIXED_ORDER.symbol };
      for (let page = 0; page < 20; page++) {
        const { parsed } = await send("GET", "/sapi/v1/equity/corp-action/history", params, { priority: "pre-order" });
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
      // 发单前一刻的复核（plan 1.4、1.5、2.6 第 2 项，第四次审查 F1）：放在所有本地检查之后、请求之前，离发出最近。
      // 暂停直接查数据库：系统状态与没处理的暂停指令合在一起，读不到按全停；买入停买、全停都拦，卖出只有全停拦。
      let level: "none" | "buy" | "all";
      try {
        level = await gate.db((db) => effectivePause(db, gate.scope), { readOnly: true });
      } catch {
        level = "all";
      }
      if (level === "all") throw new OrderBlockedError("paused-all");
      if (level === "buy" && order.side === "BUY") throw new OrderBlockedError("paused-buy");
      // 锁最后看：数据库断线或锁丢了就立即停发（plan 1.4）。
      let held = false;
      try {
        held = (await gate.ensureRunnerLock()) === true;
      } catch {
        held = false;
      }
      if (!held) throw new OrderBlockedError("runner-lock-lost");
      const params = Object.fromEntries(Object.entries(req).map(([k, v]) => [k, String(v)]));
      const parsed = parseBinance(await call("POST", "/sapi/v1/equity/order/place", params, true, "pre-order"));
      if (!parsed.ok && parsed.failure.kind === "rate-limited") {
        // BN-19：下单请求遇到限频按"不明"处理，按同一编号查单；同时停 5 分钟。
        cooldown.start(RATE_LIMIT_PAUSE_MS);
        return { ok: false, failure: { kind: "unknown", reason: "rate-limited" } };
      }
      if (!parsed.ok) return parsed;
      const outcome = parsePlace(parsed.value);
      return outcome ? { ok: true, value: outcome } : { ok: false, failure: { kind: "unknown", reason: "place-shape" } };
    },
    orderDetail: (clientOrderId) => json(send("GET", "/sapi/v1/equity/order/detail", { clientOrderId }, { priority: "pre-order" }), parseOrderDetail),
    async cancelOrder(clientOrderId) {
      const { parsed } = await send("POST", "/sapi/v1/equity/order/cancel", { clientOrderId }, { trade: true, priority: "pre-order" });
      if (!parsed.ok) return parsed;
      return { ok: true, value: { accepted: (parsed.value as { status?: unknown })?.status === "S" } };
    },
    async tradeHistory(startTime, endTime) {
      const pages: unknown[] = [];
      for (let page = 1; page <= 50; page++) {
        const { parsed } = await send("GET", "/sapi/v1/equity/trade/history", { startTime: String(startTime), endTime: String(endTime), page: String(page), limit: "100" }, { priority: "pre-order" });
        if (!parsed.ok) return parsed;
        pages.push(parsed.value);
        const r = collectTrades(pages);
        // 取满了，或已经看出这批数据不可信（总数变了、某行股数价格不对）：再翻也补不全，停在这里，complete 为假。
        if (r.complete || r.broken) return { ok: true, value: { trades: r.trades, complete: r.complete } };
        const rows = (parsed.value as { rows?: unknown[] })?.rows;
        if (!Array.isArray(rows) || rows.length === 0) return { ok: true, value: { trades: r.trades, complete: false } };
      }
      const r = collectTrades(pages);
      return { ok: true, value: { trades: r.trades, complete: r.complete } };
    },
    depositConfig: () => json(send("GET", "/sapi/v1/capital/config/getall", {}, { priority: "deposit" }), (v) => parseDepositConfig(v)),
    async depositHistory(startTime, endTime) {
      // 一次最多 1000 条（BD-03）：收满一页就按 offset 接着翻，直到某页不满；翻到上限还满着就判读不全，不当查完（第四次审查 F5）。
      // 记录按时间倒序，翻页期间来了新充值只会让后面的页重复出现旧记录，按充值编号去重。
      const seen = new Map<string, Deposit>();
      const unnamed: Deposit[] = [];
      for (let page = 0; page < MAX_DEPOSIT_PAGES; page++) {
        const params = { coin: "USDC", startTime: String(startTime), endTime: String(endTime), includeSource: "false", offset: String(page * DEPOSIT_PAGE_LIMIT), limit: String(DEPOSIT_PAGE_LIMIT) };
        const { parsed } = await send("GET", "/sapi/v1/capital/deposit/hisrec", params, { priority: "deposit" });
        if (!parsed.ok) return parsed;
        const list = parsed.value;
        if (!Array.isArray(list) || list.some((d) => !d || typeof d !== "object" || Array.isArray(d))) return { ok: false, failure: { kind: "malformed" } };
        for (const d of parseDepositHistory(list)) {
          if (d.id === "") unnamed.push(d);
          else if (!seen.has(d.id)) seen.set(d.id, d);
        }
        if (list.length < DEPOSIT_PAGE_LIMIT) return { ok: true, value: [...seen.values(), ...unnamed] };
      }
      return { ok: false, failure: { kind: "malformed" } };
    },
  };
  return adapter;
}
