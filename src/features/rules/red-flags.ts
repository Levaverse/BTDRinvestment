import Decimal from "decimal.js";
import { z } from "zod";
import { addTradingDays, easternDate } from "@/lib/calendar";
import type { RuleFact } from "@/lib/contracts/fact";
import type { Rules } from "@/lib/policy/rules";
import { type FactBook, type FactEvent, isTrue, numberOf, periodEnd } from "./facts-book";

// 四条红线（plan 2.4）。纯函数：输入事实和日期，输出今天成立的红线。只认已确认的事实。
//
// 事件身份（第 2 轮审查 F2、F4、F5，docs/decisions/rules.md"事件身份"）：
//   - 每条红线落在一个事件上，事件编号由事件本身的要素定（到期日、公告日期、扩额日期、报告季度、融资条款……），不随哪份披露重述它而变；
//   - 依据（basis）是让这个事件"这一段成立"开始的那份披露：倒着看完整历史，找到事件最近一次从不成立变成成立的时刻，取那一刻让判断改变的披露；
//     之后的重述、同值更正不动它，中间没有指向这个事件的否定记录也不动它；事件消失后再次成立，是新的一段，依据换成再次成立的那份披露，重新停买；
//   - 到期仍未交付这类由时间推动成立的，没有披露可指，用期限本身（phase1-due-2027-03-31）。
export type RedFlag = { code: "R1" | "R2" | "R3" | "R4"; basis: string; reason: string; /** 这条红线落在哪些事件上。 */ events: string[] };
/** 算不出来、只通知不触发的。 */
export type Notice = { eventKey: string; summary: string };

const num = z.coerce.string();
const Policy = z.object({
  R1: z.object({ phase1DueDate: z.string(), phase2DueDate: z.string(), delayDaysMax: num, lcDueDate: z.string() }),
  R2: z.object({ rateMinPct: num, year10UnpaidMaxPct: num, projectFinancingCapUsd: num, amortRatePct: num, amortYears: z.number().int() }),
  R3: z.object({ afterFullQuarters: num, offeringUsd: num }),
  R4: z.object({ lookbackTradingDays: z.number().int(), atmQuarterUsd: num }),
});
type Policy = z.infer<typeof Policy>;

/** 红线看的事实键；倒查历史时只在这些键有新披露的时刻停。 */
const KEYS: ReadonlySet<string> = new Set([
  "phase1_delivered", "phase2_delivered", "lc_effective", "phase1_delay_days",
  "financing_effective_rate_pct", "year10_unpaid_pct", "financing_total_usd",
  "rent_full_quarters", "operating_cash_ex_prepayments_usd", "operating_cash_flow_usd", "deferred_revenue_change_usd", "interest_expense_usd", "maintenance_capex_usd",
  "atm_quarter_net_usd", "other_offering", "offering_announced_on", "atm_new_or_expanded",
]);

/** 等额本息的年付款。 */
export function annualPayment(principal: Decimal.Value, ratePct: Decimal.Value, years: number): Decimal {
  const r = new Decimal(ratePct).div(100);
  return new Decimal(principal).mul(r).div(new Decimal(1).minus(new Decimal(1).plus(r).pow(-years)));
}

const filedOrder = (f: RuleFact) => (f.filedAt === null ? Infinity : Date.parse(f.filedAt));
const byFiled = (a: RuleFact, b: RuleFact) => filedOrder(a) - filedOrder(b) || (a.accession < b.accession ? -1 : a.accession > b.accession ? 1 : 0);

/**
 * 最近 tradingDays 个交易日内（含 day）公告的公开增发或可转债，按公告日期去重，每个日期取最早公布的那份（plan 2.3"大额低价增发"、2.4 R4）。
 * 日期读不出时按公布那天算，不漏掉一次增发。只看已确认的；之后的披露说"没有增发"盖不过它。
 */
export function offeringsWithin(book: FactBook, day: string, tradingDays: number): Map<string, RuleFact> {
  const start = addTradingDays(day, -(tradingDays - 1));
  const out = new Map<string, RuleFact>();
  for (const f of [...book.confirmed("offering_announced_on")].sort(byFiled)) {
    const on = /^\d{4}-\d{2}-\d{2}$/.test(f.value ?? "") ? (f.value as string) : f.filedAt ? easternDate(f.filedAt) : day;
    if (on >= start && !out.has(on)) out.set(on, f);
  }
  return out;
}

/**
 * 新申报或扩大随市增发额度的事件（R4）。事件编号按扩额日期（as_of），没写日期的按披露本身；同一次扩额的重述归到同一事件。
 * 完整历史里关于这次事件的最新一条还是"是"才算；没写日期的"否"不指向任何一次扩额，不动它（第 2 轮审查 F4）。
 * "新"按 R4 的回看窗口算：这一段成立的那份披露在最近 tradingDays 个交易日内（含 day）公布。
 */
export function atmExpansions(book: FactBook, day: string, tradingDays: number): FactEvent[] {
  const start = addTradingDays(day, -(tradingDays - 1));
  return book.events("atm_new_or_expanded").filter((e) => e.applies && (e.knownOn ?? day) >= start);
}

/** 某个事实的期间末日，读不出的排最前。 */
const endOf = (f: RuleFact) => periodEnd(f.period) ?? "";

/** R3 用来找"最新适用报告季度"的键：这一季报了其中任一项，这一季就是要核对的季度。 */
const R3_PERIOD_KEYS = ["rent_full_quarters", "operating_cash_ex_prepayments_usd", "operating_cash_flow_usd", "deferred_revenue_change_usd", "interest_expense_usd", "maintenance_capex_usd"];

/**
 * R3 要核对的季度（plan 2.4，第 2 轮审查 F3）：起租满两个完整季度的最早报告季度起，最新一个报了现金流或偿债数据的季度。
 * 先定季度，再在同一季度里取数；这一季缺数就通知，不退回上一季。期间读不出的起租事实只认同一期间。
 */
function r3Quarter(book: FactBook, minQuarters: Decimal.Value): { period: string; rents: RuleFact[] } | null {
  const rents = book.confirmed("rent_full_quarters").filter((f) => numberOf(f)?.gte(minQuarters));
  if (rents.length === 0) return null;
  const known = rents.map((f) => periodEnd(f.period)).filter((e): e is string => e !== null).sort();
  const from = known[0] ?? null;
  const periods = new Set(rents.map((f) => f.period));
  const candidates = R3_PERIOD_KEYS.flatMap((k) => book.confirmed(k)).filter((c) => {
    if (periods.has(c.period)) return true;
    const end = periodEnd(c.period);
    return from !== null && end !== null && end >= from;
  });
  candidates.sort((a, b) => (endOf(a) < endOf(b) ? -1 : endOf(a) > endOf(b) ? 1 : byFiled(a, b)));
  const last = candidates.at(-1);
  return last ? { period: last.period, rents } : null;
}

/** 某一时刻成立的一个事件。deps 是这次判断用到的披露，让判断改变的那份从里面取。 */
type Hit = { code: RedFlag["code"]; event: string; reason: string; deps: Array<RuleFact | null>; /** 由时间推动成立时的依据。 */ due?: string };

/** 某一时刻、按那一刻已公布的事实，哪些事件成立。 */
function hitsOn(p: Policy, book: FactBook, day: string): { hits: Hit[]; notices: Notice[] } {
  const hits: Hit[] = [];
  const notices: Notice[] = [];
  const from = (f: RuleFact) => book.origin(f).accession;
  const over = (key: string, hit: (v: Decimal) => boolean): RuleFact | null => {
    const f = book.latestConfirmed(key);
    const v = numberOf(f);
    return f && v && hit(v) ? f : null;
  };

  // R1：到期仍未交付、宣布推迟超过 90 天、信用证到期仍未生效，任一成立。
  const delivered = book.latestConfirmed("phase1_delivered");
  const due = (key: string, name: string, on: string, reason: string) => {
    const f = book.latestConfirmed(key);
    if (!isTrue(f) && day > on) hits.push({ code: "R1", event: `${name}-due-${on}`, due: `${name}-due-${on}`, deps: [f], reason });
  };
  due("phase1_delivered", "phase1", p.R1.phase1DueDate, `一期到 ${p.R1.phase1DueDate} 仍未交付`);
  due("phase2_delivered", "phase2", p.R1.phase2DueDate, `二期到 ${p.R1.phase2DueDate} 仍未交付`);
  due("lc_effective", "lc", p.R1.lcDueDate, `信用证到 ${p.R1.lcDueDate} 仍未披露生效`);
  const delay = isTrue(delivered) ? null : over("phase1_delay_days", (v) => v.gt(p.R1.delayDaysMax));
  if (delay) hits.push({ code: "R1", event: "phase1-delay", deps: [delay, delivered], reason: `公司宣布推迟 ${delay.value} 天` });

  // R2：不等 V-13（plan 4.4）。同一笔融资的条款算一个事件，数字改了仍越线的不是新事件。
  const rate = over("financing_effective_rate_pct", (v) => v.gte(p.R2.rateMinPct));
  if (rate) hits.push({ code: "R2", event: "financing-rate", deps: [rate], reason: `项目融资实际利率 ${rate.value}%` });
  const unpaid = over("year10_unpaid_pct", (v) => v.gt(p.R2.year10UnpaidMaxPct));
  if (unpaid) hits.push({ code: "R2", event: "financing-year10-unpaid", deps: [unpaid], reason: `第 10 年末未还本金 ${unpaid.value}%` });
  const total = over("financing_total_usd", (v) => v.gt(0) && new Decimal(p.R2.projectFinancingCapUsd).minus(annualPayment(v, p.R2.amortRatePct, p.R2.amortYears)).lte(0));
  if (total) hits.push({ code: "R2", event: "financing-payment", deps: [total], reason: `借款总额 ${total.value} 美元，年付款不低于 2.10 亿美元` });
  const financing = book.latestConfirmed("financing_total_usd") ?? book.latestConfirmed("financing_effective_rate_pct");
  if (financing && !numberOf(book.latestConfirmed("year10_unpaid_pct"))) {
    notices.push({ eventKey: `rules.unknown:r2:${from(financing)}`, summary: `R2 算不出还本节奏：披露 ${from(financing)} 没有第 10 年末未还本金` });
  }

  // R3：先定最新适用的报告季度（事件编号就是这一季），再在同一季度里比较现金流、利息、维护支出和增发。
  const quarter = r3Quarter(book, p.R3.afterFullQuarters);
  if (quarter) {
    const q = quarter.period;
    const explicit = book.inPeriod("operating_cash_ex_prepayments_usd", q);
    const ocf = book.inPeriod("operating_cash_flow_usd", q);
    const prepaid = book.inPeriod("deferred_revenue_change_usd", q);
    // 剔除客户预付款 = 经营现金流减去递延收入变动（plan 2.3）；两样缺一样就算不出。
    const derived = numberOf(ocf) && numberOf(prepaid) ? (numberOf(ocf) as Decimal).minus(numberOf(prepaid) as Decimal) : null;
    const cashValue = numberOf(explicit) ?? derived;
    const cashDeps = numberOf(explicit) ? [explicit] : [ocf, prepaid];
    const interestFact = book.inPeriod("interest_expense_usd", q);
    const interest = numberOf(interestFact);
    if (!cashValue) notices.push({ eventKey: `rules.unknown:r3-cash:${q}`, summary: `R3 算不出：${q} 没有剔除客户预付款的经营现金流（经营现金流或递延收入变动没披露），只通知，不触发` });
    else if (!interest) notices.push({ eventKey: `rules.unknown:r3-interest:${q}`, summary: `R3 算不出：${q} 没有披露利息` });
    else {
      const maintenanceFact = book.inPeriod("maintenance_capex_usd", q);
      const maintenance = numberOf(maintenanceFact);
      const atm = book.inPeriod("atm_quarter_net_usd", q);
      const other = book.inPeriod("other_offering", q);
      const offering = numberOf(atm)?.gt(p.R3.offeringUsd) ? atm : isTrue(other) ? other : null;
      if (offering && cashValue.lt(interest.plus(maintenance ?? 0))) {
        hits.push({
          // 起租季数也算：起租刚满两季那份披露让这一季开始适用时，它就是让判断改变的那份。
          code: "R3", event: `r3:${q}`, deps: [...quarter.rents, ...cashDeps, interestFact, maintenanceFact, offering],
          reason: `${q} 剔除预付款的经营现金流 ${cashValue.toFixed()} 低于利息加维护支出，且有增发${maintenance ? "" : "（维护支出没披露，只比利息）"}`,
        });
      }
    }
  }

  // R4：60 个交易日内公告公开增发或可转债（每个公告日期一个事件）；最近一季随市增发超过 1 亿（每季一个事件）；新申报或扩大额度（每次扩额一个事件）。
  for (const [on, f] of offeringsWithin(book, day, p.R4.lookbackTradingDays)) hits.push({ code: "R4", event: `offering:${on}`, deps: [f], reason: `${on} 公告公开增发或可转债` });
  const atm = over("atm_quarter_net_usd", (v) => v.gt(p.R4.atmQuarterUsd));
  if (atm) hits.push({ code: "R4", event: `atm-quarter:${atm.period}`, deps: [atm], reason: `${atm.period} 随市增发净筹 ${atm.value} 美元` });
  for (const e of atmExpansions(book, day, p.R4.lookbackTradingDays)) {
    hits.push({ code: "R4", event: `atm-expanded:${e.id}`, deps: [e.origin], reason: `新申报或扩大随市增发额度${e.origin.asOf ? `（${e.origin.asOf}）` : ""}` });
  }
  return { hits, notices };
}

/** 一次判断用到的披露里公布最晚的那份。 */
function newest(book: FactBook, deps: ReadonlyArray<RuleFact | null>): RuleFact | null {
  let best: RuleFact | null = null;
  for (const f of deps) {
    if (!f) continue;
    if (!best || book.filedMs(f) > book.filedMs(best) || (book.filedMs(f) === book.filedMs(best) && f.accession > best.accession)) best = f;
  }
  return best;
}

export function evaluateRedFlags(rules: Rules, book: FactBook, day: string): { flags: RedFlag[]; notices: Notice[] } {
  const p = Policy.parse(rules.redFlags);
  const now = hitsOn(p, book, day);
  if (now.hits.length === 0) return { flags: [], notices: now.notices };

  // 倒查历史：各个有新披露的时刻，最后一个是判断时刻本身。dayAt 是那一刻的美东日期（不晚于 day）。
  const points = [...book.filedTimes(KEYS), book.cutoffMs];
  const last = points.length - 1;
  const dayAt = (i: number) => {
    if (i === last) return day;
    const d = easternDate(new Date(points[i] as number));
    return d < day ? d : day;
  };
  const index = (hits: Hit[]) => new Map(hits.map((h) => [h.event, h]));
  const at = new Map<number, Map<string, Hit>>([[last, index(now.hits)]]);
  const before = new Map<number, Map<string, Hit>>();
  const atPoint = (i: number) => {
    let m = at.get(i);
    if (!m) at.set(i, (m = index(hitsOn(p, book.upTo(points[i] as number), dayAt(i)).hits)));
    return m;
  };
  const justBefore = (i: number) => {
    let m = before.get(i);
    if (!m) before.set(i, (m = index(hitsOn(p, book.upTo(points[i] as number, true), dayAt(i)).hits)));
    return m;
  };

  const found: RedFlag[] = [];
  for (const h of now.hits) {
    let i = last;
    while (i > 0 && atPoint(i - 1).has(h.event)) i -= 1;
    const start = atPoint(i).get(h.event) as Hit;
    const changedBy = newest(book, start.deps);
    // 那一刻之前一瞬已经成立：不是哪份披露让它成立的，是时间到了（到期日）。
    const byTime = justBefore(i).has(h.event);
    const basis = (byTime ? h.due ?? changedBy?.accession : changedBy?.accession ?? h.due) ?? h.event;
    found.push({ code: h.code, basis, reason: h.reason, events: [h.event] });
  }

  // 同一条红线、同一份依据只算一条，原因、事件合在一起。
  const merged = new Map<string, RedFlag>();
  for (const f of found) {
    const k = `${f.code}|${f.basis}`;
    const prev = merged.get(k);
    merged.set(k, prev ? { ...prev, reason: `${prev.reason}；${f.reason}`, events: [...prev.events, ...f.events] } : f);
  }
  return { flags: [...merged.values()], notices: now.notices };
}
