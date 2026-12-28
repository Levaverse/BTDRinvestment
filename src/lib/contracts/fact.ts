import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { day, IsoDate, Scope } from "./common";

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
