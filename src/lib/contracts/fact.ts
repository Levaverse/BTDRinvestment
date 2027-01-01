import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { day, iso, IsoDate, isoInstant, Scope } from "./common";

// Fact：facts 提供，rules、console 使用（W-07）。状态不是"确认"的，一律按条件不满足，所以这里只返回 confirmed。
export const FactStatus = z.enum(["confirmed", "pending", "void"]);
export const FactSchema = z.object({
  scope: Scope,
  key: z.string().min(1),
  value: z.string().nullable(),
  unit: z.string().nullable(),
  period: z.string().min(1),
  asOf: IsoDate.nullable(),
  accession: z.string().min(1),
  quote: z.string().nullable(),
  method: z.string().min(1),
  status: FactStatus,
  producedBy: z.string(),
});
export type Fact = z.infer<typeof FactSchema>;

type Row = { fact_key: string; value: string | null; unit: string | null; period: string; as_of: unknown; accession: string; quote: string | null; method: string; status: string; produced_by: string };

export function toFact(scope: string, r: Row): Fact {
  return FactSchema.parse({ scope, key: r.fact_key, value: r.value, unit: r.unit, period: r.period, asOf: day(r.as_of), accession: r.accession, quote: r.quote, method: r.method, status: r.status, producedBy: r.produced_by });
}

export async function confirmedFacts(db: Queryable, scope: string, keys?: string[]): Promise<Fact[]> {
  const found = await db.query<Row>(
    "select fact_key, value, unit, period, as_of, accession, quote, method, status, produced_by from facts where scope = $1 and status = 'confirmed' and ($2::text[] is null or fact_key = any($2::text[])) order by fact_key, period",
    [scope, keys ?? null],
  );
  return found.rows.map((r) => toFact(scope, r));
}

// ── E1b 返修（l1）：G-g4-03、G-g4-04 ──
// W-07 补充（面向 rules 的读取，confirmedFacts 的签名与语义不变）：返回同一范围里全部状态的事实（确认、待核实、作废），
// 每条带依据（披露编号、引用、判断方式、原因）和这份披露的发布时间 filedAt（同范围 disclosures.filed_at，没有披露头为 null）。
// 规则据此区分"缺项"（读不到这个键）和"待核实"（读到了、状态 pending），两者都按条件不满足，但依据写法不同（rules:*-each-missing）。
// 传 cutoff（完整 ISO 时刻）时只返回在它之前（含）已经公布的事实：披露发布时间晚于 cutoff、或发布时间不明（没有披露头或 filed_at 为空）的不返回——
// 回放与先锋仓事件前收盘价、红线新旧依据都不能提前用后来才公布的事实（plan 2.4、4.4 rules:replay）。cutoff 读不出时抛错，不当作"不限"。
export const RuleFactSchema = FactSchema.extend({ filedAt: z.string().datetime({ offset: true }).nullable(), reason: z.string().nullable() });
export type RuleFact = z.infer<typeof RuleFactSchema>;

type RuleRow = Row & { reason: string | null; filed_at: unknown };

export async function factsForRules(db: Queryable, scope: string, opts: { keys?: string[]; cutoff?: string } = {}): Promise<RuleFact[]> {
  let cutoff: string | null = null;
  if (opts.cutoff !== undefined) {
    const t = isoInstant(opts.cutoff);
    if (t === null) throw new Error("cutoff 要是带时区的完整 ISO 时刻");
    cutoff = new Date(t).toISOString();
  }
  const found = await db.query<RuleRow>(
    `select f.fact_key, f.value, f.unit, f.period, f.as_of, f.accession, f.quote, f.method, f.status, f.produced_by, f.reason, d.filed_at
       from facts f left join disclosures d on d.scope = f.scope and d.accession = f.accession
      where f.scope = $1 and ($2::text[] is null or f.fact_key = any($2::text[]))
        and ($3::timestamptz is null or (d.filed_at is not null and d.filed_at <= $3::timestamptz))
      order by f.fact_key, f.period, d.filed_at nulls last, f.accession`,
    [scope, opts.keys ?? null, cutoff],
  );
  return found.rows.map((r) => RuleFactSchema.parse({ ...toFact(scope, r), filedAt: iso(r.filed_at), reason: r.reason ?? null }));
}

// ── 地基修订 10：rules 第 9 轮审查 F1、F2 ──
// W-07 补充（面向 rules 的读取，上面两个读函数的签名、返回形状不变；下面是纯函数，输入是 factsForRules 读出来的列表）。

/**
 * 融资事件身份（R2）：facts.extract 给每份有融资条款（financing_*、year10_unpaid_pct，任何状态）的披露写一条 financing_event，
 * 期间写发布那一季，方法 code（不问模型，由代码从原文认出）。已确认的值是 `fin:<事件日期>` 或 `fin:<事件日期>:<债项>`（如 `fin:2027-03-03:notes-a`），
 * asOf 是事件日期（签约、定价那天；没有的话发行、交割、提款那天）；认不出（reason financing-event-unknown）或说不清（financing-event-unclear）的待核实。
 * 同一笔融资的重述、更正得到同一个身份；两笔利率相同的融资身份不同。已确认的 financing_effective_rate_pct 的 asOf 也写这个事件日期。
 */
export const FINANCING_EVENT_KEY = "financing_event";

/** new：这笔融资第一次出现这个键；restatement：同一笔、同一个数（重述，只算一次）；correction：同一笔、数变了（更正，归原事件，以后一条为准）。 */
export type FinancingRelation = "new" | "restatement" | "correction";
export type FinancingEntry = {
  fact: RuleFact;
  /** 融资事件身份；identity 不是 confirmed 时为 null。 */
  event: string | null;
  /** confirmed：同一份披露有已确认的身份；pending：有身份行、但待核实或作废（按待核实）；absent：这份披露没有身份行（不是 facts.extract 写的，例如场景预置）。 */
  identity: "confirmed" | "pending" | "absent";
  /** 只对已确认、身份已确认的事实给出；其余为 null。 */
  relation: FinancingRelation | null;
};

const filedKey = (f: RuleFact): number => (f.filedAt === null ? Infinity : Date.parse(f.filedAt));
const sameValue = (a: string | null, b: string | null): boolean => a === b || (a !== null && b !== null && /^-?\d+(\.\d+)?$/.test(a) && /^-?\d+(\.\d+)?$/.test(b) && Number(a) === Number(b));

/**
 * 某个 R2 键（financing_effective_rate_pct、year10_unpaid_pct、financing_total_usd）的事实按融资事件归组，按披露发布先后（同时刻按编号）排列。
 * 身份只认同一份披露里的 financing_event，不按利率、披露编号或发布日期猜。rules 的读法见 docs/decisions/foundation.md"地基修订 10"。
 */
export function financingEvents(facts: readonly RuleFact[], key: string): FinancingEntry[] {
  const ids = new Map<string, RuleFact>();
  for (const f of facts) if (f.key === FINANCING_EVENT_KEY) ids.set(f.accession, f);
  const order = facts.filter((f) => f.key === key).sort((a, b) => filedKey(a) - filedKey(b) || (a.accession < b.accession ? -1 : a.accession > b.accession ? 1 : 0));
  const last = new Map<string, string | null>();
  return order.map((fact): FinancingEntry => {
    const id = ids.get(fact.accession);
    const identity = !id ? "absent" : id.status === "confirmed" && id.value ? "confirmed" : "pending";
    const event = identity === "confirmed" ? (id?.value ?? null) : null;
    if (event === null || fact.status !== "confirmed") return { fact, event, identity, relation: null };
    const prev = last.get(event);
    last.set(event, fact.value);
    return { fact, event, identity, relation: prev === undefined ? "new" : sameValue(prev, fact.value) ? "restatement" : "correction" };
  });
}

/**
 * 起租季数（R3）证明的报告期：facts.extract 把 rent_full_quarters 的期间写成原文那一句证明的那一季（截至哪一季已满这些完整季度），
 * asOf 写这一季的季末；认不出的待核实（reason period-unknown），期间只是发布那一季，不是报告期。
 * 返回可以拿来定 R3 季度的期间：已确认、asOf 是期间的季末的，返回期间；不是 facts.extract 写的（场景预置）且 asOf 为空的，按原期间；
 * 其余（待核实、作废、facts.extract 写的却没有季末日期）返回 null，不拿来定季度。
 */
export function rentQuarter(fact: Fact): string | null {
  if (fact.status !== "confirmed") return null;
  const m = /^(\d{4})-Q([1-4])$/.exec(fact.period);
  if (!m) return null;
  if (fact.asOf === null) return fact.producedBy === "facts.extract" ? null : fact.period;
  const end = new Date(Date.UTC(Number(m[1]), Number(m[2]) * 3, 0)).toISOString().slice(0, 10);
  return fact.asOf === end ? fact.period : null;
}
