import Decimal from "decimal.js";
import { addQuarters, plusDays, quarterEnd, quarterOf, yearBefore } from "./dates";
import { DERIVED_UNITS, PAYMENTS_PER_YEAR, type DerivedKey, type FactDraft, type FactStatus } from "./keys";
import { effectiveRate, paymentsPerYear } from "./rate";

// 由已核对的原始事实按 plan 2.3 算出规则要的事实。纯函数：同样的输入永远得到同样的输出，重跑不改动已有的行。
// 输入里有一个"待核实"，结果就是"待核实"；有一个作废，结果就作废；缺一个就不写（规则按"缺项"不满足）。
export type StoredFact = FactDraft & { accession: string };
export type Filing = { accession: string; form: string; filedOn: string };
export type Limits = { couponPlusPct: string; cashFloorUsd: string; shareLookbackDays: number };

type Got<T> = { s: "ok"; v: T; q: string[] } | { s: "pending" | "void" | "missing"; why?: string };
const isOk = <T>(g: Got<T>): g is { s: "ok"; v: T; q: string[] } => g.s === "ok";
/** 几个输入里最差的那个：待核实 > 作废 > 缺。带着它的原因（口径不一致这类）。 */
function worst(list: Array<Got<unknown>>): { s: "pending" | "void" | "missing"; why?: string } {
  for (const s of ["pending", "void", "missing"] as const) {
    const g = list.find((x) => x.s === s);
    if (g && g.s !== "ok") return g.why ? { s, why: g.why } : { s };
  }
  return { s: "missing" };
}

/**
 * 营收、毛利的口径（返修 r4 F6）：引文里写着的口径字眼（净额、调整后、重述、备考、分部、准则名、持续经营……）。
 * 同比、环比要各期一样；确认时已经只认公司合并口径（confirm.ts#isConsolidated），这里再核一遍各期用的是同一种写法。
 */
const BASIS = /\b(net|adjusted|restated|pro forma|non-gaap|non-ifrs|ifrs|u\.?s\.? gaap|gaap|continuing operations|discontinued|excluding|constant currency|recast|reclassified|segments?)\b/gi;
export const basisOf = (quotes: string[]): string => [...new Set((quotes.join(" ").toLowerCase().match(BASIS) ?? []).map((w) => w.replace(/s$/, "")))].sort().join(",");
function combine<A, R>(list: Array<Got<A>>, fn: (v: A[]) => R): Got<R> {
  const ok = list.filter(isOk);
  return ok.length === list.length ? { s: "ok", v: fn(ok.map((g) => g.v)), q: ok.flatMap((g) => g.q) } : worst(list);
}
const all = (list: Array<Got<boolean>>): Got<boolean> => {
  const no = list.find((g) => isOk(g) && !g.v);
  return no ?? combine(list, () => true);
};
const any = (list: Array<Got<boolean>>): Got<boolean> => {
  const yes = list.find((g) => isOk(g) && g.v);
  return yes ?? combine(list, () => false);
};

const NO_MAIN = new Set(["shares_outstanding", "shares_outstanding_prior_year"]);
const FLOW_OR_BALANCE = /^(current_(assets|liabilities)|operating_cash_flow|revenue|gross_profit|deferred_revenue_change|unrestricted_cash|ai_cloud_gross_profit)_?/;

export function derive(facts: StoredFact[], filings: Filing[], limits: Limits): StoredFact[] {
  const byId = new Map<string, StoredFact>();
  for (const f of facts) if (!(f.key in DERIVED_UNITS)) byId.set(`${f.accession}|${f.key}|${f.period}`, f);
  const order = [...filings].sort((a, b) => (a.filedOn === b.filedOn ? (a.accession < b.accession ? -1 : 1) : a.filedOn < b.filedOn ? -1 : 1));
  const own = new Map<string, StoredFact[]>();
  for (const f of byId.values()) own.set(f.accession, [...(own.get(f.accession) ?? []), f]);
  /** 这份披露报告的那一季：它的财务数字里最新的一期（比较列都更早）。 */
  const main = new Map<string, string>();
  for (const [accession, list] of own) {
    const p = list.filter((f) => !NO_MAIN.has(f.key) && FLOW_OR_BALANCE.test(f.key)).map((f) => f.period).sort().at(-1);
    if (p) main.set(accession, p);
  }
  const num = (accession: string, key: string, period: string): Got<Decimal> => {
    const f = byId.get(`${accession}|${key}|${period}`);
    if (!f) return { s: "missing" };
    return f.status === "confirmed" && f.value !== null ? { s: "ok", v: new Decimal(f.value), q: f.quote ? [f.quote] : [] } : { s: f.status === "void" ? "void" : "pending" };
  };
  const out: StoredFact[] = [];
  const put = (accession: string, key: DerivedKey, period: string, got: Got<string | boolean>, extra: { asOf?: string | null; method?: string; quote?: string } = {}) => {
    if (got.s === "missing") return;
    const ok = got.s === "ok";
    const status: FactStatus = got.s === "ok" ? "confirmed" : got.s;
    out.push({
      accession, key, period, unit: DERIVED_UNITS[key], status, value: ok ? String(got.v) : null, asOf: extra.asOf ?? null,
      // 几条依据各占一行，每一行都是原文里的逐字引用。
      quote: ok ? [...new Set(got.q)].join("\n") || null : null, method: extra.method ?? "code", reason: ok ? null : (got.why ?? `input-${got.s}`),
    });
  };
  const exOf = (accession: string, period: string) =>
    combine([num(accession, "operating_cash_flow_usd", period), num(accession, "deferred_revenue_change_usd", period)], ([ocf, deferred]) => (ocf as Decimal).minus(deferred as Decimal));
  const marginOf = (accession: string, period: string): Got<Decimal> => {
    const g = num(accession, "gross_profit_usd", period);
    const r = num(accession, "revenue_usd", period);
    return isOk(r) && r.v.lte(0) ? { s: "missing" } : combine([g, r], ([gross, rev]) => (gross as Decimal).div(rev as Decimal));
  };
  const rises = (a: Got<Decimal>, b: Got<Decimal>) => combine([a, b], ([later, earlier]) => (later as Decimal).gt(earlier as Decimal));
  /** 同比、环比：两期的口径要一样（返修 r4 F6），不一样的待核实。 */
  const risesSame = (a: Got<Decimal>, b: Got<Decimal>): Got<boolean> => (isOk(a) && isOk(b) && basisOf(a.q) !== basisOf(b.q) ? { s: "pending", why: "basis-mismatch" } : rises(a, b));

  for (const d of order) {
    rate(d);
    shares(d);
    const q = main.get(d.accession);
    if (!q) continue;
    const a = d.accession;
    const asOf = quarterEnd(q);
    const before = order.slice(0, order.indexOf(d));
    /** 报告某一季的那份披露（在这一份之前发布的最新一份）。 */
    const release = (period: string) => [...before].reverse().find((x) => main.get(x.accession) === period)?.accession;
    const prev = addQuarters(q, -1);
    const prevRelease = release(prev);

    // 除不尽时往不利的方向取，不让 0.99996 显示成 1。
    const ratio = combine([num(a, "current_assets_usd", q), num(a, "current_liabilities_usd", q)], ([x, y]) => ((y as Decimal).gt(0) ? trim((x as Decimal).div(y as Decimal).toDecimalPlaces(4, Decimal.ROUND_DOWN)) : ""));
    if (!isOk(ratio) || ratio.v) put(a, "current_ratio", q, ratio, { asOf, method: "code+models" });

    const ex = exOf(a, q);
    put(a, "operating_cash_ex_prepayments_usd", q, isOk(ex) ? { ...ex, v: money(ex.v) } : ex, { asOf });

    // 连续两季环比：每一次环比都只用同一份业绩稿里的两列，不拿旧稿子的数和新稿子的数比（CR-007，会计准则可能换过）。
    const second = <T,>(f: (accession: string) => Got<T>): Got<T> => (prevRelease ? f(prevRelease) : { s: "missing" });
    const floor = isOk(ex) ? { ...ex, v: ex.v.gte(limits.cashFloorUsd) } : ex;
    put(a, "operating_cash_improved", q, all([floor, rises(ex, exOf(a, prev)), second((r) => rises(exOf(r, prev), exOf(r, addQuarters(q, -2))))]), { asOf });

    const revenue = (p: string) => num(a, "revenue_usd", p);
    const grows = all([risesSame(revenue(q), revenue(prev)), risesSame(revenue(q), revenue(addQuarters(q, -4)))]);
    const margin = all([risesSame(marginOf(a, q), marginOf(a, prev)), second((r) => risesSame(marginOf(r, prev), marginOf(r, addQuarters(q, -2))))]);
    put(a, "revenue_or_margin_improving", q, any([grows, margin]), { asOf });

    const positive = (g: Got<Decimal>) => combine([g], ([v]) => (v as Decimal).gt(0));
    const cloudPrev = num(a, "ai_cloud_gross_profit_usd", prev);
    put(a, "ai_cloud_margin_positive_2q", q, all([positive(num(a, "ai_cloud_gross_profit_usd", q)), positive(cloudPrev.s === "missing" && prevRelease ? num(prevRelease, "ai_cloud_gross_profit_usd", prev) : cloudPrev)]), { asOf });

    // 现金够一年：最近四季各用报告那一季的业绩稿；净流出 = −(经营现金流 + 出售数字资产所得 − 资本开支)。
    const quarters = [0, -1, -2, -3].map((n) => ({ p: addQuarters(q, n), from: n === 0 ? a : release(addQuarters(q, n)) }));
    const flows = quarters.map(({ p, from }): Got<Decimal> =>
      from ? combine([num(from, "operating_cash_flow_usd", p), num(from, "digital_asset_proceeds_usd", p), num(from, "capex_usd", p)], ([o, s, c]) => (o as Decimal).plus(s as Decimal).minus(c as Decimal)) : { s: "missing" });
    const runway = combine([num(a, "unrestricted_cash_usd", q), ...flows], ([cash, ...f]) => (cash as Decimal).plus(f.reduce((x, y) => x.plus(y), new Decimal(0))).gte(0));
    put(a, "cash_positive_or_runway", q, any([positive(num(a, "operating_cash_flow_usd", q)), runway]), { asOf });
  }
  for (const d of order) rent(d);
  return [...new Map(out.map((f) => [`${f.accession}|${f.key}|${f.period}`, f])).values()];

  /** 条款键一份披露一个，期间都是发布那一季。 */
  function term(d: Filing, key: string): StoredFact | undefined {
    return byId.get(`${d.accession}|${key}|${quarterOf(d.filedOn)}`);
  }

  function rate(d: Filing) {
    const names = ["financing_disclosed_rate_pct", "financing_coupon_pct", "financing_issue_price_pct", "financing_fees_usd", "financing_principal_usd", "financing_net_proceeds_usd", "financing_maturity"];
    const got = names.map((k) => term(d, k));
    const present = got.filter((f) => f !== undefined);
    // 只有本金、到期日这类数，没有任何价格或利率：不是利率披露，不写。
    if (!got.slice(0, 2).some(Boolean)) return;
    const disclosed = got[0]?.status === "confirmed" ? got[0] : undefined;
    // 返修 r4 F7：付息频率按同一笔债归集、核过的那一行（check.ts#frequencyDraft）；它待核实或作废时利率也是；没有这一行才按票面那一句（没写按每半年）。
    const freq = term(d, PAYMENTS_PER_YEAR);
    const inputs = freq ? [...present, freq] : present;
    const broken = disclosed ? undefined : (inputs.find((f) => f.status === "pending") ?? inputs.find((f) => f.status === "void"));
    const period = quarterOf(d.filedOn);
    if (broken) return put(d.accession, "financing_effective_rate_pct", period, { s: broken.status === "void" ? "void" : "pending" });
    const dec = (i: number) => (got[i]?.value ? new Decimal(got[i].value) : undefined);
    const r = effectiveRate({
      disclosedPct: dec(0), couponPct: dec(1), issuePricePct: dec(2), feesUsd: dec(3), principalUsd: dec(4), netUsd: dec(5), maturity: got[6]?.value ?? undefined,
      issuedOn: d.filedOn, perYear: freq?.value ? Number(freq.value) : paymentsPerYear(got[1]?.quote ?? ""), couponPlusPct: new Decimal(limits.couponPlusPct),
    });
    if (!r) return;
    const quotes = (disclosed ? [disclosed] : inputs).flatMap((f) => (f.quote ? [f.quote] : []));
    put(d.accession, "financing_effective_rate_pct", period, r.ok ? { s: "ok", v: r.pct, q: quotes } : { s: "void", why: r.reason }, { method: r.ok ? `code:${r.method}` : "code" });
  }

  /** 总股本同比（plan 2.3）：一年前的股数只认上一年同一天、或早于它不超过 31 天的；按业绩稿、中报、招股书、20-F 的顺序找。 */
  function shares(d: Filing) {
    if (!/^(6-K|20-F)/.test(d.form)) return;
    const mine = (own.get(d.accession) ?? []).filter((f) => f.key === "shares_outstanding" && f.asOf !== null && quarterEnd(f.period) === f.asOf).sort((x, y) => (x.period < y.period ? 1 : -1))[0];
    if (!mine?.asOf) return;
    const target = yearBefore(mine.asOf);
    const from = plusDays(target, -limits.shareLookbackDays);
    const rank = (x: Filing): number => (x.form.startsWith("6-K") ? (main.has(x.accession) ? 1 : 2) : /^(424B|F-1|F-3|FWP)/.test(x.form) ? 3 : x.form.startsWith("20-F") ? 4 : 9);
    const best = order
      .filter((x) => x.accession !== d.accession && x.filedOn < d.filedOn && rank(x) < 9)
      .flatMap((x) => (own.get(x.accession) ?? []).filter((f) => f.key === "shares_outstanding" && f.status === "confirmed" && f.asOf !== null && f.asOf >= from && f.asOf <= target).map((f) => ({ x, f })))
      .sort((l, r) => rank(l.x) - rank(r.x) || (l.f.asOf === r.f.asOf ? (l.x.filedOn < r.x.filedOn ? 1 : -1) : (l.f.asOf ?? "") < (r.f.asOf ?? "") ? 1 : -1))[0];
    const quote = (f: StoredFact) => (f.quote ? [f.quote] : []);
    const now: Got<Decimal> = mine.status === "confirmed" && mine.value ? { s: "ok", v: new Decimal(mine.value), q: quote(mine) } : { s: mine.status === "void" ? "void" : "pending" };
    if (best?.f.value) put(best.x.accession, "shares_outstanding_prior_year", quarterOf(target), { s: "ok", v: best.f.value, q: quote(best.f) }, { asOf: best.f.asOf, method: best.f.method });
    const prior: Got<Decimal> = best?.f.value && new Decimal(best.f.value).gt(0) ? { s: "ok", v: new Decimal(best.f.value), q: quote(best.f) } : { s: "void", why: "no-prior-year-shares" };
    const growth: Got<string> = now.s === "ok" && prior.s === "void" ? prior : combine([now, prior], ([x, y]) => trim((x as Decimal).div(y as Decimal).minus(1).times(100).toDecimalPlaces(4, Decimal.ROUND_CEIL)));
    put(d.accession, "share_growth_yoy_pct", mine.period, growth, { asOf: mine.asOf });
  }

  /** Tydal 租金实收（plan 2.3）：至少一个完整季度确认了租金，且披露了收款，或应收款增加额小于这一季的租金。 */
  function rent(d: Filing) {
    const income = (own.get(d.accession) ?? []).filter((f) => f.key === "tydal_rent_income_usd").sort((x, y) => (x.period < y.period ? 1 : -1))[0];
    if (!income) return;
    const r = num(d.accession, "tydal_rent_income_usd", income.period);
    const full = num(d.accession, "rent_full_quarters", quarterOf(d.filedOn));
    const paid = term(d, "tydal_rent_received");
    // 没披露收款就是"没有披露"，按否；再看应收款增加额。
    const received: Got<boolean> = !paid ? { s: "ok", v: false, q: [] } : paid.status === "confirmed" ? { s: "ok", v: paid.value === "true", q: paid.quote ? [paid.quote] : [] } : { s: paid.status === "void" ? "void" : "pending" };
    const less = combine([num(d.accession, "tydal_rent_receivable_increase_usd", income.period), r], ([up, got]) => (up as Decimal).lt(got as Decimal));
    put(d.accession, "tydal_rent_collected", income.period, all([combine([r], ([v]) => (v as Decimal).gt(0)), combine([full], ([v]) => (v as Decimal).gte(1)), any([received, less])]), { asOf: quarterEnd(income.period) });
  }
}

const trim = (d: Decimal): string => d.toFixed(Math.max(2, d.decimalPlaces()));
const money = (d: Decimal): string => (d.isInteger() ? d.toFixed(0) : d.toFixed(2));
