import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { day, IsoDate, Scope } from "./common";

// Showcase：展示页用的投影（W-32），只读 showcase_view（视图里本来就没有金额、股数、地址列）；过期的决策也显示。
// 输出只留"档、条件键、状态"三项，条件里的依据文字不带出去，免得把数字漏给访客。
export const ShowcaseCondition = z.object({ tier: z.string(), key: z.string(), state: z.enum(["met", "unmet", "pending", "unknown"]) }).strip();
export const ShowcaseSchema = z.object({
  scope: Scope,
  latest: z.object({ decisionDate: IsoDate, conclusion: z.string(), ruleVersion: z.string() }).nullable(),
  conditions: z.array(ShowcaseCondition),
});
export type Showcase = z.infer<typeof ShowcaseSchema>;

export async function showcase(db: Queryable, scope: string): Promise<Showcase> {
  const row = (await db.query<Record<string, unknown>>("select decision_date, conclusion, rule_version, condition_states from showcase_view where scope = $1 order by decision_date desc limit 1", [scope])).rows[0];
  if (!row) return { scope, latest: null, conditions: [] };
  const raw = Array.isArray(row.condition_states) ? row.condition_states : [];
  const conditions = raw.map((c) => ShowcaseCondition.safeParse(c)).filter((r) => r.success).map((r) => r.data);
  return ShowcaseSchema.parse({ scope, latest: { decisionDate: day(row.decision_date), conclusion: row.conclusion, ruleVersion: row.rule_version }, conditions });
}
