import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { easternDate } from "@/lib/calendar";
import type { RuleFact } from "@/lib/contracts/fact";
import { factQuarter, parseQuarter, type Quarter, quarterEnd, quarterLabel, sameQuarter } from "./quarter";

// 事实的取用口径（plan 2.3、W-07）。同一个键可以有多份披露、多个期间，这里定"现在算数的是哪一条"：
//   - 只看判断时刻（cutoff）以前公布的；作废的不看。一次任务只有这一条截止线：红线判断的输入和 W-08 判断凭据的写入对象
//     都用 sees() 筛（第 3 轮审查 F1）；
//   - 期间先规范化（quarter.ts）：Q2 2027、2027Q2、2027-Q2 是同一季度（第 3 轮审查 F2–F5）；
//   - 按季度报的键先比期间再比公布时间（后来的文件重述旧季度，不盖过新季度）；其余的键只比公布时间；
//   - 最新一条还是"待核实"时，条件按待核实（不满足），不退回旧的那条。

/** 按报告期报的键（条件和卖出按 periods.ts 的最新适用季度取这些键）。 */
export const PERIODIC: ReadonlySet<string> = new Set([
  "tydal_rent_collected", "ai_cloud_margin_positive_2q", "operating_cash_improved", "current_ratio", "share_growth_yoy_pct", "cash_positive_or_runway",
  "revenue_or_margin_improving", "rent_full_quarters", "operating_cash_ex_prepayments_usd", "operating_cash_flow_usd", "deferred_revenue_change_usd", "interest_expense_usd",
  "maintenance_capex_usd", "atm_quarter_net_usd", "other_offering",
]);

/**
 * 一次事件（扩额、条款撤回或更改）：编号由事件本身的要素定（写了事件日期的按日期，没写的只能按披露本身），同一事件的重述都归到这里。
 * 说"否"的披露写了同一事件日期，是对这次事件的更正；没写日期的"否"说不清指哪次事件，不动任何事件（第 2 轮审查 F4）。
 */
export type FactEvent = {
  id: string;
  /** 事件现在这一段成立从哪份披露起；更正为"否"之后再说"是"的，从再说"是"的那份起。 */
  origin: RuleFact;
  /** 完整历史里关于这次事件的最新一条是不是"是"。 */
  applies: boolean;
  /** origin 公布的美东日期；公布时间不明的为 null。 */
  knownOn: string | null;
};

/** 期间的最后一天：季度（quarter.ts 认的各种写法）、2027-H1、2027-03、2027-03-31、2027、FY2027；认不出返回 null。 */
export function periodEnd(period: string): string | null {
  const p = period.trim();
  const quarter = parseQuarter(p);
  if (quarter) return quarterEnd(quarter);
  const end = (y: string, month: number) => DateTime.utc(Number(y), month, 1).endOf("month").toISODate();
  let m = /^(\d{4})-?H([12])$/i.exec(p);
  if (m) return end(m[1] as string, Number(m[2]) * 6);
  m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(p);
  if (m) return end(m[1] as string, Number(m[2]));
  m = /^(?:FY)?(\d{4})$/i.exec(p);
  if (m) return end(m[1] as string, 12);
  return /^\d{4}-\d{2}-\d{2}$/.test(p) && DateTime.fromISO(p, { zone: "utc" }).isValid ? p : null;
}

/** 比较期间用的写法：认得出的季度用规范写法，其余用原文（去掉首尾空白）。 */
export const periodId = (period: string): string => {
  const quarter = parseQuarter(period);
  return quarter ? quarterLabel(quarter) : period.trim();
};

export const isTrue = (f: RuleFact | null): boolean => f?.value === "true";

export function numberOf(f: RuleFact | null): Decimal | null {
  return f?.value && /^-?\d+(\.\d+)?$/.test(f.value.trim()) ? new Decimal(f.value.trim()) : null;
}

export class FactBook {
  private readonly byKey = new Map<string, RuleFact[]>();
  private readonly kept: RuleFact[] = [];
  private readonly undated: "skip" | "newest";
  /** 判断时刻（毫秒）。 */
  readonly cutoffMs: number;

  /** undated：公布时间不明的事实怎么办。条件一律不看（不拿来买）；红线照看，当作刚公布。 */
  constructor(facts: readonly RuleFact[], cutoff: Date, undated: "skip" | "newest" = "skip") {
    this.cutoffMs = cutoff.getTime();
    this.undated = undated;
    const filed = (f: RuleFact) => this.filedMs(f);
    for (const f of facts) {
      if (f.status === "void" || !this.sees(f.filedAt)) continue;
      this.kept.push(f);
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

  /**
   * 截止线：公布时刻 filedAt 的披露在这本账里算不算（含截止时刻本身）。公布时间不明的按 undated：skip 不算，newest 当作刚公布、算。
   * 事实按它筛；rules.decide 给披露写 W-08 判断凭据时也按它筛——没进判断的披露不得凭据（第 3 轮审查 F1）。
   */
  sees(filedAt: string | null): boolean {
    if (filedAt === null) return this.undated === "newest";
    const t = Date.parse(filedAt);
    return !Number.isNaN(t) && t <= this.cutoffMs;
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

  /** 这个键截止线以前的全部事实（含待核实，不含作废），排序同 latest。 */
  all(key: string): readonly RuleFact[] {
    return this.byKey.get(key) ?? [];
  }

  /**
   * 某个规范化季度里公布最晚的那条（含待核实，不含作废）：同季的更正以最新的为准，不论原文把期间写成哪种样子。
   * 调用方按"最新确认值"用：它是待核实的就按缺数，不退回同季更早的确认值，也不退回别的季度（第 3 轮审查 F4、F5）。
   */
  inQuarter(key: string, quarter: Quarter): RuleFact | null {
    let best: RuleFact | null = null;
    for (const f of this.all(key)) {
      if (!sameQuarter(factQuarter(key, f.period), quarter)) continue;
      if (!best || this.filedMs(f) > this.filedMs(best) || (this.filedMs(f) === this.filedMs(best) && f.accession > best.accession)) best = f;
    }
    return best;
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
    return this.since(f.key, (x) => x.value === f.value && (!PERIODIC.has(f.key) || periodId(x.period) === periodId(f.period))) ?? f;
  }

  /** 公布时刻（毫秒）；公布时间不明的当作判断时刻。 */
  filedMs(f: RuleFact): number {
    return f.filedAt === null ? this.cutoffMs : Date.parse(f.filedAt);
  }

  /** 这些键的事实在判断时刻以前公布的各个时刻，早的在前（不含判断时刻本身）。 */
  filedTimes(keys: ReadonlySet<string>): number[] {
    const out = new Set<number>();
    for (const f of this.kept) if (keys.has(f.key) && this.filedMs(f) < this.cutoffMs) out.add(this.filedMs(f));
    return [...out].sort((a, b) => a - b);
  }

  /** 倒回到 t 那一刻的同一本账：只看 t 以前（strict 时不含 t）公布的。公布时间不明的只在判断时刻本身算数。 */
  upTo(t: number, strict = false): FactBook {
    const kept = this.kept.filter((f) => (strict ? this.filedMs(f) < t : this.filedMs(f) <= t));
    return new FactBook(kept, new Date(strict ? t - 1 : t), this.undated);
  }

  /** 事件类的键（是非值）按事件归并，早公布的事件在前；只看已确认的。 */
  events(key: string): FactEvent[] {
    const groups = new Map<string, RuleFact[]>();
    for (const f of this.confirmed(key)) {
      const id = f.asOf ? `on:${f.asOf}` : f.value === "true" ? `acc:${f.accession}` : null;
      if (id) groups.set(id, [...(groups.get(id) ?? []), f]);
    }
    const out: FactEvent[] = [];
    for (const [id, list] of groups) {
      list.sort((a, b) => this.filedMs(a) - this.filedMs(b) || (a.accession < b.accession ? -1 : a.accession > b.accession ? 1 : 0));
      let origin: RuleFact | null = null;
      for (const f of list) origin = isTrue(f) ? origin ?? f : null;
      const first = origin ?? (list.find(isTrue) as RuleFact | undefined);
      if (!first) continue;
      out.push({ id, origin: first, applies: origin !== null, knownOn: first.filedAt ? easternDate(first.filedAt) : null });
    }
    return out.sort((a, b) => this.filedMs(a.origin) - this.filedMs(b.origin) || (a.id < b.id ? -1 : 1));
  }
}
