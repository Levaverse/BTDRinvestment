import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { applyVariant, loadScenario, mergeMocks, resolveValues, type Scenario, type ScenarioStep } from "./scenario";

// 交易场景前后一致（地基返修 a6）：锁定用例要求下单的那一步，正确实现也得真能下单。
// 按 plan 2.6：发单前 30 分钟内有完整扫描回执（第 5 项）、IEX 报价不超过 2 分钟（第 8 项）、账实相符（第 10 项）；
// 按 plan 2.7：每张单有自己的交易所订单号，成交按 executionId 去重；按 plan 2.8：子账户 USDC 合计 = 期初 + 计入的跟投本金 − 买入成交额和费用 + 已到账的卖出所得。
// 卖出所得按下一个交易日到账（T+1）计；同一天的卖出所得还在"未到账"，不在余额接口的 free 里。
// 读法和 src/lib/debug/run.ts 一致：步骤里的 "~clock" 按场景时钟解析；步骤的 Mock 按请求键整条覆盖场景的。
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const D = (v: unknown) => new Decimal(String(v));
const QUOTE = "GET alpaca /v2/stocks/quotes/latest";
const FUNDING = "POST /sapi/v1/asset/get-funding-asset";
const DETAIL = "GET /sapi/v1/equity/order/detail";
const PLACE = "POST /sapi/v1/equity/order/place";
const TRADES = "GET /sapi/v1/equity/trade/history";

const ctx = (s: Scenario) => ({ scope: "e2e-a6", clock: s.clock, refs: {} as Record<string, string>, data: s.data });
function step(s: Scenario, name: string): ScenarioStep {
  const t = s.steps.find((x) => x.name === name);
  if (!t) throw new Error(`${s.name} 没有步骤 ${name}`);
  return t;
}
const at = (s: Scenario, t: ScenarioStep) => Date.parse(t.clock ? resolveValues(t.clock, ctx(s)) : s.clock);
const exchange = (s: Scenario, t: ScenarioStep) => obj(resolveValues(mergeMocks(s.mocks, t.mocks ?? {}), ctx(s)).exchange);
const market = (s: Scenario, t: ScenarioStep) => obj(resolveValues(mergeMocks(s.mocks, t.mocks ?? {}), ctx(s)).market);
/** 一个请求键的响应正文：数组取最后一条（终态），也可以按 match 取。 */
function body(mocks: Obj, key: string, match?: string): Obj {
  const e = mocks[key];
  if (Array.isArray(e)) {
    const list = e.map(obj);
    const hit = match === undefined ? list.at(-1) : list.find((x) => x.match === match);
    return obj(hit?.body);
  }
  return obj(obj(e).body);
}
function quoteAgeSeconds(s: Scenario, t: ScenarioStep): number {
  const q = obj(obj(obj(obj(market(s, t)[QUOTE]).body).quotes).BTDR);
  return (at(s, t) - Date.parse(String(q.t))) / 1000;
}
function fundingTotal(s: Scenario, t: ScenarioStep): string {
  const e = obj(exchange(s, t)[FUNDING]).body;
  const usdc = (Array.isArray(e) ? e : []).map(obj).find((r) => r.asset === "USDC") ?? {};
  return D(usdc.free ?? 0).plus(D(usdc.locked ?? 0)).plus(D(usdc.freeze ?? 0)).toFixed(2);
}
const ledgerTotal = (rows: Obj[]) => rows.reduce((p, r) => p.plus(D(r.available)), new Decimal(0)).toFixed(2);
/** 这一步运行时已经灌进去的扫描回执：场景种子加上这一步及之前各步的种子。 */
function receiptsBy(s: Scenario, t: ScenarioStep): Obj[] {
  const upto = s.steps.slice(0, s.steps.indexOf(t) + 1);
  return resolveValues([...(s.seed.scan_receipts ?? []), ...upto.flatMap((x) => x.seed?.scan_receipts ?? [])], ctx(s));
}
function scanReady(s: Scenario, t: ScenarioStep): boolean {
  if (t.jobs.includes("disclosures.scan")) return true;
  const now = at(s, t);
  return receiptsBy(s, t).some((r) => r.complete === true && r.all_judged === true && now >= Date.parse(String(r.scanned_at)) && now - Date.parse(String(r.scanned_at)) <= 30 * 60_000);
}
/** 一笔成交后的余额：成交额加手续费从余额里扣。 */
const afterBuy = (before: string, d: Obj) => D(before).minus(D(d.filledQty).mul(D(d.avgFilledPrice))).minus(D(d.fee)).toFixed(2);
const afterSell = (before: string, d: Obj) => D(before).plus(D(d.filledQty).mul(D(d.avgFilledPrice))).minus(D(d.fee)).toFixed(2);
/** 持有人账本应有的可用现金：本金减去分摊到他名下的买入金额和手续费。 */
function ledgerFromHistory(s: Scenario): Record<string, string> {
  const lock = (s.seed.follow_locks ?? []).find((l) => l.is_current === true) ?? {};
  const out: Record<string, Decimal> = {};
  for (const sh of (Array.isArray(lock.shares) ? lock.shares : []).map(obj)) out[String(sh.holder)] = D(sh.principal);
  for (const a of s.seed.follow_allocations ?? []) out[String(a.holder)] = (out[String(a.holder)] ?? new Decimal(0)).minus(D(a.amount)).minus(D(a.fee));
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.toFixed(2)]));
}

describe("a6 交易场景：下单那一步的前提成立", () => {
  it("F1 trading-partial 次日、trading-two-failures 第二次、trading-follow-chain 买入前 30 分钟内有完整扫描", () => {
    const bad: string[] = [];
    for (const [n, k] of [["trading-partial", "next-day"], ["trading-two-failures", "second"], ["trading-follow-chain", "buy"]] as const) {
      const s = loadScenario(n);
      if (!scanReady(s, step(s, k))) bad.push(n);
    }
    expect(bad).toEqual([]);
  });

  it("F1 trading-follow-chain 买入那一步自己跑扫描（只预置起点），EDGAR Mock 列出的就是已预置的那份披露", () => {
    const s = loadScenario("trading-follow-chain");
    const t = step(s, "buy");
    expect(t.jobs.indexOf("disclosures.scan")).toBeGreaterThanOrEqual(0);
    expect(t.jobs.indexOf("disclosures.scan")).toBeLessThan(t.jobs.indexOf("trading.buy"));
    const sub = obj(obj(obj(obj(resolveValues(mergeMocks(s.mocks, t.mocks ?? {}), ctx(s)).edgar)["GET /submissions"]).body).filings);
    const recent = obj(sub.recent);
    expect(recent.accessionNumber).toEqual((s.seed.disclosures ?? []).map((d) => d.accession));
  });

  it("F2 trading-expiry 确认卖出、赎回卖出两步的 IEX 报价不超过 2 分钟", () => {
    const s = loadScenario("trading-expiry");
    for (const t of s.steps) {
      const age = quoteAgeSeconds(s, t);
      expect(age, t.name).toBeGreaterThanOrEqual(0);
      expect(age, t.name).toBeLessThanOrEqual(120);
    }
  });

  it("F3 trading-expiry 确认卖出按确认的股数全成；两张卖单的订单号、成交编号各不相同；赎回卖出卖 A 剩下的股数", () => {
    const s = loadScenario("trading-expiry");
    const sell = exchange(s, step(s, "sell"));
    const redeem = exchange(s, step(s, "redeem"));
    const cmd = obj((s.seed.commands ?? [])[0]?.payload);
    expect(body(sell, DETAIL).filledQty).toBe(cmd.shares);
    const execs = [sell, redeem].map((m) => obj((body(m, TRADES).rows as unknown[])[0]).executionId);
    expect(new Set(execs).size).toBe(2);
    expect(new Set([sell, redeem].map((m) => body(m, PLACE).orderId)).size).toBe(2);
    expect(new Set([sell, redeem].map((m) => body(m, DETAIL).orderId))).toEqual(new Set([sell, redeem].map((m) => body(m, PLACE).orderId)));
    // 确认卖出对整个仓位生效（plan 2.5）：99 股里卖 33 股，A 按 1/3 卖 11 股，剩 22 股由到期赎回卖出。
    const a = (s.seed.holder_ledger ?? []).find((r) => r.holder === "@follower-a") ?? {};
    expect(D(body(redeem, DETAIL).filledQty).toFixed(0)).toBe(D(a.shares).minus(D(cmd.shares).div(3)).toFixed(0));
  });

  it("附带 trading-expiry 买入被拒只能是因为授权到期：轮次在有效期内，档位还有可买的钱", () => {
    const s = loadScenario("trading-expiry");
    const today = s.clock.slice(0, 10);
    const d = (s.seed.decisions ?? [])[0] ?? {};
    expect(String(d.decision_date) <= today && today <= String(d.valid_until)).toBe(true);
    expect((s.seed.buy_rounds ?? []).some((r) => r.decision_id === d.id && r.tier === d.tier && String(r.opened_on) <= today && today <= String(r.expires_on))).toBe(true);
    expect((s.seed.order_intents ?? []).filter((o) => o.intent_key === d.tier)).toEqual([]);
  });

  // 地基返修收尾：锁定用例 trading:pool-allocation（a5 F15）在同一个运行里先跑 buy 步、再跑 sell 步，
  // 所以确认卖出从变体 confirmed-sell 挪进基础步骤；买入那一步没变，锁定用例的买入断言在 sell 步之前核对。
  it("F5 trading-pool：先买 99 股，再按确认卖出整个仓位，前提都成立", () => {
    const s = loadScenario("trading-pool");
    expect(Object.keys(s.variants)).toEqual([]);
    expect(s.steps.map((t) => t.name)).toEqual(["buy", "sell"]);
    const buy = step(s, "buy");
    const sell = step(s, "sell");
    expect(buy).toMatchObject({ name: "buy", jobs: ["trading.recover", "trading.buy"] });
    expect(buy.seed).toBeUndefined();
    expect(sell.jobs).toEqual(["trading.recover", "trading.sell"]);
    const proposal = (sell.seed?.sell_proposals ?? [])[0] ?? {};
    const cmd = (sell.seed?.commands ?? [])[0] ?? {};
    expect(obj(cmd.payload).shares).toBe(proposal.shares);
    expect(proposal.shares).toBe(body(exchange(s, buy), DETAIL).filledQty);
    const m = exchange(s, sell);
    expect(body(m, DETAIL).filledQty).toBe(proposal.shares);
    expect(D(body(m, DETAIL).avgFilledPrice).gte(D(proposal.price_floor))).toBe(true);
    expect(body(m, PLACE).orderId).not.toBe(body(exchange(s, buy), PLACE).orderId);
    expect(obj((body(m, TRADES).rows as unknown[])[0]).executionId).not.toBe(obj((body(exchange(s, buy), TRADES).rows as unknown[])[0]).executionId);
    expect(fundingTotal(s, sell)).toBe(afterBuy(fundingTotal(s, buy), body(exchange(s, buy), DETAIL)));
    expect(quoteAgeSeconds(s, sell)).toBeLessThanOrEqual(120);
    const t = at(s, sell);
    expect(Date.parse(resolveValues(String(cmd.verified_at), ctx(s)))).toBeLessThanOrEqual(t);
    expect(Date.parse(resolveValues(String(proposal.valid_until), ctx(s)))).toBeGreaterThan(t);
  });

  it("F15 trading-redeem-sell、trading-redeem-guard#buy-paused、trading-expiry：账本可用合计等于交易所余额，也等于本金减去已分摊的买入", () => {
    const bad: unknown[] = [];
    for (const [n, v] of [["trading-redeem-sell", undefined], ["trading-redeem-guard", "buy-paused"], ["trading-expiry", undefined]] as const) {
      const s = applyVariant(loadScenario(n), v);
      const ledger = s.seed.holder_ledger ?? [];
      const full = fundingTotal(s, s.steps[0] as ScenarioStep);
      if (D(ledgerTotal(ledger)).minus(D(full)).abs().gt(0.02)) bad.push([n, ledgerTotal(ledger), full]);
      const want = ledgerFromHistory(s);
      for (const r of ledger) if (D(r.available).toFixed(2) !== want[String(r.holder)]) bad.push([n, r.holder, r.available, want[String(r.holder)]]);
    }
    expect(bad).toEqual([]);
  });

  it("F15 trading-redeem-sell 第二天的余额含前一天已到账的卖出所得", () => {
    const s = loadScenario("trading-redeem-sell");
    const close = body(exchange(s, step(s, "day-1-close")), DETAIL);
    expect(fundingTotal(s, step(s, "day-1"))).toBe(ledgerTotal(s.seed.holder_ledger ?? []));
    expect(fundingTotal(s, step(s, "day-1-close"))).toBe(fundingTotal(s, step(s, "day-1")));
    expect(fundingTotal(s, step(s, "day-2"))).toBe(afterSell(fundingTotal(s, step(s, "day-1")), close));
  });

  it("F16 trading-partial：次日可用资金等于首单成交 25 股后的余额 923.62", () => {
    const s = loadScenario("trading-partial");
    const first = body(obj(s.mocks.exchange), DETAIL);
    expect(fundingTotal(s, step(s, "next-day"))).toBe(afterBuy("1000.00", first));
    expect(fundingTotal(s, step(s, "next-day"))).toBe("923.62");
    const next = exchange(s, step(s, "next-day"));
    expect(body(next, PLACE).orderId).not.toBe(body(obj(s.mocks.exchange), PLACE).orderId);
    expect(body(next, DETAIL).orderId).toBe(body(next, PLACE).orderId);
  });

  it("F17 trading-trial-partial：首日卖出时余额等于试单买入 5 股后的 984.58，之后含已到账的卖出所得", () => {
    const s = loadScenario("trading-trial-partial");
    const buy = body(exchange(s, step(s, "buy-cancel")), DETAIL);
    expect(fundingTotal(s, step(s, "sell-day-1"))).toBe(afterBuy("1000.00", buy));
    expect(fundingTotal(s, step(s, "sell-day-1"))).toBe("984.58");
    const sold = body(exchange(s, step(s, "sell-day-2")), DETAIL, "clientOrderId=trial-sell-1-");
    for (const n of ["sell-day-2", "sell-day-3", "sell-day-4"]) expect(fundingTotal(s, step(s, n)), n).toBe(afterSell("984.58", sold));
  });

  it("F18 trading-follow-chain：赎回卖出前子账户余额为 1351.00，买卖两张单的订单号不同；之后各步含已到账的卖出所得", () => {
    const s = loadScenario("trading-follow-chain");
    const buy = exchange(s, step(s, "buy"));
    const sell = exchange(s, step(s, "redeem-sell"));
    expect(fundingTotal(s, step(s, "buy"))).toBe("1500.00");
    expect(fundingTotal(s, step(s, "redeem-sell"))).toBe(afterBuy("1500.00", body(buy, DETAIL)));
    expect(fundingTotal(s, step(s, "redeem-sell"))).toBe("1351.00");
    expect(body(sell, PLACE).orderId).not.toBe(body(buy, PLACE).orderId);
    expect(body(sell, DETAIL).orderId).toBe(body(sell, PLACE).orderId);
    for (const n of ["settle", "rerun"]) expect(fundingTotal(s, step(s, n)), n).toBe(afterSell("1351.00", body(sell, DETAIL)));
    expect(quoteAgeSeconds(s, step(s, "redeem-sell"))).toBeLessThanOrEqual(120);
  });

  it("F19 trading-full-chain：重跑时 IEX 报价不超过 2 分钟，余额是买入后的 902.23", () => {
    const s = loadScenario("trading-full-chain");
    const t = step(s, "rerun");
    const age = quoteAgeSeconds(s, t);
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThanOrEqual(120);
    expect(fundingTotal(s, t)).toBe(afterBuy(fundingTotal(s, step(s, "buy")), body(exchange(s, step(s, "buy")), DETAIL)));
    expect(fundingTotal(s, t)).toBe("902.23");
  });
});

describe("trading-follow-chain 只预置起点和外部 Mock（第五轮审查 F2，计划 4.5）", () => {
  const s = loadScenario("trading-follow-chain");
  const WEB_TABLES = ["follow_claims", "commands", "command_secrets", "redemptions", "redeem_nonces"];
  it("起点和每一步都不预置跟投登记、指令、动态码、赎回、一次性编号：它们由锁定用例经 W-35、W-36、W-37 提交", () => {
    expect(WEB_TABLES.filter((t) => t in s.seed)).toEqual([]);
    expect(s.steps.flatMap((st) => WEB_TABLES.filter((t) => t in (st.seed ?? {})).map((t) => `${st.name}:${t}`))).toEqual([]);
  });
  it("给网页提交留出的两步不跑任务：start 在场景时钟（登记时刻 16:00，认领窗口 15:40–17:00），redeem-open 在 2027-03-01 15:00:30（赎回的提交时刻）", () => {
    expect(s.clock).toBe("2027-02-01T16:00:00Z");
    expect(s.clockIsNow).toBe(false);
    expect(step(s, "start")).toMatchObject({ jobs: [] });
    expect(step(s, "start").clock).toBeUndefined();
    expect(step(s, "redeem-open")).toMatchObject({ jobs: [], clock: "2027-03-01T15:00:30.000Z" });
    const order = s.steps.map((x) => x.name);
    expect(order.indexOf("start")).toBe(0);
    expect(order.indexOf("claim")).toBeLessThan(order.indexOf("moved-in"));
    expect(order.indexOf("redeem-open")).toBe(order.indexOf("redeem") - 1);
  });
  it("子账户充值记录就是用例在指令里填的那笔（txId 0xd7…），转入的是这条链的 USDC", () => {
    const deposits = obj(s.mocks.exchange)["GET /sapi/v1/capital/deposit/hisrec"] as { body: Obj[] };
    expect(deposits.body.map((d) => [d.txId, d.coin, d.network, d.amount])).toEqual([["0x" + "d7".repeat(32), "USDC", "BASE", "500"]]);
  });
});
