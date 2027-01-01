import Decimal from "decimal.js";
import { DateTime } from "luxon";

// 实际利率（plan 2.3，CR-007）：① 披露的实际利率；② 票面、发行价和费用；③ 票面和净筹资额；④ 只给发行价：费用按 0 算一次，
// 和票面加 1 个百分点取较高的；⑤ 只有票面：加 1 个百分点。年化按复利，四舍五入到 0.01 个百分点。
export type RateInputs = {
  disclosedPct?: Decimal;
  couponPct?: Decimal;
  issuePricePct?: Decimal;
  feesUsd?: Decimal;
  principalUsd?: Decimal;
  netUsd?: Decimal;
  maturity?: string;
  issuedOn: string;
  perYear: number;
  couponPlusPct: Decimal;
};
export type RateResult = { ok: true; pct: string; method: string } | { ok: false; reason: string } | null;

/** 付息频率按披露的写法认，没写按每半年。 */
export function paymentsPerYear(text: string): number {
  if (/semi-?\s?annual|half-?year|twice a year|every six months/i.test(text)) return 2;
  if (/quarterly|every three months/i.test(text)) return 4;
  if (/\bmonthly\b/i.test(text)) return 12;
  if (/\bannually\b|\byearly\b|annual installments/i.test(text)) return 1;
  return 2;
}

/** 到期收益率（年化，百分数）：让到手的钱等于各期利息与到期本金的现值。二分法求每期利率。 */
export function yieldToMaturity(receivedPct: number, couponPct: number, periods: number, perYear: number): number {
  const c = couponPct / perYear;
  const pv = (r: number) => {
    let sum = 0;
    for (let i = 1; i <= periods; i++) sum += c / (1 + r) ** i;
    return sum + 100 / (1 + r) ** periods;
  };
  let lo = -0.5;
  let hi = 5;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (pv(mid) > receivedPct) lo = mid;
    else hi = mid;
  }
  return ((1 + (lo + hi) / 2) ** perYear - 1) * 100;
}

const pct = (v: Decimal.Value) => new Decimal(v).toFixed(2, Decimal.ROUND_HALF_UP);

export function effectiveRate(i: RateInputs): RateResult {
  if (i.disclosedPct) return { ok: true, pct: pct(i.disclosedPct), method: "disclosed-rate" };
  const coupon = i.couponPct;
  if (!coupon) return null;
  const plus = coupon.plus(i.couponPlusPct);
  const months = i.maturity ? DateTime.fromISO(i.maturity, { zone: "utc" }).diff(DateTime.fromISO(i.issuedOn, { zone: "utc" }), "months").months : 0;
  const periods = Math.round((months * i.perYear) / 12);
  const solve = (receivedPct: Decimal) => new Decimal(yieldToMaturity(receivedPct.toNumber(), coupon.toNumber(), periods, i.perYear));
  const usable = (received: Decimal): boolean => periods >= 1 && received.gt(0);
  const principal = i.principalUsd?.gt(0) ? i.principalUsd : undefined;
  if (i.issuePricePct && i.feesUsd) {
    const received = principal ? i.issuePricePct.minus(i.feesUsd.div(principal).times(100)) : new Decimal(0);
    return usable(received) ? { ok: true, pct: pct(solve(received)), method: "price-and-fees" } : { ok: false, reason: "terms-incomplete" };
  }
  if (i.netUsd) {
    const received = principal ? i.netUsd.div(principal).times(100) : new Decimal(0);
    return usable(received) ? { ok: true, pct: pct(solve(received)), method: "net-proceeds" } : { ok: false, reason: "terms-incomplete" };
  }
  if (i.issuePricePct) {
    return usable(i.issuePricePct) ? { ok: true, pct: pct(Decimal.max(solve(i.issuePricePct), plus)), method: "price-only" } : { ok: false, reason: "terms-incomplete" };
  }
  // 只写了费用、没有发行价和净额：不是"只有票面"，凑不齐算法要的数，不拿票面加 1 顶替（那样会算低）。
  if (i.feesUsd) return { ok: false, reason: "terms-incomplete" };
  return { ok: true, pct: pct(plus), method: "coupon-plus" };
}
