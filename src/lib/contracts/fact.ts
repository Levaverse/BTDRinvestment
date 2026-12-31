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
