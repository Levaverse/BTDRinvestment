import type Decimal from "decimal.js";
import type { RuleFact } from "@/lib/contracts/fact";
import { type FactBook, numberOf } from "./facts-book";
import { type QuarterRead, readIn } from "./periods";
import type { Quarter } from "./quarter";

// 派生量只在这里算（第 7 轮审查 F1，docs/decisions/rules.md"派生量"）。规则要用的派生量——剔除客户预付款的经营现金流、
// 利息加维护支出、现金覆盖——由 rules 用同一季（periods.ts 定的最新适用季度）里最新确认的原始值自己算：
//   - 计算所需的原始值都已确认：按原始值算，不看 facts 给出的派生事实（它待核实、缺、和原始值对不上都不影响）；
//   - 原始值披露了但有一项待核实：按待核实；有一项缺或读不出：按缺数。都不退回派生事实、同季更早的值或旧季度；
//   - 这一季一项原始值都没披露、只有直接披露的派生值（披露本身只给了这个数）：按那条直接值的确认、待核实、缺处理。
// 调用方只拿 ok 的值做比较；不 ok 的按 need 发缺数或待核实通知，条件按不满足、红线不触发。

/** 算不出的是哪一项、为什么。fact 是让它算不出的那条（待核实或读不出的）；这一季根本没有时为 null。 */
export type Need = { what: "r3-cash" | "r3-interest" | "r3-maintenance"; state: "pending" | "missing"; fact: RuleFact | null };
/** deps：这次计算用到的披露（让判断改变的那份从这里取）。 */
export type Derived<T> = { ok: true; value: T; deps: RuleFact[] } | { ok: false; need: Need };

const confirmedNumber = (r: QuarterRead): Decimal | null => (r.state === "confirmed" ? numberOf(r.fact) : null);
const ok = <T>(value: T, deps: Array<RuleFact | null>): Derived<T> => ({ ok: true, value, deps: deps.filter((f): f is RuleFact => f !== null) });

/** 一组读数里先找待核实的，再找读不出的；都没有就是缺。 */
function needOf(what: Need["what"], reads: readonly QuarterRead[]): Derived<never> {
  const pending = reads.find((r) => r.state === "pending");
  if (pending) return { ok: false, need: { what, state: "pending", fact: pending.fact } };
  const unreadable = reads.find((r) => r.state === "confirmed" && numberOf(r.fact) === null);
  return { ok: false, need: { what, state: "missing", fact: unreadable?.fact ?? null } };
}

/** 剔除客户预付款的经营现金流 = 经营现金流 − 递延收入变动（plan 2.3）。 */
export function cashExPrepayments(book: FactBook, quarter: Quarter): Derived<Decimal> {
  const raw = [readIn(book, "operating_cash_flow_usd", quarter), readIn(book, "deferred_revenue_change_usd", quarter)] as const;
  const [ocf, prepaid] = raw.map(confirmedNumber);
  if (ocf && prepaid) return ok(ocf.minus(prepaid), raw.map((r) => r.fact));
  if (raw.some((r) => r.state !== "missing")) return needOf("r3-cash", raw);
  const direct = readIn(book, "operating_cash_ex_prepayments_usd", quarter);
  const v = confirmedNumber(direct);
  return v ? ok(v, [direct.fact]) : needOf("r3-cash", [direct]);
}

export type DebtService = { interest: Decimal; /** 这一季根本没披露维护支出为 null（plan 2.4：只比利息）。 */ maintenance: Decimal | null; total: Decimal };

/** 利息加维护支出。利息必须有；维护支出这一季没披露才只算利息，披露了但待核实或读不出按算不出。 */
export function debtService(book: FactBook, quarter: Quarter): Derived<DebtService> {
  const interestRead = readIn(book, "interest_expense_usd", quarter);
  const interest = confirmedNumber(interestRead);
  if (!interest) return needOf("r3-interest", [interestRead]);
  const maintenanceRead = readIn(book, "maintenance_capex_usd", quarter);
  if (maintenanceRead.state === "missing") return ok({ interest, maintenance: null, total: interest }, [interestRead.fact]);
  const maintenance = confirmedNumber(maintenanceRead);
  if (!maintenance) return needOf("r3-maintenance", [maintenanceRead]);
  return ok({ interest, maintenance, total: interest.plus(maintenance) }, [interestRead.fact, maintenanceRead.fact]);
}

export type Coverage = DebtService & { cash: Decimal; /** 现金流低于利息加维护支出。 */ short: boolean };

/** 现金覆盖：剔除预付款的经营现金流和利息加维护支出比（R3）。先核现金流，再核偿债。 */
export function cashCoverage(book: FactBook, quarter: Quarter): Derived<Coverage> {
  const cash = cashExPrepayments(book, quarter);
  if (!cash.ok) return cash;
  const debt = debtService(book, quarter);
  if (!debt.ok) return debt;
  return ok({ ...debt.value, cash: cash.value, short: cash.value.lt(debt.value.total) }, [...cash.deps, ...debt.deps]);
}
