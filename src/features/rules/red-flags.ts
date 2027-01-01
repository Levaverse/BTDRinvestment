import Decimal from "decimal.js";
import { z } from "zod";
import { addTradingDays, easternDate } from "@/lib/calendar";
import type { RuleFact } from "@/lib/contracts/fact";
import type { Rules } from "@/lib/policy/rules";
import { type FactBook, isTrue, numberOf, periodEnd } from "./facts-book";

// 四条红线（plan 2.4）。纯函数：输入事实和日期，输出今天成立的红线。只认已确认的事实。
// basis 是依据：披露编号；到期仍未交付的没有新披露可指，用期限本身（phase1-due-2027-03-31），之后的披露重复"还没交付"不算新依据。
export type RedFlag = { code: "R1" | "R2" | "R3" | "R4"; basis: string; reason: string };
/** 算不出来、只通知不触发的。 */
export type Notice = { eventKey: string; summary: string };

const num = z.coerce.string();
const Policy = z.object({
  R1: z.object({ phase1DueDate: z.string(), phase2DueDate: z.string(), delayDaysMax: num, lcDueDate: z.string() }),
  R2: z.object({ rateMinPct: num, year10UnpaidMaxPct: num, projectFinancingCapUsd: num, amortRatePct: num, amortYears: z.number().int() }),
  R3: z.object({ afterFullQuarters: num, offeringUsd: num }),
  R4: z.object({ lookbackTradingDays: z.number().int(), atmQuarterUsd: num }),
});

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
 * 新申报或扩大随市增发额度的事件（R4）。每份说"是"的披露是一次事件；披露写了事件日期（asOf）的，同一日期的只算最早那份（之后的文件重述同一次扩额）。
 * 最近一份说"否"的披露之前的事件不再算（和原来只看最新一条的口径一致）；之后每次新的扩额都有自己的依据，恢复后会重新停买。
 */
export function atmExpansions(book: FactBook): RuleFact[] {
  const all = [...book.confirmed("atm_new_or_expanded")].sort(byFiled);
  const lastNo = all.map((f) => f.value).lastIndexOf("false");
  const seen = new Set<string>();
  const out: RuleFact[] = [];
  for (const f of all.slice(lastNo + 1)) {
    if (!isTrue(f)) continue;
    const event = f.asOf ? `on:${f.asOf}` : `acc:${f.accession}`;
    if (seen.has(event)) continue;
    seen.add(event);
    out.push(f);
  }
  return out;
}

/**
 * R3 要比的季度（plan 2.4）：起租满两个完整季度的最早报告季度起，最新一个披露了剔除预付款经营现金流的季度。
 * 起租满足时长之前的季度不算；满足之后还没有那个季度的现金流，返回 cash 为 null，由调用方通知。
 */
function r3Quarter(book: FactBook, minQuarters: Decimal.Value): { rent: RuleFact; cash: RuleFact | null } | null {
  const rents = book.confirmed("rent_full_quarters").filter((f) => numberOf(f)?.gte(minQuarters));
  const rent = rents.at(-1);
  if (!rent) return null;
  const ends = rents.map((f) => periodEnd(f.period));
  const known = ends.filter((e): e is string => e !== null).sort();
  const from = known[0] ?? null;
  const periods = new Set(rents.map((f) => f.period));
  // 期间读不出的起租事实只认同一期间的现金流；读得出的，认这一季及以后的。
  const cash = book.confirmed("operating_cash_ex_prepayments_usd").filter((c) => {
    if (periods.has(c.period)) return true;
    const end = periodEnd(c.period);
    return from !== null && end !== null && end >= from;
  }).at(-1) ?? null;
  return { rent, cash };
}

export function evaluateRedFlags(rules: Rules, book: FactBook, day: string): { flags: RedFlag[]; notices: Notice[] } {
  const p = Policy.parse(rules.redFlags);
  const found: RedFlag[] = [];
  const notices: Notice[] = [];
  const from = (f: RuleFact) => book.origin(f).accession;
  const over = (key: string, hit: (v: Decimal) => boolean): RuleFact | null => {
    const f = book.latestConfirmed(key);
    const v = numberOf(f);
    return f && v && hit(v) ? f : null;
  };

  // R1：到期仍未交付、宣布推迟超过 90 天、信用证到期仍未生效，任一成立。
  const phase1 = isTrue(book.latestConfirmed("phase1_delivered"));
  if (!phase1 && day > p.R1.phase1DueDate) found.push({ code: "R1", basis: `phase1-due-${p.R1.phase1DueDate}`, reason: `一期到 ${p.R1.phase1DueDate} 仍未交付` });
  if (!isTrue(book.latestConfirmed("phase2_delivered")) && day > p.R1.phase2DueDate) found.push({ code: "R1", basis: `phase2-due-${p.R1.phase2DueDate}`, reason: `二期到 ${p.R1.phase2DueDate} 仍未交付` });
  if (!isTrue(book.latestConfirmed("lc_effective")) && day > p.R1.lcDueDate) found.push({ code: "R1", basis: `lc-due-${p.R1.lcDueDate}`, reason: `信用证到 ${p.R1.lcDueDate} 仍未披露生效` });
  const delay = phase1 ? null : over("phase1_delay_days", (v) => v.gt(p.R1.delayDaysMax));
  if (delay) found.push({ code: "R1", basis: from(delay), reason: `公司宣布推迟 ${delay.value} 天` });

  // R2：不等 V-13（plan 4.4）。
  const rate = over("financing_effective_rate_pct", (v) => v.gte(p.R2.rateMinPct));
  if (rate) found.push({ code: "R2", basis: from(rate), reason: `项目融资实际利率 ${rate.value}%` });
  const unpaid = over("year10_unpaid_pct", (v) => v.gt(p.R2.year10UnpaidMaxPct));
  if (unpaid) found.push({ code: "R2", basis: from(unpaid), reason: `第 10 年末未还本金 ${unpaid.value}%` });
  const total = over("financing_total_usd", (v) => v.gt(0) && new Decimal(p.R2.projectFinancingCapUsd).minus(annualPayment(v, p.R2.amortRatePct, p.R2.amortYears)).lte(0));
  if (total) found.push({ code: "R2", basis: from(total), reason: `借款总额 ${total.value} 美元，年付款不低于 2.10 亿美元` });
  const financing = book.latestConfirmed("financing_total_usd") ?? book.latestConfirmed("financing_effective_rate_pct");
  if (financing && !numberOf(book.latestConfirmed("year10_unpaid_pct"))) {
    notices.push({ eventKey: `rules.unknown:r2:${from(financing)}`, summary: `R2 算不出还本节奏：披露 ${from(financing)} 没有第 10 年末未还本金` });
  }

  // R3：起租满两个完整季度后，同一季度里比较现金流、利息、维护支出和增发。季度先按起租时长定，起租前的旧季度不拿来比。
  const r3 = r3Quarter(book, p.R3.afterFullQuarters);
  if (r3) {
    const { rent, cash } = r3;
    const cashValue = numberOf(cash);
    const interest = cash ? numberOf(book.inPeriod("interest_expense_usd", cash.period)) : null;
    if (!cash || !cashValue) notices.push({ eventKey: `rules.unknown:r3-cash:${from(rent)}`, summary: `R3 算不出：起租满 ${p.R3.afterFullQuarters} 个完整季度（${rent.period}）以来没有剔除客户预付款的经营现金流` });
    else if (!interest) notices.push({ eventKey: `rules.unknown:r3-interest:${from(cash)}`, summary: `R3 算不出：${cash.period} 没有披露利息` });
    else {
      const maintenance = numberOf(book.inPeriod("maintenance_capex_usd", cash.period));
      const atm = book.inPeriod("atm_quarter_net_usd", cash.period);
      const other = book.inPeriod("other_offering", cash.period);
      const offering = numberOf(atm)?.gt(p.R3.offeringUsd) ? atm : isTrue(other) ? other : null;
      if (offering && cashValue.lt(interest.plus(maintenance ?? 0))) {
        // 两份依据里后公布的那份让条件成立。
        const [a, b] = [book.origin(cash), book.origin(offering)];
        found.push({ code: "R3", basis: (filedOrder(b) > filedOrder(a) ? b : a).accession, reason: `${cash.period} 经营现金流 ${cash.value} 低于利息加维护支出，且有增发${maintenance ? "" : "（维护支出没披露，只比利息）"}` });
      }
    }
  }

  // R4：60 个交易日内公告公开增发或可转债（每次公告一条依据）；最近一季随市增发超过 1 亿；新申报或扩大额度。
  for (const [on, f] of offeringsWithin(book, day, p.R4.lookbackTradingDays)) found.push({ code: "R4", basis: f.accession, reason: `${on} 公告公开增发或可转债` });
  const atm = over("atm_quarter_net_usd", (v) => v.gt(p.R4.atmQuarterUsd));
  if (atm) found.push({ code: "R4", basis: from(atm), reason: `${atm.period} 随市增发净筹 ${atm.value} 美元` });
  for (const e of atmExpansions(book)) found.push({ code: "R4", basis: e.accession, reason: `新申报或扩大随市增发额度${e.asOf ? `（${e.asOf}）` : ""}` });

  // 同一条红线、同一份依据只算一条，原因合在一起。
  const merged = new Map<string, RedFlag>();
  for (const f of found) {
    const k = `${f.code}|${f.basis}`;
    const prev = merged.get(k);
    merged.set(k, prev ? { ...prev, reason: `${prev.reason}；${f.reason}` } : f);
  }
  return { flags: [...merged.values()], notices };
}
