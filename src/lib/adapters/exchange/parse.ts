import Decimal from "decimal.js";
import { midAndSpread } from "../market/parse";
import { parseJson } from "../transport";
import type { HttpResponse } from "../http";

// 币安美股与充值接口的解析（docs/provider-variants.md 第 1、12 节）。纯函数：真实与 Mock 共用。
export type Failure =
  | { kind: "error"; code: number | null; msg: string }
  | { kind: "signature-rejected" }
  | { kind: "disclaimer-required" }
  | { kind: "duplicate-client-id" }
  | { kind: "unknown"; reason: string }
  | { kind: "region-restricted" }
  | { kind: "rate-limited" }
  | { kind: "cancel-in-progress" }
  | { kind: "malformed" };

export type Parsed<T> = { ok: true; value: T } | { ok: false; failure: Failure };

const UNKNOWN_CODES = new Set([-1006, -1007]);

/** BN-01：HTTP 200 且没有 code 字段才算成功；其余一律当失败。451、超时、限频各自归类。 */
export function parseBinance(res: HttpResponse): Parsed<unknown> {
  if (res.timedOut) return { ok: false, failure: { kind: "unknown", reason: "timeout" } };
  if (res.status === 451) return { ok: false, failure: { kind: "region-restricted" } };
  const json = parseJson(res.text);
  const body = json.ok ? json.value : null;
  const code = body && typeof body === "object" && !Array.isArray(body) && "code" in body ? Number((body as { code: unknown }).code) : null;
  if (code !== null) {
    const msg = String((body as { msg?: unknown }).msg ?? "");
    if (code === -1022) return { ok: false, failure: { kind: "signature-rejected" } };
    if (code === 486410) return { ok: false, failure: { kind: "disclaimer-required" } };
    if (code === 486449) return { ok: false, failure: { kind: "duplicate-client-id" } };
    if (code === 486446) return { ok: false, failure: { kind: "cancel-in-progress" } };
    if (code === -1003) return { ok: false, failure: { kind: "rate-limited" } };
    if (UNKNOWN_CODES.has(code)) return { ok: false, failure: { kind: "unknown", reason: `code ${code}` } };
    return { ok: false, failure: { kind: "error", code, msg: msg.slice(0, 120) } };
  }
  if (res.status !== 200) return { ok: false, failure: { kind: "error", code: null, msg: `http ${res.status}` } };
  if (!json.ok) return { ok: false, failure: { kind: "malformed" } };
  return { ok: true, value: json.value };
}

/** BN-03：ipRestrict 必须为真，其余五项必须为假；缺任何一个字段也拒绝。 */
export const PERMISSION_FIELDS = ["enableWithdrawals", "enableInternalTransfer", "permitsUniversalTransfer", "enableMargin", "enableFutures"] as const;
export type Permissions = { tradeable: boolean; problems: string[] };
export function parsePermissions(body: unknown): Permissions {
  const problems: string[] = [];
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.ipRestrict !== true) problems.push(typeof b.ipRestrict === "boolean" ? "ip-not-restricted" : "ipRestrict-missing");
  for (const f of PERMISSION_FIELDS) {
    if (typeof b[f] !== "boolean") problems.push(`${f}-missing`);
    else if (b[f] === true) problems.push(`${f}-enabled`);
  }
  return { tradeable: problems.length === 0, problems };
}

/** BN-05：只有 BUY_SELL 才买；SELL 只卖；空数组、缺字段都不下单。 */
export type SymbolRules = { canBuy: boolean; canSell: boolean; stepSize: string; minQty: string; minNotional: string } | null;
export function parseExchangeInfo(body: unknown, symbol = "BTDR"): SymbolRules {
  const list = (body as { symbols?: unknown })?.symbols;
  if (!Array.isArray(list)) return null;
  const s = list.find((x) => (x as { symbol?: unknown })?.symbol === symbol) as Record<string, unknown> | undefined;
  if (!s) return null;
  const dec = (v: unknown) => (typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? v : null);
  const step = dec(s.stepSize);
  const minQty = dec(s.minQty);
  const minNotional = dec(s.minNotional);
  if (!step || !minQty || !minNotional || typeof s.tradability !== "string") return null;
  const t = s.tradability;
  return { canBuy: t === "BUY_SELL", canSell: t === "BUY_SELL" || t === "SELL", stepSize: step, minQty, minNotional };
}

/** BN-06：空内容、缺一边、数量为 0、买价不低于卖价都不可用；没有时间字段。 */
export type Quote = { bid: string; ask: string; mid: string; spreadPct: string };
export function parseQuote(res: HttpResponse): Quote | null {
  if (res.status !== 200 || res.text.trim() === "") return null;
  const json = parseJson(res.text);
  if (!json.ok) return null;
  const q = json.value as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? new Decimal(v) : null);
  const bid = num(q.bidPrice);
  const ask = num(q.askPrice);
  const bq = num(q.bidQty);
  const aq = num(q.askQty);
  if (!bid || !ask || !bq || !aq || bid.lte(0) || ask.lte(0) || bq.lte(0) || aq.lte(0) || bid.gte(ask)) return null;
  // 中间价、价差不提前舍入（plan 2.1、2.6 第 8 项，第四次审查 F2）；整分的中间价仍写成 "3.00"。
  return { bid: bid.toFixed(), ask: ask.toFixed(), ...midAndSpread(bid, ask) };
}

/** BN-07、BN-08：限价单的固定组合；带 notional 或漏写 tokenize 在发出前就拦下。 */
export const FIXED_ORDER = { symbol: "BTDR", type: "LIMIT", timeInForce: "DAY", tradingSession: "RTH", quoteAsset: "USDC", walletType: "CARD", tokenize: false } as const;
export type OrderRequest = typeof FIXED_ORDER & { side: "BUY" | "SELL"; price: string; quantity: string; clientOrderId: string };
export function validateOrderRequest(o: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const [k, v] of Object.entries(FIXED_ORDER)) if (o[k] !== v) problems.push(`${k}-must-be-${String(v)}`);
  if ("notional" in o) problems.push("notional-not-allowed");
  if (!["BUY", "SELL"].includes(String(o.side))) problems.push("side");
  if (typeof o.price !== "string" || !/^\d+\.\d{2}$/.test(o.price)) problems.push("price-2-decimals");
  if (typeof o.quantity !== "string" || !/^\d+$/.test(o.quantity) || o.quantity === "0") problems.push("whole-shares");
  if (typeof o.clientOrderId !== "string" || !/^[a-zA-Z0-9-_]{32,36}$/.test(o.clientOrderId)) problems.push("client-order-id");
  return problems;
}

/** BN-10：S 只当作已受理，F 也要按自己的编号查一次单。 */
export type PlaceOutcome = { status: "accepted"; orderId: string | null } | { status: "check"; orderId: string | null };
export function parsePlace(body: unknown): PlaceOutcome | null {
  const b = body as { status?: unknown; orderId?: unknown };
  const orderId = typeof b?.orderId === "string" ? b.orderId : null;
  if (b?.status === "S") return { status: "accepted", orderId };
  if (b?.status === "F") return { status: "check", orderId };
  return null;
}

/** BN-12、BN-13：七种状态；其他值按"不明"；数量、均价、费用按十进制字符串，缺失不当 0。 */
export const KNOWN_STATUSES = ["NEW", "ACCEPTED", "PARTIALLY_FILLED", "FILLED", "CANCELED", "EXPIRED", "REJECTED"] as const;
export const TERMINAL_STATUSES = new Set(["FILLED", "CANCELED", "EXPIRED", "REJECTED"]);
export type OrderDetail = { orderId: string | null; status: (typeof KNOWN_STATUSES)[number] | "UNKNOWN"; terminal: boolean; filledQty: string | null; avgPrice: string | null; fee: string | null; filledValue: string | null };
export function parseOrderDetail(body: unknown): OrderDetail {
  const b = (body ?? {}) as Record<string, unknown>;
  const dec = (v: unknown) => (typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? v : null);
  const status = KNOWN_STATUSES.includes(b.status as never) ? (b.status as OrderDetail["status"]) : "UNKNOWN";
  const filledQty = dec(b.filledQty);
  const avgPrice = dec(b.avgFilledPrice);
  return {
    orderId: typeof b.orderId === "string" ? b.orderId : null,
    status,
    terminal: TERMINAL_STATUSES.has(status),
    filledQty,
    avgPrice,
    fee: dec(b.fee),
    filledValue: filledQty && avgPrice ? new Decimal(filledQty).mul(avgPrice).toFixed(2) : null,
  };
}

/**
 * BN-15：成交分页，翻到取满 total。每页都要有非负整数的 total，且各页一致（总数变了说明翻页期间有新成交或返回不可信）；
 * 每一行都要有成交编号、正的十进制股数与价格。任何一处不对都不算完整，broken 为真（再翻也补不全，第四次审查 F4）。
 */
export type Trade = { executionId: string; qty: string; price: string };
const POSITIVE_DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const positive = (v: unknown): v is string => typeof v === "string" && POSITIVE_DECIMAL.test(v) && new Decimal(v).gt(0);
export function collectTrades(pages: unknown[]): { trades: Trade[]; complete: boolean; broken?: boolean } {
  const out = new Map<string, Trade>();
  let total: number | null = null;
  let broken = pages.length === 0;
  for (const p of pages) {
    const page = (p && typeof p === "object" && !Array.isArray(p) ? p : {}) as { total?: unknown; rows?: unknown };
    if (typeof page.total !== "number" || !Number.isSafeInteger(page.total) || page.total < 0 || (total !== null && page.total !== total) || !Array.isArray(page.rows)) {
      broken = true;
      continue;
    }
    total = page.total;
    for (const r of page.rows as unknown[]) {
      const row = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
      if (typeof row.executionId !== "string" || row.executionId === "" || !positive(row.qty) || !positive(row.price)) {
        broken = true;
        continue;
      }
      const seen = out.get(row.executionId);
      // 同一个成交编号两次给出不同的股数或价格：以哪一条为准都说不清。
      if (seen && (seen.qty !== row.qty || seen.price !== row.price)) broken = true;
      out.set(row.executionId, { executionId: row.executionId, qty: row.qty, price: row.price });
    }
  }
  const trades = [...out.values()];
  const complete = !broken && total !== null && trades.length === total;
  return broken ? { trades, complete: false, broken: true } : { trades, complete };
}

/** BN-16、BD-07：USDC 从余额读；能否读到股票持仓待验，读不到就是 null（改用成交累计），不当 0 股。出现别的代币另外列出。 */
export type Balances = { usdcFree: string | null; usdcLocked: string | null; shares: string | null; tokens: string[] };
export function parseBalances(body: unknown): Balances {
  const list = Array.isArray(body) ? (body as Array<Record<string, unknown>>) : [];
  const usdc = list.find((a) => a.asset === "USDC");
  const eq = list.find((a) => a.asset === "EQ_BTDR");
  const tokens = list.map((a) => String(a.asset ?? "")).filter((a) => a !== "USDC" && a !== "EQ_BTDR" && a !== "");
  const dec = (v: unknown) => (typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? v : null);
  return { usdcFree: usdc ? dec(usdc.free) : null, usdcLocked: usdc ? dec(usdc.locked) : null, shares: eq ? dec(eq.free) : null, tokens };
}

/** BN-17：公司行动按 nextTime、nextId 翻页；有新记录就全停。 */
export type CorpActions = { rows: Array<Record<string, unknown>>; next: { time: number; id: string } | null; malformed?: boolean };
export function parseCorpActions(body: unknown): CorpActions {
  // rows 必须是数组：HTTP 200 的 {}、null 或别的形状判不了"没有公司行动"，不能当成功空页（plan 1.5、BN-17，第四次审查 F3）。
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray((body as { rows?: unknown }).rows)) return { rows: [], next: null, malformed: true };
  const b = body as Record<string, unknown>;
  const rows = b.rows as Array<Record<string, unknown>>;
  const next = typeof b.nextTime === "number" && typeof b.nextId === "string" ? { time: b.nextTime, id: b.nextId } : null;
  // 只有一半分页信息（只有 nextTime 或只有 nextId）、或类型不对：读不出是不是还有下一页（第三次审查 F7）。
  const partial = next === null && (b.nextTime !== undefined && b.nextTime !== null || b.nextId !== undefined && b.nextId !== null);
  return { rows, next, malformed: partial || rows.some((r) => !r || typeof r !== "object" || Array.isArray(r)) };
}

/** BD-02：每条网络的充值设置；缺字段按不能存处理。 */
export type NetworkConfig = {
  network: string; depositable: boolean; contractAddress: string | null; reason: string | null; depositDust: string | null; withdrawMultiple: string | null; withdrawFee: string | null;
  /** E1b 返修（l1，G-g2-07）：这条链现在能不能提现（withdrawEnable）；只认布尔 true/false，缺或别的写法为 null（按"不能提现"处理）。 */
  withdrawEnable: boolean | null;
};
export function parseDepositConfig(body: unknown, coin = "USDC"): NetworkConfig[] {
  const list = Array.isArray(body) ? body : [body];
  const entry = list.find((c) => (c as { coin?: unknown })?.coin === coin) as { networkList?: unknown } | undefined;
  const networks = Array.isArray(entry?.networkList) ? (entry.networkList as Array<Record<string, unknown>>) : [];
  return networks.map((n) => {
    const contract = typeof n.contractAddress === "string" && n.contractAddress !== "" ? n.contractAddress : null;
    let reason: string | null = null;
    if (n.depositEnable !== true) reason = "deposit-disabled";
    else if (n.busy !== false) reason = "busy";
    else if (!contract) reason = "no-contract";
    return {
      network: String(n.network ?? ""), depositable: reason === null, contractAddress: contract, reason,
      depositDust: typeof n.depositDust === "string" ? n.depositDust : null, withdrawMultiple: typeof n.withdrawIntegerMultiple === "string" ? n.withdrawIntegerMultiple : null,
      // 各链的提现费（plan 2.9 算应付要用），只认十进制字符串，其余记 null（调用方按"读不到"处理，不自己写死）。
      withdrawFee: typeof n.withdrawFee === "string" && /^\d+(\.\d+)?$/.test(n.withdrawFee) ? n.withdrawFee : null,
      withdrawEnable: typeof n.withdrawEnable === "boolean" ? n.withdrawEnable : null,
    };
  });
}

/** BD-03 到 BD-06：只认 status 1 且 travelRuleStatus 0、带充值地址的链上充值；6 先等；0 等下一轮；7、8、2 不计入；金额必须是十进制字符串；站内转账不计入；不看 sourceAddress。 */
export type DepositVerdict = "credit" | "wait" | "review" | "ignore";
export type Deposit = { id: string; amount: string | null; coin: string; network: string; txId: string; address: string | null; status: number; verdict: DepositVerdict; reason: string | null };
export function parseDepositHistory(body: unknown): Deposit[] {
  const list = Array.isArray(body) ? (body as Array<Record<string, unknown>>) : [];
  return list.map((d) => {
    const amount = typeof d.amount === "string" && /^\d+(\.\d+)?$/.test(d.amount) ? d.amount : null;
    const status = typeof d.status === "number" ? d.status : -1;
    const txId = String(d.txId ?? "");
    const address = typeof d.address === "string" && d.address !== "" ? d.address : null;
    let verdict: DepositVerdict = "credit";
    let reason: string | null = null;
    const missing = ["id", "txId", "coin", "network"].filter((k) => typeof d[k] !== "string" || d[k] === "");
    if (txId.startsWith("Off-chain transfer")) [verdict, reason] = ["ignore", "off-chain"];
    // 缺充值编号、交易编号、币种或网络的记录核对不了，待核实；不是 USDC 的不计入（plan 2.9、W-25，第三次审查 F2）。
    else if (missing.length) [verdict, reason] = ["review", `missing-${missing.join("-")}`];
    else if (d.coin !== "USDC") [verdict, reason] = ["review", "not-usdc"];
    else if (amount === null) [verdict, reason] = ["review", "amount-not-string"];
    else if (status === 0) [verdict, reason] = ["wait", "pending"];
    else if (status === 6) [verdict, reason] = ["wait", "credited-locked"];
    else if (status !== 1) [verdict, reason] = ["review", `status-${status}`];
    else if (d.travelRuleStatus !== 0) [verdict, reason] = ["review", "travel-rule"];
    // 充值地址要和链上核对的结果一致（BD-03、plan 2.9）：缺地址核对不了，不计入（第四次审查 F6）；地址原样交给调用方去比。
    else if (address === null) [verdict, reason] = ["review", "missing-address"];
    return { id: String(d.id ?? ""), amount, coin: String(d.coin ?? ""), network: String(d.network ?? ""), txId, address, status, verdict, reason };
  });
}

// ── E1b 返修（l1）：G-g2-07（发起人照推荐定：沿用计划 2.9 的交割与可提现双条件，V-10 确认只读取值，Mock 分别覆盖两个条件）──
// W-15 补充：能不能生成付款单（plan 2.9"卖出款交割、能提现之后，才生成付款单"）。只读，用已有的余额（balances）和充值设置（depositConfig）的结果判断：
//   1. 交割：资金账户里可用的 USDC（usdcFree，不含冻结、锁定）不少于这张单要提的钱（应付 + 这条链的提现费）——卖出款还没交割时不在可用里；
//   2. 能提现：这条链的 withdrawEnable 为 true（缺字段、为 false 都不行），而且提现费、提现精度都读得到（算应付、核对都要用）。
// 两条都满足才 ready；先判交割，再判能提现，原因分别是 not-settled、not-withdrawable；读不到余额或这条链的设置为 unreadable。
// 取值的口径（usdcFree 是否就是"已交割"、withdrawEnable 是否就是"能提现"）由 V-10 在真实账户上确认，结果写进 docs/field-notes.md；在那之前以合成样例为准。
export type WithdrawReadiness = { ready: true; need: string } | { ready: false; reason: "not-settled" | "not-withdrawable" | "unreadable"; need: string | null };
export function withdrawReadiness(input: { balances: Balances | null; network: NetworkConfig | null | undefined; amount: string }): WithdrawReadiness {
  const n = input.network;
  if (!n || n.withdrawFee === null || n.withdrawMultiple === null || !/^\d+(\.\d+)?$/.test(input.amount)) return { ready: false, reason: "unreadable", need: null };
  const need = new Decimal(input.amount).plus(n.withdrawFee).toFixed();
  const free = input.balances?.usdcFree ?? null;
  if (free === null || !/^\d+(\.\d+)?$/.test(free)) return { ready: false, reason: "unreadable", need };
  if (new Decimal(free).lt(need)) return { ready: false, reason: "not-settled", need };
  if (n.withdrawEnable !== true) return { ready: false, reason: "not-withdrawable", need };
  return { ready: true, need };
}
