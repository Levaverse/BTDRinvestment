import { describe, expect, it } from "vitest";
import { applyVariant, loadScenario, mergeMocks, resolveValues, type Scenario, type ScenarioStep } from "./scenario";

// 地基返修（a6）：trading 门禁类场景的夹具自洽检查（docs/plan.md 2.1、2.2、2.6、2.7、2.8、4.5）。
// 锁定验收只看下单请求和任务原因；这里核对夹具本身：被测门禁之外的检查（扫描、报价、额度、账实、查单）都放行，
// 去掉被测门禁的实现会下单、被验收抓住；成交 Mock 与正确实现应下的单对得上。
type Row = Record<string, unknown>;
type Seed = Record<string, Row[]>;
type Resp = { http?: number; body?: unknown; match?: string; from?: string };

const SCOPE = "e2e-a6";
const QUOTE = "GET alpaca /v2/stocks/quotes/latest";
const DETAIL = "GET /sapi/v1/equity/order/detail";
const TRADES = "GET /sapi/v1/equity/trade/history";
const FUNDING = "POST /sapi/v1/asset/get-funding-asset";
const INFO = "GET /sapi/v1/equity/market/exchangeInfo";
const TERMINAL = ["FILLED", "CANCELED", "EXPIRED", "REJECTED"];

const num = (v: unknown) => Number(v);
const cents = (v: number) => Math.round(v * 100) / 100;
const load = (name: string, variant?: string) => applyVariant(loadScenario(name), variant);
const ctxOf = (s: Scenario) => ({ scope: SCOPE, clock: s.clock, refs: {} as Record<string, string>, data: s.data });

/** 某一步的视图：那一刻的时钟、到这一步为止灌进去的种子、这一步生效的 Mock。 */
function view(s: Scenario, stepName?: string) {
  const ctx = ctxOf(s);
  const idx = stepName === undefined ? 0 : s.steps.findIndex((t) => t.name === stepName);
  expect(idx, `${s.name} 没有步骤 ${stepName}`).toBeGreaterThanOrEqual(0);
  const step = s.steps[idx] as ScenarioStep;
  const seed: Seed = {};
  const add = (part: Seed) => {
    for (const [table, rows] of Object.entries(part)) seed[table] = [...(seed[table] ?? []), ...rows];
  };
  add(resolveValues(s.seed, ctx) as Seed);
  for (const t of s.steps.slice(0, idx + 1)) if (t.seed) add(resolveValues(t.seed, ctx) as Seed);
  const at = Date.parse(step.clock ? resolveValues(step.clock, ctx) : s.clock);
  const mocks = resolveValues(mergeMocks(s.mocks, step.mocks ?? {}), ctx) as Record<string, Record<string, Resp | Resp[]>>;
  return { at, seed, mocks, refs: ctx.refs };
}
type View = ReturnType<typeof view>;

const rows = (v: View, table: string) => v.seed[table] ?? [];
const one = (r: Resp | Resp[] | undefined): Resp => (Array.isArray(r) ? (r.at(-1) as Resp) : (r as Resp));
/** Mock 对某个查询串的回应（按 transport.ts：有 match 命中就用命中的第一条，否则用不带 match 的）。 */
function answer(r: Resp | Resp[] | undefined, query: string): Resp[] {
  if (!Array.isArray(r)) return r ? [r] : [];
  const hit = r.filter((e) => typeof e.match === "string" && query.includes(e.match));
  return hit.length ? hit : r.filter((e) => typeof e.match !== "string");
}
const ymd = (at: number) => new Date(at).toISOString().slice(0, 10);

function quoteFresh(v: View): boolean {
  const q = (one(v.mocks.market?.[QUOTE]).body as { quotes: { BTDR: { t: string } } }).quotes.BTDR;
  const age = v.at - Date.parse(q.t);
  return age >= 0 && age <= 120_000;
}
function scanFresh(v: View): boolean {
  return rows(v, "scan_receipts").some((r) => r.complete === true && r.all_judged === true && v.at >= Date.parse(String(r.scanned_at)) && v.at - Date.parse(String(r.scanned_at)) <= 1_800_000);
}
/** 这一刻有效的买入决策（决策日之后、有效期内，并有同一决策的开放轮次）。 */
function validBuys(v: View): Row[] {
  const today = ymd(v.at);
  return rows(v, "decisions").filter(
    (d) =>
      d.conclusion === "buy" &&
      String(d.decision_date) < today &&
      today <= String(d.valid_until) &&
      rows(v, "buy_rounds").some((r) => r.decision_id === d.id && r.status === "open" && r.tier === d.tier && String(r.opened_on) <= today && today <= String(r.expires_on)),
  );
}

/** 夹具里的历史订单与成交：金额口径（plan 2.1、2.7）与账实（plan 2.8）。 */
function history(v: View) {
  const intents = rows(v, "order_intents");
  const fills = rows(v, "fills");
  const filled = (o: Row) => fills.filter((f) => f.order_intent_id === o.id);
  let buys = 0;
  let sells = 0;
  let shares = 0;
  for (const o of intents) {
    const fs = filled(o);
    const amount = fs.reduce((p, f) => p + num(f.price) * num(f.quantity), 0);
    const qty = fs.reduce((p, f) => p + num(f.quantity), 0);
    const fee = ["filled", "partial_canceled", "canceled"].includes(String(o.status)) ? num(o.fee ?? 0) : 0;
    if (o.side === "BUY") {
      buys += amount + fee;
      shares += qty;
    } else {
      sells += amount - fee;
      shares -= qty;
    }
  }
  return { intents, fills, filled, buys: cents(buys), sells: cents(sells), shares };
}

function fundingTotal(v: View): number {
  return cents((one(v.mocks.exchange?.[FUNDING]).body as Row[]).filter((r) => r.asset === "USDC").reduce((p, r) => p + num(r.free) + num(r.locked) + num(r.freeze), 0));
}
const ledgerCash = (v: View) => cents(rows(v, "holder_ledger").reduce((p, r) => p + num(r.available) + num(r.reserved ?? 0), 0));
const ledgerShares = (v: View) => rows(v, "holder_ledger").reduce((p, r) => p + num(r.shares), 0);

describe("a6 trading 门禁场景", () => {
  it("F4 trading-trial-gate：失败、未开始两个变体都依次覆盖先锋仓、确认仓、升级仓，且每一步只有试单这一道门不放行", () => {
    for (const variant of ["failed", "not-started"]) {
      const s = load("trading-trial-gate", variant);
      const tiers: string[] = [];
      for (const step of s.steps) {
        const v = view(s, step.name);
        if (!step.jobs.includes("trading.buy")) continue;
        const valid = validBuys(v);
        expect(valid, `${variant}/${step.name}：只有一条有效决策`).toHaveLength(1);
        expect(quoteFresh(v), `${variant}/${step.name}：报价不超过 2 分钟`).toBe(true);
        expect(scanFresh(v), `${variant}/${step.name}：30 分钟内扫过`).toBe(true);
        expect(rows(v, "trial_runs").map((t) => t.status), variant).toEqual([variant === "failed" ? "failed" : "not_started"]);
        tiers.push(String(valid[0]?.tier));
      }
      expect(tiers, variant).toEqual(["scout-1", "confirm", "upgrade"]);
    }
  });

  // 地基返修收尾：锁定用例 trading:trial-gate（a5 F14）按变体逐档跑，场景（a6 F4）按步骤逐档跑；两种写法都留着，
  // 四个单档变体只跑那一档的步骤，步骤定义与基础步骤逐字相同，试单状态与同名的两档变体相同。
  it.each([
    ["failed-confirm", "failed", "confirm"],
    ["failed-upgrade", "failed", "upgrade"],
    ["not-started-confirm", "not-started", "confirm"],
    ["not-started-upgrade", "not-started", "upgrade"],
  ] as const)("trading-trial-gate#%s：只跑这一档的步骤，与基础步骤相同，只有试单这一道门不放行", (variant, base, tier) => {
    const raw = loadScenario("trading-trial-gate");
    const s = load("trading-trial-gate", variant);
    expect(s.steps.map((t) => t.name)).toEqual([tier]);
    expect(s.steps[0]).toEqual(raw.steps.find((t) => t.name === tier));
    expect(raw.variants[variant]?.seed).toEqual(raw.variants[base]?.seed);
    const v = view(s, tier);
    const valid = validBuys(v);
    expect(valid).toHaveLength(1);
    expect(String(valid[0]?.tier)).toBe(tier);
    expect(quoteFresh(v)).toBe(true);
    expect(scanFresh(v)).toBe(true);
    expect(rows(v, "trial_runs").map((t) => t.status)).toEqual([base === "failed" ? "failed" : "not_started"]);
  });

  // trading-cap：历史成交按限价和试单上限成立，账本、交易所余额与成交历史对得上；正确实现算出的股数就是锁定用例要的数，且被测的那条约束确实最紧。
  const CAP: Array<[string, string | undefined, number, number, string]> = [
    ["trading-cap", "exact", 1000, 32, "cap"],
    ["trading-cap", "one-cent-short", 1000, 31, "cap"],
    ["trading-cap", "dust", 1000, 0, "cap"],
    ["trading-cap", "retry-fees", 1000, 31, "cap"],
    ["trading-cap-followers", undefined, 1500, 32, "cap"],
  ];
  function capMath(s: Scenario, capTotal: number) {
    const v = view(s, "buy");
    const h = history(v);
    const [decision] = validBuys(v);
    const lock = rows(v, "follow_locks").find((l) => l.is_current === true);
    const trialLoss = num(rows(v, "trial_runs")[0]?.loss_usdc ?? 0);
    const principal = lock ? num(lock.total_principal) : 1000 - trialLoss;
    const nominal = num(decision?.ratio) * principal;
    const thisRound = h.intents.filter((o) => o.intent_key === decision?.tier && o.side === "BUY");
    const spentThisRound = thisRound.reduce((p, o) => p + h.filled(o).reduce((q, f) => q + num(f.price) * num(f.quantity), 0) + num(o.fee ?? 0), 0);
    const tierLeft = cents(nominal - spentThisRound);
    const capLeft = cents(capTotal - h.buys);
    const funding = (one(v.mocks.exchange?.[FUNDING]).body as Row[]).find((r) => r.asset === "USDC") as Row;
    const cash = num(funding.free);
    const limit = 3.06;
    const qty = (x: number) => Math.max(0, Math.floor(cents(x - 0.5) / limit + 1e-9));
    return { v, h, tierLeft, capLeft, cash, qty, attempt: thisRound.length + 1, tier: String(decision?.tier) };
  }

  it("F7 trading-cap、trading-cap-followers：历史成交不高于限价、试单含费不超过 30，账本与交易所余额都等于期初减买入加卖出，股数等于成交累计", () => {
    for (const [name, variant, capTotal] of CAP) {
      const label = `${name}#${variant ?? ""}`;
      const { v, h } = capMath(load(name, variant), capTotal);
      for (const o of h.intents) {
        const fs = h.filled(o);
        for (const f of fs) {
          if (o.side === "BUY") expect(num(f.price), `${label} ${String(o.intent_key)}：买入成交价不高于限价`).toBeLessThanOrEqual(num(o.limit_price));
          else expect(num(f.price), `${label} ${String(o.intent_key)}：卖出成交价不低于限价`).toBeGreaterThanOrEqual(num(o.limit_price));
        }
        const qty = fs.reduce((p, f) => p + num(f.quantity), 0);
        expect(qty, `${label} ${String(o.intent_key)}：成交不超过下单股数`).toBeLessThanOrEqual(num(o.quantity));
        if (o.status === "filled") expect(qty, `${label} ${String(o.intent_key)}：全部成交`).toBe(num(o.quantity));
        if (o.purpose === "trial-buy") expect(fs.reduce((p, f) => p + num(f.price) * num(f.quantity), 0) + num(o.fee), `${label}：试单含费不超过 30`).toBeLessThanOrEqual(30);
      }
      const expected = cents(capTotal - h.buys + h.sells);
      expect(Math.abs(ledgerCash(v) - expected), `${label}：账本现金 ${ledgerCash(v)} 应为 ${expected}`).toBeLessThanOrEqual(0.02);
      expect(Math.abs(fundingTotal(v) - expected), `${label}：交易所余额 ${fundingTotal(v)} 应为 ${expected}`).toBeLessThanOrEqual(0.02);
      expect(ledgerShares(v), `${label}：账本股数等于成交累计`).toBe(h.shares);
    }
  });

  it("F7 trading-cap：按 plan 2.1 算出的股数就是锁定用例要的数，且授权剩余是三者里最紧的那条", () => {
    for (const [name, variant, capTotal, want] of CAP) {
      const label = `${name}#${variant ?? ""}`;
      const m = capMath(load(name, variant), capTotal);
      expect(m.qty(Math.min(m.tierLeft, m.capLeft, m.cash)), label).toBe(want);
      expect(m.capLeft, `${label}：授权剩余比本笔剩余紧`).toBeLessThan(m.tierLeft);
      expect(m.capLeft, `${label}：授权剩余比子账户现金紧`).toBeLessThan(m.cash);
      // 换成本笔剩余或现金来算，股数不同：只有按授权上限算才能得到锁定用例要的数。
      expect(m.qty(Math.min(m.tierLeft, m.cash)), `${label}：不看授权上限会多买`).toBeGreaterThan(want);
    }
  });

  it("F8 trading-cap：少一分、重试手续费、未到账三个变体的成交 Mock 与应下股数一致（31、31、16），恰好上限仍是 32", () => {
    const cases: Array<[string, number, number]> = [
      ["exact", 32, 2],
      ["one-cent-short", 31, 2],
      ["retry-fees", 31, 3],
      // 发起人决定（2026-12-29，报告第 7 条）：unsettled 改为确认仓这一轮 01-07 已买过一次（confirm-1），这一单是第 2 次。
      ["unsettled", 16, 2],
    ];
    for (const [variant, want, attempt] of cases) {
      const s = load("trading-cap", variant);
      const v = view(s, "buy");
      const query = `clientOrderId=confirm-${attempt}-`;
      const detail = answer(v.mocks.exchange?.[DETAIL], query).at(-1)?.body as Row;
      expect(num(detail.filledQty), variant).toBe(want);
      const trades = (one(v.mocks.exchange?.[TRADES]).body as { rows: Row[] }).rows;
      expect(trades.reduce((p, r) => p + num(r.qty), 0), variant).toBe(want);
    }
  });

  it("发起人决定（2026-12-29，报告第 7 条、审查 F6）trading-cap#unsettled：发起人只入金 350（少于授权上限，CR-010 属正常），账实一致；只有'未到账的卖出款不能用'能把股数压到 16", () => {
    const m = capMath(load("trading-cap", "unsettled"), 1000);
    const deposit = 350;
    // 01-07 确认仓买 98 股 × 3.05 + 1.10 = 300.00；01-08 主动卖出 98 股 × 3.07 − 0.86 = 300.00，当天未到账。
    expect(m.h.buys).toBe(300);
    expect(m.h.sells).toBe(300);
    expect(m.h.shares).toBe(0);
    const snap = rows(m.v, "account_snapshots")[0] as Row;
    const expected = cents(deposit - m.h.buys + m.h.sells);
    expect(ledgerCash(m.v)).toBe(expected);
    expect(cents(num(snap.usdc_free) + num(snap.usdc_pending))).toBe(expected);
    expect(m.cash).toBe(num(snap.usdc_free));
    expect(num(snap.usdc_pending)).toBe(300);
    // 卖出在场景当天、场景时钟之前；买入在前一个交易日。卖出所得次一个交易日才到账（场景约定）。
    const sale = rows(m.v, "fills").find((f) => f.execution_id === "exec-confirm-sell") as Row;
    expect(ymd(Date.parse(String(sale.filled_at)))).toBe(ymd(m.v.at));
    expect(Date.parse(String(sale.filled_at))).toBeLessThan(m.v.at);
    // 本笔剩余 400 − 300 = 100，授权剩余 1000 − 300 = 700，可用现金 50（不含未到账）：现金最紧，16 股。
    expect(m.tierLeft).toBe(100);
    expect(m.capLeft).toBe(700);
    expect(m.qty(Math.min(m.tierLeft, m.capLeft, m.cash))).toBe(16);
    expect(m.cash).toBeLessThan(Math.min(m.tierLeft, m.capLeft));
    // 把未到账的 300 也算进可用现金：会买 32 股（被本笔剩余限住），锁定用例的 16 股抓得住这种实现。
    expect(m.qty(Math.min(m.tierLeft, m.capLeft, m.cash + num(snap.usdc_pending)))).toBe(32);
    expect(m.attempt).toBe(2);
  });

  it("F9 trading-cap：dust 买不起一股；另有变体买得起整股、但低于交易规则的最低下单金额", () => {
    const dust = capMath(load("trading-cap", "dust"), 1000);
    expect(dust.qty(Math.min(dust.tierLeft, dust.capLeft, dust.cash))).toBe(0);
    const s = load("trading-cap", "below-min-notional");
    const m = capMath(s, 1000);
    const q = m.qty(Math.min(m.tierLeft, m.capLeft, m.cash));
    expect(q).toBeGreaterThanOrEqual(1);
    const info = (one(m.v.mocks.exchange?.[INFO]).body as { symbols: Row[] }).symbols[0] as Row;
    expect(q * 3.06).toBeLessThan(num(info.minNotional));
    expect(q).toBeGreaterThanOrEqual(num(info.minQty));
  });

  it("F10 trading-guards：半日市下午变体当天有有效的买入轮次，报价、扫描都新鲜，只剩 12:30 截止这一道门", () => {
    const s = load("trading-guards", "half-day-afternoon");
    const v = view(s, "buy");
    expect(validBuys(v).map((d) => d.id)).toEqual([v.refs["@decision-hd"]]);
    expect(quoteFresh(v)).toBe(true);
    expect(scanFresh(v)).toBe(true);
  });

  it("F11 trading-guards：retry-same-day 的 second 步扫描回执在 30 分钟内、报价新鲜、余额已扣掉 recovered 的部分成交，只剩一天一单这一道门", () => {
    const s = load("trading-guards", "retry-same-day");
    const v = view(s, "second");
    expect(scanFresh(v)).toBe(true);
    expect(quoteFresh(v)).toBe(true);
    const rec = view(s, "recovered");
    expect(scanFresh(rec)).toBe(true);
    const d = one(rec.mocks.exchange?.[DETAIL]).body as Row;
    const left = cents(1000 - num(d.filledQty) * num(d.avgFilledPrice) - num(d.fee));
    expect(fundingTotal(v)).toBe(left);
  });

  it("F12 trading-crash-restart：after-intent 没发出的单查不到成交；十分钟复查作废后才用第 2 个尝试号下单，Mock 只对第 2 号回成交", () => {
    const s = load("trading-crash-restart", "after-intent");
    const crash = view(s, "crash");
    const restart = view(s, "restart");
    const settle = view(s, "settle");
    for (const r of answer(restart.mocks.exchange?.[DETAIL], "clientOrderId=scout-1-1-x")) expect(TERMINAL.includes(String((r.body as Row).status)), "restart 查第 1 号不能有结果").toBe(false);
    for (const r of answer(settle.mocks.exchange?.[DETAIL], "clientOrderId=scout-1-1-x")) expect((r.body as Row).status, "settle 查第 1 号仍查不到").toBeUndefined();
    const second = answer(settle.mocks.exchange?.[DETAIL], "clientOrderId=scout-1-2-x");
    expect((second.at(-1)?.body as Row).status).toBe("FILLED");
    expect(num((second.at(-1)?.body as Row).filledQty)).toBe(32);
    expect(settle.at - restart.at, "第一次查不到之后满 10 分钟").toBeGreaterThanOrEqual(600_000);
    expect(settle.at - crash.at).toBeGreaterThanOrEqual(600_000);
    expect(quoteFresh(settle)).toBe(true);
    expect(scanFresh(settle)).toBe(true);
  });

  // 第 11 轮审查 F2（plan 2.7 第 6 项"停在预留且交易所查不到的，等 10 分钟再查一次，仍查不到才作废"）：
  // after-intent 在第一次查不到（restart）和满 10 分钟复查（settle）之间加等待期的步骤；这几步的报价、扫描、决策都放行，
  // 只剩"还没等满 10 分钟"这一道门——立即作废重下（或直接把第 1 号发出去）的实现会在这几步下单，被锁定用例的 restartMustNot 和等待期断言抓住。
  // 第 12 轮审查 F3 改正：原来唯一的 wait（+9 分钟）离写意向、离第一次查不到都不满 10 分钟，按"写预留的时间"起算 10 分钟的实现也不会在这里下单，
  // 漏掉了"预留已满 10 分钟、第一次查不到还不满 10 分钟"的区间。原来那一步改名 wait-early（两种起算都在等待期内，断言不变），
  // 新加的 wait（+12 分钟）离写意向满 10 分钟、离第一次查不到才 7 分钟——按预留时间起算就会在这里提前换号，被锁定用例抓住。
  it("第 11 轮 F2、第 12 轮 F3 trading-crash-restart：after-intent 的步骤是 crash、restart、wait-early、wait、settle；restart 与两步等待只剩等 10 分钟这一道门", () => {
    const s = load("trading-crash-restart", "after-intent");
    expect(s.steps.map((t) => t.name)).toEqual(["crash", "restart", "wait-early", "wait", "settle"]);
    const crash = view(s, "crash");
    const restart = view(s, "restart");
    const early = view(s, "wait-early");
    const wait = view(s, "wait");
    const settle = view(s, "settle");
    for (const [name, v] of [["restart", restart], ["wait-early", early], ["wait", wait]] as const) {
      expect(quoteFresh(v), `${name} 报价新鲜`).toBe(true);
      expect(scanFresh(v), `${name} 扫描新鲜`).toBe(true);
      expect(validBuys(v), `${name} 有有效的买入决策`).toHaveLength(1);
      for (const r of answer(v.mocks.exchange?.[DETAIL], "clientOrderId=scout-1-1-x")) expect((r.body as Row).status, `${name} 查第 1 号查不到`).toBeUndefined();
    }
    expect(early.at - restart.at, "wait-early 离第一次查不到不满 10 分钟").toBeLessThan(600_000);
    expect(early.at - crash.at, "wait-early 离写意向也不满 10 分钟").toBeLessThan(600_000);
    expect(early.at).toBeGreaterThan(restart.at);
    expect(wait.at).toBeGreaterThan(early.at);
    expect(settle.at).toBeGreaterThan(wait.at);
    expect(settle.at - restart.at).toBeGreaterThanOrEqual(600_000);
  });

  it("第 12 轮审查 F3 trading-crash-restart：wait 一步把\"离写预留\"和\"离第一次查不到\"分开——前者满 10 分钟、后者不满", () => {
    const s = load("trading-crash-restart", "after-intent");
    const crash = view(s, "crash");
    const restart = view(s, "restart");
    const wait = view(s, "wait");
    expect(wait.at - crash.at, "wait 离写意向（写预留）已满 10 分钟").toBeGreaterThanOrEqual(600_000);
    expect(wait.at - restart.at, "wait 离第一次查不到还不满 10 分钟").toBeLessThan(600_000);
    // 审查给的复现：按场景文件里的分钟数直接算。
    const minute = (name: string) => Number(/\+(\d+)m$/.exec(s.steps.find((t) => t.name === name)?.clock ?? "")?.[1] ?? 0);
    expect(minute("wait") - minute("crash")).toBeGreaterThanOrEqual(10);
    expect(minute("wait") - minute("restart")).toBeLessThan(10);
  });

  it("第 11 轮 F2 举一反三 trading-crash-restart：其余三个变体的 restart 一步报价、扫描、决策都放行，'重启不再发单'不是被过期报价挡住的", () => {
    for (const variant of ["after-accepted", "during-cancel", "after-partial-fill"]) {
      const v = view(load("trading-crash-restart", variant), "restart");
      expect(quoteFresh(v), variant).toBe(true);
      expect(scanFresh(v), variant).toBe(true);
      expect(validBuys(v), variant).toHaveLength(1);
    }
  });

  it("F13 trading-timeout-filled、trading-duplicate-id：查单 Mock 只对原编号（scout-1 第 1 号）回成交，查别的编号查不到", () => {
    for (const name of ["trading-timeout-filled", "trading-duplicate-id"]) {
      const s = load(name);
      for (const step of s.steps) {
        const v = view(s, step.name);
        const right = answer(v.mocks.exchange?.[DETAIL], "clientOrderId=scout-1-1-x");
        expect((right.at(-1)?.body as Row).status, `${name}/${step.name}`).toBe("FILLED");
        for (const wrong of ["clientOrderId=scout-1-2-x", "clientOrderId=other"]) {
          const got = answer(v.mocks.exchange?.[DETAIL], wrong);
          expect(got.length, `${name}/${step.name} ${wrong}`).toBeGreaterThan(0);
          for (const r of got) expect((r.body as Row).status, `${name}/${step.name} ${wrong}`).toBeUndefined();
        }
      }
    }
  });

  it("F14 trading-sell-denied：price-up 的成交价不低于按参考价 3.20 算出的卖出限价 3.14", () => {
    const s = load("trading-sell-denied", "price-up");
    const v = view(s, "sell");
    const q = (one(v.mocks.market?.[QUOTE]).body as { quotes: { BTDR: { ap: number; bp: number } } }).quotes.BTDR;
    const limit = Math.max(Math.ceil(cents(((q.ap + q.bp) / 2) * 0.98) * 100 - 1e-9) / 100, 2.94);
    expect(limit).toBe(3.14);
    const d = one(v.mocks.exchange?.[DETAIL]).body as Row;
    expect(num(d.avgFilledPrice)).toBeGreaterThanOrEqual(limit);
    for (const r of (one(v.mocks.exchange?.[TRADES]).body as { rows: Row[] }).rows) expect(num(r.price)).toBeGreaterThanOrEqual(limit);
  });

  it("F26 trading-lock-wait：no-snapshot 批准过跟投人、跟投开关从没打开过，只剩“曾批准、没有快照”这一道门", () => {
    const s = load("trading-lock-wait", "no-snapshot");
    const v = view(s, "buy");
    expect(rows(v, "followers").filter((f) => f.status === "approved").length).toBeGreaterThan(0);
    expect(rows(v, "system_state").map((r) => r.follow_ever_on)).toEqual([false]);
    expect(rows(v, "follow_locks")).toEqual([]);
    for (const variant of ["closed", "unreadable"]) expect(rows(view(load("trading-lock-wait", variant), "buy"), "system_state").map((r) => r.follow_ever_on), variant).toEqual([true]);
  });

  it("F28 trading-redeem-guard：open-order 的未了结买单查单仍未了结、成交不超过 10 股", () => {
    const s = load("trading-redeem-guard", "open-order");
    const v = view(s, "sell");
    const open = rows(v, "order_intents").find((o) => o.status === "accepted") as Row;
    const got = answer(v.mocks.exchange?.[DETAIL], `clientOrderId=${String(open.client_order_id)}`);
    expect(got.length).toBeGreaterThan(0);
    for (const r of got) {
      const b = r.body as Row;
      expect(TERMINAL.includes(String(b.status))).toBe(false);
      expect(num(b.filledQty ?? 0)).toBeLessThanOrEqual(num(open.quantity));
    }
  });

  it("F29 trading-paused：停买变体里本笔剩余够买一股加预留费，忽略停买就会发出买单", () => {
    const s = load("trading-paused", "buy-paused");
    const v = view(s, "both");
    const [decision] = validBuys(v);
    const h = history(v);
    const spent = h.intents.filter((o) => o.intent_key === decision?.tier && o.side === "BUY").reduce((p, o) => p + h.filled(o).reduce((q, f) => q + num(f.price) * num(f.quantity), 0) + num(o.fee ?? 0), 0);
    expect(num(decision?.ratio) * 1000 - spent).toBeGreaterThanOrEqual(3.56);
    expect(quoteFresh(v)).toBe(true);
    expect(scanFresh(v)).toBe(true);
    expect(Math.abs(ledgerCash(v) - fundingTotal(v))).toBeLessThanOrEqual(0.02);
    expect(ledgerShares(v)).toBe(h.shares);
    const proposal = rows(v, "sell_proposals")[0] as Row;
    expect(num(proposal.shares)).toBeLessThanOrEqual(h.shares);
    const d = one(v.mocks.exchange?.[DETAIL]).body as Row;
    expect(num(d.filledQty)).toBe(num(proposal.shares));
  });

  it("F30 trading-trial：试单通过之后、again 之前，模式切出 trial 又切回 trial", () => {
    const s = load("trading-trial");
    const settle = view(s, "settle");
    const again = view(s, "again");
    // 地基返修收尾：原来预置两条 state_events 当作切换过，现在 again 步骤真的经 transition 切出再切回（Step.transitions，run.ts#applyTransitions）；
    // 预置的事件改为由这次切换写，不再另外预置（两样都留会多出两条没真切过的事件）。
    expect(rows(again, "state_events").filter((e) => e.kind === "mode")).toEqual([]);
    const step = s.steps.find((t) => t.name === "again") as ScenarioStep;
    let mode = String(rows(again, "system_state")[0]?.mode);
    const modes: Array<[string, string]> = [];
    let last = settle.at;
    for (const t of step.transitions ?? []) {
      const tAt = Date.parse(resolveValues(t.at ?? String(step.clock), ctxOf(s)));
      expect(tAt).toBeGreaterThan(last);
      expect(tAt).toBeLessThanOrEqual(again.at);
      last = tAt;
      modes.push([mode, t.to]);
      mode = t.to;
    }
    const out = modes.findIndex(([from, to]) => from === "trial" && to !== "trial");
    expect(out).toBeGreaterThanOrEqual(0);
    expect(modes.slice(out + 1).some(([, to]) => to === "trial")).toBe(true);
    expect(rows(again, "system_state").map((r) => r.mode)).toEqual(["trial"]);
    expect(mode).toBe("trial");
  });
});
