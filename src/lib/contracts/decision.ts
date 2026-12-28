import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { day, dec, DecimalString, IsoDate, Scope } from "./common";

// Decision：rules 提供，trading、console、notify、follow 使用（W-08）。只给档和比例，不再给金额（CR-002）。
export const ConditionState = z.enum(["met", "unmet", "pending", "unknown"]);
export const ConditionResult = z.object({ tier: z.string(), key: z.string(), state: ConditionState, basis: z.string() });
export const DecisionSchema = z.object({
  scope: Scope,
  id: z.string().uuid(),
  decisionDate: IsoDate,
  ruleVersion: z.string(),
  results: z.array(ConditionResult),
  redFlags: z.array(z.enum(["R1", "R2", "R3", "R4"])),
  conclusion: z.enum(["buy", "no-buy", "sell-proposal", "paused"]),
  tier: z.enum(["scout-1", "scout-2", "confirm", "upgrade"]).nullable(),
  tranche: z.number().int().nullable(),
  ratio: DecimalString.nullable(),
  validUntil: IsoDate.nullable(),
  chaseCap: DecimalString.nullable(),
  producedBy: z.string(),
});
export type Decision = z.infer<typeof DecisionSchema>;

type Row = Record<string, unknown>;

export function toDecision(scope: string, r: Row): Decision {
  const results = (r.results as { conditions?: unknown } | unknown[] | null) ?? [];
  return DecisionSchema.parse({
    scope,
    id: r.id,
    decisionDate: day(r.decision_date),
    ruleVersion: r.rule_version,
    results: Array.isArray(results) ? results : (results as { conditions?: unknown }).conditions ?? [],
    redFlags: r.red_flags ?? [],
    conclusion: r.conclusion,
    tier: r.tier ?? null,
    tranche: r.tranche === null || r.tranche === undefined ? null : Number(r.tranche),
    ratio: dec(r.ratio),
    validUntil: day(r.valid_until),
    chaseCap: dec(r.chase_cap),
    producedBy: r.produced_by,
  });
}

/** 有效的买入决策：结论为买、在有效期内、规则版本等于当前版本；过期、版本不符的不返回。 */
export async function activeDecision(db: Queryable, scope: string, today: string, ruleVersion: string): Promise<Decision | null> {
  const found = await db.query<Row>(
    "select * from decisions where scope = $1 and conclusion = 'buy' and rule_version = $3 and decision_date <= $2::date and valid_until >= $2::date order by decision_date desc limit 1",
    [scope, today, ruleVersion],
  );
  const row = found.rows[0];
  return row ? toDecision(scope, row) : null;
}
