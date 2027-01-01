import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { easternDate } from "@/lib/calendar";
import type { RuleFact } from "@/lib/contracts/fact";

// 事实的取用口径（plan 2.3、W-07）。同一个键可以有多份披露、多个期间，这里定"现在算数的是哪一条"：
//   - 只看判断时刻（cutoff）以前公布的；作废的不看；
//   - 按季度报的键先比期间再比公布时间（后来的文件重述旧季度，不盖过新季度）；其余的键只比公布时间；
//   - 最新一条还是"待核实"时，条件按待核实（不满足），不退回旧的那条。

/** 按报告期报的键。 */
const PERIODIC: ReadonlySet<string> = new Set([
  "tydal_rent_collected", "ai_cloud_margin_positive_2q", "operating_cash_improved", "current_ratio", "share_growth_yoy_pct", "cash_positive_or_runway",
  "revenue_or_margin_improving", "rent_full_quarters", "operating_cash_ex_prepayments_usd", "interest_expense_usd", "maintenance_capex_usd", "atm_quarter_net_usd", "other_offering",
]);

/** 期间的最后一天：2027-Q1、2027-H1、2027-03、2027-03-31、2027、FY2027；认不出返回 null。 */
export function periodEnd(period: string): string | null {
  const p = period.trim();
  const end = (y: string, month: number) => DateTime.utc(Number(y), month, 1).endOf("month").toISODate();
  let m = /^(\d{4})-?Q([1-4])$/i.exec(p);
  if (m) return end(m[1] as string, Number(m[2]) * 3);
  m = /^(\d{4})-?H([12])$/i.exec(p);
  if (m) return end(m[1] as string, Number(m[2]) * 6);
  m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(p);
  if (m) return end(m[1] as string, Number(m[2]));
  m = /^(?:FY)?(\d{4})$/i.exec(p);
  if (m) return end(m[1] as string, 12);
  return /^\d{4}-\d{2}-\d{2}$/.test(p) && DateTime.fromISO(p, { zone: "utc" }).isValid ? p : null;
}

export const isTrue = (f: RuleFact | null): boolean => f?.value === "true";

export function numberOf(f: RuleFact | null): Decimal | null {
  return f?.value && /^-?\d+(\.\d+)?$/.test(f.value.trim()) ? new Decimal(f.value.trim()) : null;
}

export class FactBook {
  private readonly byKey = new Map<string, RuleFact[]>();

  /** undated：公布时间不明的事实怎么办。条件一律不看（不拿来买）；红线照看，当作刚公布。 */
  constructor(facts: readonly RuleFact[], cutoff: Date, undated: "skip" | "newest" = "skip") {
    const limit = cutoff.getTime();
    const filed = (f: RuleFact) => (f.filedAt === null ? limit : Date.parse(f.filedAt));
    for (const f of facts) {
      if (f.status === "void" || filed(f) > limit || (f.filedAt === null && undated === "skip")) continue;
      this.byKey.set(f.key, [...(this.byKey.get(f.key) ?? []), f]);
    }
    const rank = (f: RuleFact) => (PERIODIC.has(f.key) ? periodEnd(f.period) ?? f.asOf ?? easternDate(new Date(filed(f))) : "");
    for (const list of this.byKey.values()) {
      list.sort((a, b) => {
        const ra = rank(a), rb = rank(b);
        if (ra !== rb) return ra < rb ? -1 : 1;
        return filed(a) - filed(b) || (a.accession < b.accession ? -1 : a.accession > b.accession ? 1 : 0);
      });
    }
  }

  /** 现在算数的那条，可能是待核实。 */
  latest(key: string): RuleFact | null {
    return this.byKey.get(key)?.at(-1) ?? null;
  }

  confirmed(key: string): RuleFact[] {
    return (this.byKey.get(key) ?? []).filter((f) => f.status === "confirmed");
  }

  latestConfirmed(key: string): RuleFact | null {
    return this.confirmed(key).at(-1) ?? null;
  }

  /** 某个期间里最新的已确认事实。 */
  inPeriod(key: string, period: string): RuleFact | null {
    return this.confirmed(key).filter((f) => f.period === period).at(-1) ?? null;
  }

  /** 从最新一条已确认的往回，一直成立的那一段从哪一条开始；最新一条就不成立时返回 null。 */
  since(key: string, holds: (f: RuleFact) => boolean): RuleFact | null {
    let start: RuleFact | null = null;
    for (const f of this.confirmed(key).reverse()) {
      if (!holds(f)) break;
      start = f;
    }
    return start;
  }

  /** 同一个说法（同值；按季度报的还要同期间）最早出自哪份披露：之后的文件照抄一遍不算新依据（plan 2.4）。 */
  origin(f: RuleFact): RuleFact {
    return this.since(f.key, (x) => x.value === f.value && (!PERIODIC.has(f.key) || x.period === f.period)) ?? f;
  }
}
