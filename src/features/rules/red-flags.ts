import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { z } from "zod";
import { easternDate } from "@/lib/calendar";
import type { RuleFact } from "@/lib/contracts/fact";
import type { Rules } from "@/lib/policy/rules";
import { CALENDAR_RANGE, covered, shiftTrading } from "./calendar";
import { cashCoverage, type Need } from "./derived";
import { type FactBook, type FactEvent, isTrue, numberOf } from "./facts-book";
import { latestQuarter, readIn, readLatest } from "./periods";
import { addQuarters, compareQuarter, noticeKey, parseQuarter, type Quarter, quarterLabel, quarterOfDate, quarterText, sameQuarter } from "./quarter";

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
 * R2 的一个数按融资分组（第 8 轮审查 F1）：事件日期不同是不同的融资，各自一个事件、各自的依据；每笔只看它最新的已确认值。
 * 按公布先后归组：写了日期的归到同一日期那笔（此前没写日期、同一个数的那笔补上这个日期）；没写日期的归到同一个数的那笔，
 * 只知道一笔时归到那一笔（更正、改数），说不清是哪笔时单独算。
 * 没写日期、越线、来自另一份披露的，分不清是重述还是另一笔融资，一律算新的一段、重新停买（第 10 轮审查 F1，
 * docs/decisions/rules.md"维护者决定：第 10 轮"）：同一个数的事件编号换成这份披露的，依据随之换新；数字不同、
 * 要归到的那笔也越线的单独成一笔。改到线内的照旧按更正归到原来那笔。
 */
function financings(book: FactBook, key: string, hit: (v: Decimal) => boolean): Array<{ event: string; fact: RuleFact }> {
  const groups: Array<{ event: string; date: string | null; fact: RuleFact }> = [];
  const same = (a: RuleFact, b: RuleFact) => {
    const x = numberOf(a), y = numberOf(b);
    return x && y ? x.eq(y) : a.value === b.value;
  };
  const over = (f: RuleFact) => {
    const v = numberOf(f);
    return v !== null && hit(v);
  };
  for (const fact of book.confirmed(key)) {
    const date = fact.asOf;
    let g = date
      ? groups.find((x) => x.date === date) ?? groups.find((x) => x.date === null && same(x.fact, fact))
      : groups.find((x) => same(x.fact, fact));
    if (!g && !date) {
      g = groups.length === 1 ? groups[0] : groups.find((x) => x.date === null);
      if (g && over(fact) && over(g.fact)) g = undefined;
    }
    const own = `acc:${fact.accession}:${fact.value}`;
    if (g) {
      const again = !date && over(fact) && fact.accession !== g.fact.accession;
      Object.assign(g, { event: again ? own : g.event, fact, date: g.date ?? date });
    }
    // 第二笔起用第一次出现它的披露区分，免得和第一笔（或它换过编号之前的事件）并成同一个事件。
    else groups.push({ event: date ? `on:${date}` : groups.length === 0 ? "" : own, date, fact });
  }
  return groups;
}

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
// 直接给出的剔除值不参与计算（derived.ts），但它仍说明这一季报了：留在这里，免得退回旧季度。
const R3_PERIOD_KEYS = ["rent_full_quarters", "operating_cash_ex_prepayments_usd", "operating_cash_flow_usd", "deferred_revenue_change_usd", "interest_expense_usd", "maintenance_capex_usd"];

/** 定最新适用季度时不看起租季数：它是条款类事实，期间写的是发布那一季，不得挤掉财务数据所在的季度（第 9 轮审查 F2）。 */
const R3_DATA_KEYS = R3_PERIOD_KEYS.filter((k) => k !== "rent_full_quarters");

/**
 * 一条起租季数从哪一季起算满门槛（第 9 轮审查 F2，docs/decisions/rules.md"维护者决定"）：取"写明的季度"和
 * "公布日所在季度的上一季再往前推（季数 − 门槛）季"两者中较早的一个，宁可早查一季。公布时间不明的只看写明的季度。
 */
function thresholdQuarter(rent: RuleFact, minQuarters: Decimal.Value): Quarter {
  const written = parseQuarter(rent.period) as Quarter;
  const quarters = numberOf(rent);
  if (!quarters || rent.filedAt === null) return written;
  const back = quarters.minus(minQuarters).floor().toNumber();
  const inferred = addQuarters(quarterOfDate(easternDate(rent.filedAt)), -1 - back);
  return compareQuarter(inferred, written) < 0 ? inferred : written;
}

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
 *   1. 起租时长按季度取最新确认值（同季更正以最新为准），满两个完整季度的最早那个门槛季（thresholdQuarter）起 R3 适用；
 *   2. 这一季及以后的最新适用季度由 periods.ts#latestQuarter 按财务数据的各键定（按披露定，待核实的也算"报了"，第 7 轮审查 F2）；
 *   3. 之后只在这一季里取数（periods.ts#readIn、派生量经 derived.ts）；这一季的数值待核实或缺，按待核实或缺数通知，不退回旧季度。
 * 期间认不出的事实按缺数：不参与定季度，也不拿来比。
 */
function r3Quarter(book: FactBook, minQuarters: Decimal.Value): { quarter: Quarter; rents: RuleFact[] } | null {
  const rents: RuleFact[] = [];
  for (const q of quartersOf(book, ["rent_full_quarters"])) {
    const r = readIn(book, "rent_full_quarters", q);
    if (r.state === "confirmed" && numberOf(r.fact)?.gte(minQuarters)) rents.push(r.fact);
  }
  const from = rents.map((f) => thresholdQuarter(f, minQuarters)).sort(compareQuarter)[0];
  if (!from) return null;
  const latest = latestQuarter(book, R3_DATA_KEYS, from) ?? from;
  return { quarter: latest, rents: rents.filter((f) => compareQuarter(thresholdQuarter(f, minQuarters), latest) <= 0) };
}

type OfferingRead = { yes: RuleFact | null; pending: RuleFact | null; unplaced: RuleFact | null };

/**
 * 某一季有没有其他增发（第 10 轮审查 F2，docs/decisions/rules.md"维护者决定：第 10 轮"）。期间写的是发布那一季，
 * 所以写了事件日期的按日期归季，同一日期的以最新一条为准（"否"只撤掉同一日期的"是"）；没写日期的"否"不指向任何一次增发，不撤任何事。
 * 没写日期的"是"或待核实：期间就是这一季的算这一季（最新一条为准）；记在下一季、这一季的财报可能晚发布时说不清是哪一季的，
 * 放进 unplaced，只通知。
 */
function offeringIn(book: FactBook, quarter: Quarter): OfferingRead {
  const facts = [...book.all("other_offering")].sort(byFiled);
  const named = (f: RuleFact) => f.status === "pending" || isTrue(f);
  const dated = new Map<string, RuleFact>();
  for (const f of facts) if (f.asOf && sameQuarter(quarterOfDate(f.asOf), quarter)) dated.set(f.asOf, f);
  const undatedIn = (q: Quarter) => facts.filter((f) => !f.asOf && named(f) && sameQuarter(parseQuarter(f.period), q)).at(-1);
  const undated = undatedIn(quarter);
  const current = [...dated.values(), ...(undated ? [undated] : [])].sort(byFiled);
  return {
    yes: current.find((f) => f.status === "confirmed" && isTrue(f)) ?? null,
    pending: current.find((f) => f.status === "pending") ?? null,
    unplaced: undatedIn(addQuarters(quarter, 1)) ?? null,
  };
}

/** R3 的全部输入键：定季度的、比较的、增发的。 */
const R3_INPUT_KEYS = [...R3_PERIOD_KEYS, "atm_quarter_net_usd", "other_offering"];
const R3_NAMES: Readonly<Record<string, string>> = {
  rent_full_quarters: "起租季数", operating_cash_flow_usd: "经营现金流", deferred_revenue_change_usd: "递延收入变动",
  interest_expense_usd: "利息", maintenance_capex_usd: "维护支出", atm_quarter_net_usd: "随市增发净筹", other_offering: "其他增发",
};

type R3Values = {
  /** 剔除客户预付款的经营现金流（derived.ts 算）。 */
  cash: Decimal; interest: Decimal; maintenance: Decimal | null;
  /** 现金流低于利息加维护支出（derived.ts#cashCoverage）。 */
  short: boolean;
  /** 已确认、够得上 R3 的那项增发；没有为 null。 */
  offering: RuleFact | null;
  /** 没有已确认的增发、但增发待核实或说不清是哪一季的：只通知，不触发。 */
  offeringPending: { fact: RuleFact; why: "待核实" | "说不清是哪一季的" } | null;
  /** 这次比较用到的全部披露（含起租季数）：让判断改变的那份从这里取。 */
  deps: RuleFact[];
  /** 同季被更正过的输入（最新值和同季更早的值不同），写进原因。 */
  corrected: string[];
};

const NEED_TEXT: Readonly<Record<Need["what"], string>> = {
  "r3-cash": "剔除客户预付款的经营现金流（由经营现金流减递延收入变动算）",
  "r3-interest": "利息",
  "r3-maintenance": "维护支出",
};

/**
 * R3 的取数（第 6 轮审查 F1、第 7 轮 F1–F2）。季度由 r3Quarter 经 periods.ts#latestQuarter 定；派生量（剔除预付款的经营现金流、
 * 利息加维护支出、现金覆盖）一律经 derived.ts#cashCoverage 用这一季最新确认的原始值算，不依赖 facts 给出的派生事实。
 * 随市增发净筹按这一季最新的那条取（periods.ts#readIn），其他增发按事件日期归季（offeringIn）。
 * 用到的那条待核实、读不出或缺，按待核实或缺数发通知，不退回同季更早的确认值，也不退回旧季度。values 为 null 表示算不出。
 */
function r3Inputs(p: Policy, book: FactBook): { label: string; shown: string; notices: Notice[]; values: R3Values | null } | null {
  const r3 = r3Quarter(book, p.R3.afterFullQuarters);
  if (!r3) return null;
  const q = r3.quarter;
  const label = quarterLabel(q);
  const shown = quarterText(q, rawPeriods(book, R3_INPUT_KEYS, q));

  const coverage = cashCoverage(book, q);
  if (!coverage.ok) {
    const { what, state, fact } = coverage.need;
    const why = state === "pending" ? `待核实（${fact?.accession ?? ""} ${fact?.key ?? ""}）` : fact ? `读不出（${fact.accession} ${fact.key}）` : "没披露或缺一项";
    return { label, shown, values: null, notices: [{ eventKey: noticeKey("rules.unknown", what, label), summary: `R3 算不出：${shown} 的${NEED_TEXT[what]}${why}，只通知，不触发` }] };
  }
  const { cash, interest, maintenance } = coverage.value;

  const atm = readIn(book, "atm_quarter_net_usd", q);
  const other = offeringIn(book, q);
  const offering = atm.state === "confirmed" && numberOf(atm.fact)?.gt(p.R3.offeringUsd) ? atm.fact : other.yes;
  const waiting = (atm.state === "pending" ? atm.fact : null) ?? other.pending;
  const offeringPending = offering ? null : waiting ? ({ fact: waiting, why: "待核实" } as const) : other.unplaced ? ({ fact: other.unplaced, why: "说不清是哪一季的" } as const) : null;

  const used = coverage.deps;
  const corrected = [...r3.rents.filter((f) => sameQuarter(parseQuarter(f.period), q)), ...used, ...(offering ? [offering] : [])]
    .filter((f) => book.all(f.key).some((x) => x !== f && x.value !== f.value && sameQuarter(parseQuarter(x.period), q) && book.filedMs(x) <= book.filedMs(f)))
    .map((f) => `${R3_NAMES[f.key] ?? f.key} ${f.value}（${f.accession}）`);
  return {
    label, shown, notices: [],
    values: { cash, interest, maintenance, short: coverage.value.short, offering, offeringPending, deps: [...r3.rents, ...used, ...(offering ? [offering] : [])], corrected },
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

  // R2：不等 V-13（plan 4.4）。同一笔融资的条款算一个事件，数字改了仍越线的不是新事件；另一笔融资是新事件（financings）。
  if (families.has("R2")) {
    const each = (key: string, name: string, hit: (v: Decimal) => boolean, reason: (value: string) => string) => {
      for (const { event, fact } of financings(book, key, hit)) {
        const v = numberOf(fact);
        if (v && hit(v)) hits.push({ code: "R2", family: "R2", event: event ? `${name}:${event}` : name, deps: [fact], reason: reason(fact.value as string) });
      }
    };
    each("financing_effective_rate_pct", "financing-rate", (v) => v.gte(p.R2.rateMinPct), (x) => `项目融资实际利率 ${x}%`);
    each("year10_unpaid_pct", "financing-year10-unpaid", (v) => v.gt(p.R2.year10UnpaidMaxPct), (x) => `第 10 年末未还本金 ${x}%`);
    each("financing_total_usd", "financing-payment", (v) => v.gt(0) && new Decimal(p.R2.projectFinancingCapUsd).minus(annualPayment(v, p.R2.amortRatePct, p.R2.amortYears)).lte(0), (x) => `借款总额 ${x} 美元，年付款不低于 2.10 亿美元`);
    const financing = book.latestConfirmed("financing_total_usd") ?? book.latestConfirmed("financing_effective_rate_pct");
    if (financing && !numberOf(book.latestConfirmed("year10_unpaid_pct"))) {
      notices.push({ eventKey: noticeKey("rules.unknown", "r2", from(financing)), summary: `R2 算不出还本节奏：披露 ${from(financing)} 没有第 10 年末未还本金` });
    }
  }

  // R3：输入一律经 r3Inputs 取（第 6 轮审查 F1；派生量在 derived.ts 算，第 7 轮 F1），这里只看结果。事件编号就是这一季的规范写法。
  if (families.has("R3")) {
    const r3 = r3Inputs(p, book);
    if (r3) {
      notices.push(...r3.notices);
      const v = r3.values;
      if (v?.short) {
        if (v.offering) {
          const fixes = v.corrected.length ? `；同季更正按最新值：${v.corrected.join("、")}` : "";
          hits.push({
            // 起租季数也算：起租刚满两季那份披露让这一季开始适用时，它就是让判断改变的那份。任何一项输入被更正，更正那份都在 deps 里。
            code: "R3", family: "R3", event: `r3:${r3.label}`, deps: v.deps,
            reason: `${r3.shown} 剔除预付款的经营现金流 ${v.cash.toFixed()} 低于利息加维护支出，且有增发${v.maintenance ? "" : "（维护支出没披露，只比利息）"}${fixes}`,
          });
        } else if (v.offeringPending) {
          const { fact: f, why } = v.offeringPending;
          notices.push({ eventKey: noticeKey("rules.unknown", "r3-offering", r3.label), summary: `R3 算不出：${r3.shown} 现金流低于利息加维护支出，但增发${why}（${f.accession} ${f.key}），只通知，不触发` });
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
    // 最新适用季度里的最新确认值；这一季待核实的按缺数，不退回上一季（periods.ts）。
    const atm = readLatest(book, "atm_quarter_net_usd");
    if (atm.state === "confirmed" && numberOf(atm.fact)?.gt(p.R4.atmQuarterUsd)) {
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
