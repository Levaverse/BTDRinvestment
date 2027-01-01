import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { z } from "zod";
import { easternDate } from "@/lib/calendar";
import type { RuleFact } from "@/lib/contracts/fact";
import type { Rules } from "@/lib/policy/rules";
import { CALENDAR_RANGE, covered, shiftTrading } from "./calendar";
import { type FactBook, type FactEvent, isTrue, numberOf } from "./facts-book";
import { compareQuarter, noticeKey, parseQuarter, type Quarter, quarterLabel, quarterText, sameQuarter } from "./quarter";

// 四条红线（plan 2.4）。纯函数：输入事实和日期，输出今天成立的红线。只认已确认的事实。
//
// 事件身份（第 2 轮审查 F2、F4、F5，docs/decisions/rules.md"事件身份"）：
//   - 每条红线落在一个事件上，事件编号由事件本身的要素定（到期日、公告日期、扩额日期、报告季度、融资条款……），不随哪份披露重述它而变；
//   - 依据（basis）是让这个事件"这一段成立"开始的那份披露：倒着看完整历史，找到事件最近一次从不成立变成成立的时刻，取那一刻让判断改变的披露；
//     之后的重述、同值更正不动它，中间没有指向这个事件的否定记录也不动它；事件消失后再次成立，是新的一段，依据换成再次成立的那份披露，重新停买；
//   - 到期仍未交付这类由时间推动成立的，没有披露可指，用期限本身（phase1-due-2027-03-31）。
// 季度（第 3 轮审查 F2–F5）：按季度做的事只用规范化季度（quarter.ts），期间认不出的事实按缺数。
export type RedFlag = { code: "R1" | "R2" | "R3" | "R4"; basis: string; reason: string; /** 这条红线落在哪些事件上。 */ events: string[] };
/** 算不出来、只通知不触发的。eventKey 已合 W-04 格式（quarter.ts#noticeKey），正文保留披露原文的期间写法。 */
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
 * 最近 tradingDays 个交易日（含 day）的起点（第 4 轮审查 F1）。经 calendar.ts 查日历，内置日历从 CALENDAR_RANGE.first 起才有：
 *   - 往前数越过日历起点时，从日历起点起算（可用起点），不抛错；
 *   - day 本身不在日历里（早于起点或晚于终点）时算不出窗口，返回 null，调用方按缺数处理。
 */
export function lookbackStart(day: string, tradingDays: number): string | null {
  if (!covered(day)) return null;
  return shiftTrading(day, -(tradingDays - 1)) ?? CALENDAR_RANGE.first;
}

const isDate = (v: string | null): v is string => v !== null && /^\d{4}-\d{2}-\d{2}$/.test(v) && DateTime.fromISO(v, { zone: "utc" }).isValid;

/**
 * 最近 tradingDays 个交易日内（含 day）公告的公开增发或可转债，按公告日期去重，每个日期取最早公布的那份（plan 2.3"大额低价增发"、2.4 R4）。
 * 公告日期要落在窗口起点到 day 之间（两端都含）；晚于 day 的不算（第 4 轮审查 F2）。日期读不出时按公布那天算，不漏掉一次增发。
 * 只看已确认的；之后的披露说"没有增发"盖不过它。窗口算不出（lookbackStart 为 null）时返回 null，由调用方按缺数处理。
 */
export function offeringsWithin(book: FactBook, day: string, tradingDays: number): Map<string, RuleFact> | null {
  const start = lookbackStart(day, tradingDays);
  if (start === null) return null;
  const out = new Map<string, RuleFact>();
  for (const f of [...book.confirmed("offering_announced_on")].sort(byFiled)) {
    const on = isDate(f.value) ? f.value : f.filedAt ? easternDate(f.filedAt) : day;
    if (on >= start && on <= day && !out.has(on)) out.set(on, f);
  }
  return out;
}

/**
 * 新申报或扩大随市增发额度的事件（R4）。事件编号按扩额日期（as_of），没写日期的按披露本身；同一次扩额的重述归到同一事件。
 * 完整历史里关于这次事件的最新一条还是"是"才算；没写日期的"否"不指向任何一次扩额，不动它（第 2 轮审查 F4）。
 * "新"按 R4 的回看窗口算：这一段成立的那份披露在最近 tradingDays 个交易日内（含 day）公布。窗口算不出时返回 null。
 */
export function atmExpansions(book: FactBook, day: string, tradingDays: number): FactEvent[] | null {
  const start = lookbackStart(day, tradingDays);
  if (start === null) return null;
  return book.events("atm_new_or_expanded").filter((e) => e.applies && (e.knownOn ?? day) >= start);
}

/** R3 用来找"最新适用报告季度"的键：这一季报了其中任一项（确认的或待核实的），这一季就是要核对的季度。 */
const R3_PERIOD_KEYS = ["rent_full_quarters", "operating_cash_ex_prepayments_usd", "operating_cash_flow_usd", "deferred_revenue_change_usd", "interest_expense_usd", "maintenance_capex_usd"];

/** 季度里的最新确认值：同季公布最晚的那条；它是待核实的按缺数（null）。 */
const confirmedIn = (book: FactBook, key: string, quarter: Quarter): RuleFact | null => {
  const f = book.inQuarter(key, quarter);
  return f?.status === "confirmed" ? f : null;
};

/** 这些键的事实里认得出的季度，去重、早的在前。 */
function quartersOf(book: FactBook, keys: readonly string[]): Quarter[] {
  const out: Quarter[] = [];
  for (const k of keys) {
    for (const f of book.all(k)) {
      const q = parseQuarter(f.period);
      if (q && !out.some((x) => sameQuarter(x, q))) out.push(q);
    }
  }
  return out.sort(compareQuarter);
}

/** 这个季度在披露原文里的各种写法（给通知正文用）。 */
const rawPeriods = (book: FactBook, keys: readonly string[], quarter: Quarter): string[] =>
  keys.flatMap((k) => book.all(k).filter((f) => sameQuarter(parseQuarter(f.period), quarter)).map((f) => f.period));

/**
 * R3 要核对的季度（plan 2.4，第 2 轮审查 F3、第 3 轮 F2–F5），全程只用规范化季度：
 *   1. 起租时长按季度取最新确认值（同季更正以最新为准），满两个完整季度的最早那一季起 R3 适用；
 *   2. 这一季及以后，最新一个报了现金流或偿债数据的季度就是最新适用季度——按披露定，待核实的也算"报了"；
 *   3. 之后只在这一季里取最新确认值；这一季的数值待核实或缺，按缺数通知，不退回旧季度。
 * 期间认不出的事实按缺数：不参与定季度，也不拿来比。
 */
function r3Quarter(book: FactBook, minQuarters: Decimal.Value): { quarter: Quarter; rents: RuleFact[] } | null {
  const rents: RuleFact[] = [];
  for (const q of quartersOf(book, ["rent_full_quarters"])) {
    const f = confirmedIn(book, "rent_full_quarters", q);
    if (f && numberOf(f)?.gte(minQuarters)) rents.push(f);
  }
  const first = rents[0];
  if (!first) return null;
  const from = parseQuarter(first.period) as Quarter;
  const latest = quartersOf(book, R3_PERIOD_KEYS).filter((q) => compareQuarter(q, from) >= 0).at(-1) ?? from;
  return { quarter: latest, rents: rents.filter((f) => compareQuarter(parseQuarter(f.period) as Quarter, latest) <= 0) };
}

/** 最近一季（认得出的季度里最晚的那一季）的最新确认值；这一季待核实的按缺数，不退回上一季。 */
function lastQuarterConfirmed(book: FactBook, key: string): { quarter: Quarter; fact: RuleFact } | null {
  const quarter = quartersOf(book, [key]).at(-1);
  const fact = quarter ? confirmedIn(book, key, quarter) : null;
  return quarter && fact ? { quarter, fact } : null;
}

/** R3 的全部输入键：定季度的、比较的、增发的。 */
const R3_INPUT_KEYS = [...R3_PERIOD_KEYS, "atm_quarter_net_usd", "other_offering"];
const R3_NAMES: Readonly<Record<string, string>> = {
  rent_full_quarters: "起租季数", operating_cash_ex_prepayments_usd: "剔除预付款的经营现金流", operating_cash_flow_usd: "经营现金流", deferred_revenue_change_usd: "递延收入变动",
  interest_expense_usd: "利息", maintenance_capex_usd: "维护支出", atm_quarter_net_usd: "随市增发净筹", other_offering: "其他增发",
};

type R3Values = {
  /** 剔除客户预付款的经营现金流。 */
  cash: Decimal; interest: Decimal; maintenance: Decimal | null;
  /** 已确认、够得上 R3 的那项增发；没有为 null。 */
  offering: RuleFact | null;
  /** 没有已确认的增发、但增发这一季的最新一条待核实：只通知，不触发。 */
  offeringPending: RuleFact | null;
  /** 这次比较用到的全部披露（含起租季数）：让判断改变的那份从这里取。 */
  deps: RuleFact[];
  /** 同季被更正过的输入（最新值和同季更早的值不同），写进原因。 */
  corrected: string[];
};

/**
 * R3 的取数，只在这里（第 6 轮审查 F1）。全部输入——起租季数、经营现金流、递延收入变动、剔除预付款的经营现金流、利息、维护支出、
 * 随市增发净筹、其他增发——都按"最新适用季度里、公布最晚的那条"取（FactBook#inQuarter，同季更正以最新为准）：
 *   - 剔除预付款的经营现金流是派生值：直接披露的那条比经营现金流、递延收入变动都新（或同时公布）才用它；
 *     原始值里有更新的（例如递延收入变动被更正），就用同季最新的经营现金流减最新的递延收入变动重算，不沿用旧的直接值；
 *   - 用到的那条待核实、读不出或缺，一律按缺数发通知，不退回同季更早的确认值，也不退回旧季度；
 *   - 维护支出这一季根本没披露才只比利息（plan 2.4）；披露了但待核实按缺数通知。
 * values 为 null 表示算不出（notices 里有原因）。
 */
function r3Inputs(p: Policy, book: FactBook): { label: string; shown: string; notices: Notice[]; values: R3Values | null } | null {
  const r3 = r3Quarter(book, p.R3.afterFullQuarters);
  if (!r3) return null;
  const q = r3.quarter;
  const label = quarterLabel(q);
  const shown = quarterText(q, rawPeriods(book, R3_INPUT_KEYS, q));
  const latest = (key: string) => book.inQuarter(key, q);
  const value = (f: RuleFact | null) => (f?.status === "confirmed" ? numberOf(f) : null);
  const missing = (what: string, summary: string) => ({ label, shown, values: null, notices: [{ eventKey: noticeKey("rules.unknown", what, label), summary }] });

  const explicit = latest("operating_cash_ex_prepayments_usd");
  const ocf = latest("operating_cash_flow_usd");
  const prepaid = latest("deferred_revenue_change_usd");
  const raw = [ocf, prepaid].filter((f): f is RuleFact => f !== null);
  const useExplicit = explicit !== null && raw.every((f) => book.filedMs(explicit) >= book.filedMs(f));
  // 剔除客户预付款 = 经营现金流减去递延收入变动（plan 2.3）。
  const derived = value(ocf) && value(prepaid) ? (value(ocf) as Decimal).minus(value(prepaid) as Decimal) : null;
  const cash = useExplicit ? value(explicit) : derived;
  if (!cash) {
    return missing("r3-cash", `R3 算不出：${shown} 没有已确认的剔除客户预付款的经营现金流（经营现金流或递延收入变动没披露、待核实，或更正后缺一样），只通知，不触发`);
  }
  const interestFact = latest("interest_expense_usd");
  const interest = value(interestFact);
  if (!interest) return missing("r3-interest", `R3 算不出：${shown} 没有已确认的利息`);
  const maintenanceFact = latest("maintenance_capex_usd");
  const maintenance = value(maintenanceFact);
  if (maintenanceFact && !maintenance) return missing("r3-maintenance", `R3 算不出：${shown} 的维护支出待核实或读不出（${maintenanceFact.accession}），只通知，不触发`);

  const atm = latest("atm_quarter_net_usd");
  const other = latest("other_offering");
  const offering = value(atm)?.gt(p.R3.offeringUsd) ? atm : other?.status === "confirmed" && isTrue(other) ? other : null;
  const offeringPending = offering ? null : [atm, other].find((f) => f !== null && f.status !== "confirmed") ?? null;

  const used = [...(useExplicit ? [explicit] : raw), interestFact, maintenanceFact].filter((f): f is RuleFact => f !== null);
  const corrected = [...r3.rents.filter((f) => sameQuarter(parseQuarter(f.period), q)), ...used, ...(offering ? [offering] : [])]
    .filter((f) => book.all(f.key).some((x) => x !== f && x.value !== f.value && sameQuarter(parseQuarter(x.period), q) && book.filedMs(x) <= book.filedMs(f)))
    .map((f) => `${R3_NAMES[f.key] ?? f.key} ${f.value}（${f.accession}）`);
  return {
    label, shown, notices: [],
    values: { cash, interest, maintenance, offering, offeringPending, deps: [...r3.rents, ...used, ...(offering ? [offering] : [])], corrected },
  };
}

/**
 * 事件的类别。倒查历史时每个事件只按自己这一类重算（第 4 轮审查 F1）：只有 R4 的回看窗口类（增发公告、扩额）要用交易日历，
 * 追溯 R1、R2、R3 和 R4 单季随市增发的依据不碰日历。
 */
type Family = "R1" | "R2" | "R3" | "R4-window" | "R4-quarter";
const ALL: ReadonlySet<Family> = new Set(["R1", "R2", "R3", "R4-window", "R4-quarter"]);

/** 某一时刻成立的一个事件。deps 是这次判断用到的披露，让判断改变的那份从里面取。 */
type Hit = { code: RedFlag["code"]; family: Family; event: string; reason: string; deps: Array<RuleFact | null>; /** 由时间推动成立时的依据。 */ due?: string };

/** 某一时刻、按那一刻已公布的事实，这几类里哪些事件成立。 */
function hitsOn(p: Policy, book: FactBook, day: string, families: ReadonlySet<Family> = ALL): { hits: Hit[]; notices: Notice[] } {
  const hits: Hit[] = [];
  const notices: Notice[] = [];
  const from = (f: RuleFact) => book.origin(f).accession;
  const over = (key: string, hit: (v: Decimal) => boolean): RuleFact | null => {
    const f = book.latestConfirmed(key);
    const v = numberOf(f);
    return f && v && hit(v) ? f : null;
  };

  // R1：到期仍未交付、宣布推迟超过 90 天、信用证到期仍未生效，任一成立。
  if (families.has("R1")) {
    const delivered = book.latestConfirmed("phase1_delivered");
    const due = (key: string, name: string, on: string, reason: string) => {
      const f = book.latestConfirmed(key);
      if (!isTrue(f) && day > on) hits.push({ code: "R1", family: "R1", event: `${name}-due-${on}`, due: `${name}-due-${on}`, deps: [f], reason });
    };
    due("phase1_delivered", "phase1", p.R1.phase1DueDate, `一期到 ${p.R1.phase1DueDate} 仍未交付`);
    due("phase2_delivered", "phase2", p.R1.phase2DueDate, `二期到 ${p.R1.phase2DueDate} 仍未交付`);
    due("lc_effective", "lc", p.R1.lcDueDate, `信用证到 ${p.R1.lcDueDate} 仍未披露生效`);
    const delay = isTrue(delivered) ? null : over("phase1_delay_days", (v) => v.gt(p.R1.delayDaysMax));
    if (delay) hits.push({ code: "R1", family: "R1", event: "phase1-delay", deps: [delay, delivered], reason: `公司宣布推迟 ${delay.value} 天` });
  }

  // R2：不等 V-13（plan 4.4）。同一笔融资的条款算一个事件，数字改了仍越线的不是新事件。
  if (families.has("R2")) {
    const rate = over("financing_effective_rate_pct", (v) => v.gte(p.R2.rateMinPct));
    if (rate) hits.push({ code: "R2", family: "R2", event: "financing-rate", deps: [rate], reason: `项目融资实际利率 ${rate.value}%` });
    const unpaid = over("year10_unpaid_pct", (v) => v.gt(p.R2.year10UnpaidMaxPct));
    if (unpaid) hits.push({ code: "R2", family: "R2", event: "financing-year10-unpaid", deps: [unpaid], reason: `第 10 年末未还本金 ${unpaid.value}%` });
    const total = over("financing_total_usd", (v) => v.gt(0) && new Decimal(p.R2.projectFinancingCapUsd).minus(annualPayment(v, p.R2.amortRatePct, p.R2.amortYears)).lte(0));
    if (total) hits.push({ code: "R2", family: "R2", event: "financing-payment", deps: [total], reason: `借款总额 ${total.value} 美元，年付款不低于 2.10 亿美元` });
    const financing = book.latestConfirmed("financing_total_usd") ?? book.latestConfirmed("financing_effective_rate_pct");
    if (financing && !numberOf(book.latestConfirmed("year10_unpaid_pct"))) {
      notices.push({ eventKey: noticeKey("rules.unknown", "r2", from(financing)), summary: `R2 算不出还本节奏：披露 ${from(financing)} 没有第 10 年末未还本金` });
    }
  }

  // R3：输入一律经 r3Inputs 取（第 6 轮审查 F1），这里只比较。事件编号就是这一季的规范写法。
  if (families.has("R3")) {
    const r3 = r3Inputs(p, book);
    if (r3) {
      notices.push(...r3.notices);
      const v = r3.values;
      if (v && v.cash.lt(v.interest.plus(v.maintenance ?? 0))) {
        if (v.offering) {
          const fixes = v.corrected.length ? `；同季更正按最新值：${v.corrected.join("、")}` : "";
          hits.push({
            // 起租季数也算：起租刚满两季那份披露让这一季开始适用时，它就是让判断改变的那份。任何一项输入被更正，更正那份都在 deps 里。
            code: "R3", family: "R3", event: `r3:${r3.label}`, deps: v.deps,
            reason: `${r3.shown} 剔除预付款的经营现金流 ${v.cash.toFixed()} 低于利息加维护支出，且有增发${v.maintenance ? "" : "（维护支出没披露，只比利息）"}${fixes}`,
          });
        } else if (v.offeringPending) {
          const f = v.offeringPending;
          notices.push({ eventKey: noticeKey("rules.unknown", "r3-offering", r3.label), summary: `R3 算不出：${r3.shown} 现金流低于利息加维护支出，但增发待核实（${f.accession} ${f.key}），只通知，不触发` });
        }
      }
    }
  }

  // R4：60 个交易日内公告公开增发或可转债（每个公告日期一个事件）；最近一季随市增发超过 1 亿（每季一个事件）；新申报或扩大额度（每次扩额一个事件）。
  const windowed = families.has("R4-window");
  const offerings = windowed ? offeringsWithin(book, day, p.R4.lookbackTradingDays) : new Map<string, RuleFact>();
  const expansions = windowed ? atmExpansions(book, day, p.R4.lookbackTradingDays) : [];
  // 判断日本身不在交易日历里：回看窗口算不出，按缺数只通知，不触发（第 4 轮审查 F1）。
  if (!offerings || !expansions) notices.push({ eventKey: noticeKey("rules.unknown", "r4-window", day), summary: `R4 算不出：交易日历没有 ${day}，${p.R4.lookbackTradingDays} 个交易日的回看窗口无法确定，只通知，不触发` });
  for (const [on, f] of offerings ?? []) hits.push({ code: "R4", family: "R4-window", event: `offering:${on}`, deps: [f], reason: `${on} 公告公开增发或可转债` });
  if (families.has("R4-quarter")) {
    const atm = lastQuarterConfirmed(book, "atm_quarter_net_usd");
    if (atm && numberOf(atm.fact)?.gt(p.R4.atmQuarterUsd)) {
      const shown = quarterText(atm.quarter, rawPeriods(book, ["atm_quarter_net_usd"], atm.quarter));
      hits.push({ code: "R4", family: "R4-quarter", event: `atm-quarter:${quarterLabel(atm.quarter)}`, deps: [atm.fact], reason: `${shown} 随市增发净筹 ${atm.fact.value} 美元` });
    }
  }
  for (const e of expansions ?? []) {
    hits.push({ code: "R4", family: "R4-window", event: `atm-expanded:${e.id}`, deps: [e.origin], reason: `新申报或扩大随市增发额度${e.origin.asOf ? `（${e.origin.asOf}）` : ""}` });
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
  // 每个事件各自独立追溯（第 4 轮审查 F1）：历史时刻只重算这个事件所属的那一类，缓存按"类别 + 时刻"分开。
  // 这样追溯 R2 等依据时不去算 R4 的交易日窗口；R4 窗口在历史日期越过日历起点时从可用起点起算（lookbackStart），不抛错。
  const index = (hits: Hit[]) => new Map(hits.map((h) => [h.event, h]));
  const nowIndex = index(now.hits);
  const cache = new Map<string, Map<string, Hit>>();
  const hitsAt = (family: Family, i: number, strict: boolean) => {
    if (i === last && !strict) return nowIndex;
    const k = `${family}|${i}|${strict ? "before" : "at"}`;
    let m = cache.get(k);
    if (!m) cache.set(k, (m = index(hitsOn(p, book.upTo(points[i] as number, strict), dayAt(i), new Set([family])).hits)));
    return m;
  };

  const found: RedFlag[] = [];
  for (const h of now.hits) {
    let i = last;
    while (i > 0 && hitsAt(h.family, i - 1, false).has(h.event)) i -= 1;
    const start = hitsAt(h.family, i, false).get(h.event) as Hit;
    const changedBy = newest(book, start.deps);
    // 那一刻之前一瞬已经成立：不是哪份披露让它成立的，是时间到了（到期日）。
    const byTime = hitsAt(h.family, i, true).has(h.event);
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
