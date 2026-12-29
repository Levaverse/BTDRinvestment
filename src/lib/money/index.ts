import { createHash } from "node:crypto";
import Decimal from "decimal.js";

// 金额口径（plan 2.1、2.9"舍入"）：一律十进制，不用浮点。下单金额 2 位小数；跟投账本 6 位小数。
const Dec = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type Num = Decimal.Value;
export const D = (x: Num): Decimal => new Dec(x);

export const isDecimalString = (s: unknown): s is string => typeof s === "string" && /^-?\d+(\.\d+)?$/.test(s);

/** 向下取到分。 */
export const roundDown2 = (x: Num): string => D(x).toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2);
/** 向上取到分。 */
export const roundUp2 = (x: Num): string => D(x).toDecimalPlaces(2, Decimal.ROUND_UP).toFixed(2);
/** 账本 6 位小数（向下）。 */
export const ledger6 = (x: Num): string => D(x).toDecimalPlaces(6, Decimal.ROUND_DOWN).toFixed(6);

/** 按步长向下取整（股数、提现精度 withdrawIntegerMultiple）。 */
export function floorToStep(x: Num, step: Num): string {
  const s = D(step);
  if (s.lte(0)) throw new Error("步长要大于 0");
  return D(x).div(s).floor().mul(s).toFixed(s.decimalPlaces());
}

/** 买入限价 = 参考价 × 1.02 与防追高上限两者取小，向下舍入到分（plan 2.1）。 */
export function buyLimitPrice(reference: Num, chaseCap: Num, multiplier: Num = "1.02"): string {
  return roundDown2(Decimal.min(D(reference).mul(multiplier), D(chaseCap)));
}

/** 卖出限价 = 参考价 × 0.98 与确认时的价格下限两者取大，向上舍入到分（plan 2.7 第 8 条）。 */
export function sellLimitPrice(reference: Num, floor: Num, multiplier: Num = "0.98"): string {
  return roundUp2(Decimal.max(D(reference).mul(multiplier), D(floor)));
}

/** 赎回卖出没有确认价：当天参考价 × 0.98，向上舍入到分（例：3.01 → 2.95）。 */
export const redeemSellLimitPrice = (reference: Num, multiplier: Num = "0.98"): string => roundUp2(D(reference).mul(multiplier));

/** 股数 = 按步长向下取整（（可用金额 − 0.50）÷ 限价）；不足 0 记 0。 */
export function buyQuantity(available: Num, limit: Num, step: Num = "1", feeReserve: Num = "0.50"): string {
  const budget = D(available).minus(feeReserve);
  if (budget.lte(0) || D(limit).lte(0)) return floorToStep(0, step);
  return floorToStep(budget.div(limit), step);
}

/** 可用金额 = 三者取最小：本笔剩余、授权剩余、子账户可用现金。 */
export const availableToBuy = (remainingTranche: Num, remainingAuthorization: Num, freeCash: Num): string =>
  Decimal.min(D(remainingTranche), D(remainingAuthorization), D(freeCash)).toFixed();

/** 十进制原值的写法：至少 2 位小数，原值更长就照原值写，不四舍五入（地基返修 a3：F4、F5、F11）。 */
export const plain = (x: Num): string => {
  const v = D(x);
  return v.toFixed(Math.max(2, v.decimalPlaces()));
};

/**
 * 预留 = 限价 × 股数 + 0.50（plan 2.1、2.7）。账本 6 位小数：碎股时乘积可能超过 6 位，向上取到 6 位，预留永远不少于实际需要。
 * 例：3.06 × 32 + 0.50 = 98.42；碎股 3.00 × 0.001 + 0.50 = 0.503（原来写成 0.50，少预留，地基返修 a3：F4）。
 */
export const reservation = (limit: Num, quantity: Num, feeReserve: Num = "0.50"): string =>
  plain(D(limit).mul(quantity).plus(feeReserve).toDecimalPlaces(6, Decimal.ROUND_UP));

/**
 * clientOrderId 由唯一键、尝试号和范围推导，36 位，符合 ^[a-zA-Z0-9-_]{32,36}$（BN-09）。
 * 同一笔同一次尝试永远得到同一个编号，所以重启后按同一个编号查单，不换号重下。
 */
export function clientOrderId(scope: string, intentKey: string, attempt: number): string {
  if (!/^[a-z0-9-]{1,16}$/.test(intentKey)) throw new Error("唯一键只许小写字母、数字、短横线，最长 16 位");
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 999) throw new Error("尝试号是 1 到 999 的整数");
  const head = `${intentKey}-${attempt}-`;
  const hash = createHash("sha256").update(`${scope}|${intentKey}|${attempt}`).digest("hex");
  return head + hash.slice(0, 36 - head.length);
}

export type Share = { holder: string; numerator: Num };

/**
 * 最大余数法分摊（plan 2.9"舍入"，Q12）：每人先按份额向下取到步长，剩下的按小数部分从大到小一个步长一个步长地分，平局给发起人。
 * 例：99 股按 1/3、2/3 → 33 与 66；手续费 0.50 按 0.01 → 0.17 与 0.33。合计永远等于 total。
 * 余数用整数精确比较：总额先换成 n 个步长，每人的余数是 n × 分子 除以 分母 的余数，不经过会舍入的除法，
 * 所以数学上相同的余数一定判为平局（地基返修 a3：F2）。总额不是步长的整数倍时拒绝，不悄悄舍掉尾数（F3）。
 */
export function allocateLargestRemainder(total: Num, shares: Share[], denominator: Num, step: Num, ownerHolder = "owner"): Record<string, string> {
  const t = D(total);
  const s = D(step);
  const den = D(denominator);
  if (den.lte(0) || s.lte(0)) throw new Error("分母与步长要大于 0");
  if (t.lt(0)) throw new Error("分摊的总额不能为负");
  if (shares.some((x) => D(x.numerator).lt(0))) throw new Error("份额的分子不能为负");
  const sumNum = shares.reduce((acc, x) => acc.plus(x.numerator), D(0));
  if (!sumNum.eq(den)) throw new Error("份额的分子之和要等于分母");
  const n = t.div(s);
  if (!n.isInteger()) throw new Error(`总额 ${t.toFixed()} 不是步长 ${s.toFixed()} 的整数倍`);
  const rows = shares.map((x) => {
    const scaled = n.mul(x.numerator);
    const rem = scaled.mod(den);
    return { holder: x.holder, units: scaled.minus(rem).div(den), rem };
  });
  let left = n.minus(rows.reduce((acc, r) => acc.plus(r.units), D(0)));
  const order = [...rows].sort((a, b) => {
    const c = b.rem.comparedTo(a.rem);
    if (c !== 0) return c;
    if (a.holder === ownerHolder) return -1;
    if (b.holder === ownerHolder) return 1;
    return a.holder < b.holder ? -1 : 1;
  });
  for (const r of order) {
    if (left.lte(0)) break;
    r.units = r.units.plus(1);
    left = left.minus(1);
  }
  return Object.fromEntries(rows.map((r) => [r.holder, r.units.mul(s).toFixed(s.decimalPlaces())]));
}

/**
 * 赎回算账（plan 2.9"算账与付款"）：盈利 = 所得 − 本金，按账本 6 位原值算，不提前取到分；盈利大于 0 时发起人得 20%（向下取到 0.01）；
 * 应付 = 所得 − 发起人所得 − 提现费，再按这条链的提现精度（withdrawIntegerMultiple）向下取，只舍去转不出去的部分。
 * 提现精度必须由调用方从币安读到后传入；缺了就拒绝，不擅自按分取（地基返修 a3：F5）。
 */
export function settleRedemption(input: { proceeds: Num; principal: Num; withdrawFee: Num; withdrawMultiple: Num; ownerShare?: Num }) {
  if (input.withdrawMultiple === undefined || input.withdrawMultiple === null || input.withdrawMultiple === "") throw new Error("缺这条链的提现精度（withdrawIntegerMultiple）");
  const proceeds = D(input.proceeds);
  const profit = proceeds.minus(input.principal);
  const ownerTake = profit.gt(0) ? D(roundDown2(profit.mul(input.ownerShare ?? "0.20"))) : D(0);
  const raw = proceeds.minus(ownerTake).minus(input.withdrawFee);
  const payable = floorToStep(Decimal.max(raw, 0), input.withdrawMultiple);
  return { profit: plain(profit), ownerTake: ownerTake.toFixed(2), payable };
}
