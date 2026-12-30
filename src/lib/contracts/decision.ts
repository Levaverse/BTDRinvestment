import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { day, dec, DecimalString, IsoDate, Scope } from "./common";

// Decision：rules 提供，trading、console、notify、follow 使用（W-08）。只给档和比例，不再给金额（CR-002）。
export const ConditionState = z.enum(["met", "unmet", "pending", "unknown"]);
/**
 * 一条条件的结果。ruleRevision 是附加字段：rules 写决策时每一条都写当时的规则修订号（src/lib/policy/rules.ts#ruleRevision），
 * 无 V-13 记录为 "rules.v1"，有为 "rules.v1+v13-<披露编号>"；场景预置的旧行可以不写，按 rule_version 算（地基返修 a3 F19）。
 */
export const ConditionResult = z.object({ tier: z.string(), key: z.string(), state: ConditionState, basis: z.string(), ruleRevision: z.string().optional() });
export const DecisionSchema = z.object({
  scope: Scope,
  id: z.string().uuid(),
  decisionDate: IsoDate,
  ruleVersion: z.string(),
  /** 写这条决策时的规则修订号：取 results 里的 ruleRevision，没写的旧行等于 ruleVersion。 */
  ruleRevision: z.string(),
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
  const raw = (r.results as { conditions?: unknown } | unknown[] | null) ?? [];
  const results = Array.isArray(raw) ? raw : (raw as { conditions?: unknown }).conditions ?? [];
  return DecisionSchema.parse({
    scope,
    id: r.id,
    decisionDate: day(r.decision_date),
    ruleVersion: r.rule_version,
    ruleRevision: revisionOf(r.rule_version, results),
    results,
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

/** 一条决策的修订号：results 里各条的 ruleRevision 必须一致；都没写时等于 rule_version；写得不一致抛错（决策本身就不可信）。 */
export function revisionOf(ruleVersion: unknown, results: unknown): string {
  const list = Array.isArray(results) ? (results as Array<{ ruleRevision?: unknown }>) : [];
  const written = new Set(list.map((x) => x?.ruleRevision).filter((v): v is string => typeof v === "string"));
  if (written.size > 1) throw new Error("决策里的规则修订号不一致");
  const only = [...written][0];
  if (only === undefined) return String(ruleVersion);
  if (only !== ruleVersion && !only.startsWith(`${String(ruleVersion)}+`)) throw new Error("决策的规则修订号和规则版本对不上");
  if (list.some((x) => x?.ruleRevision === undefined)) throw new Error("决策里有的结果没写规则修订号");
  return only;
}

/**
 * 有效的买入决策：结论为买、在有效期内、规则修订号等于当前修订号（传 loadRules().revision）；过期、修订号不符的不返回。
 * 修订号含 V-13 记录（plan 4.4 CR-007）：V-13 记录写进规则文件以后，之前按"V-13 未完成"做的决策不再有效，反过来也一样（地基返修 a3 F19）。
 * 还要看它所属的那一轮（buy_rounds.decision_id）：那一轮已作废、过期或买完，就不返回（plan 2.2、W-08，地基返修 a3：F15）。
 */
export async function activeDecision(db: Queryable, scope: string, today: string, ruleRevision: string): Promise<Decision | null> {
  const version = ruleRevision.split("+")[0] ?? ruleRevision;
  const found = await db.query<Row>(
    `select d.* from decisions d
      where d.scope = $1 and d.conclusion = 'buy' and d.rule_version = $3 and d.decision_date <= $2::date and d.valid_until >= $2::date
        and not exists (select 1 from buy_rounds r where r.scope = d.scope and r.decision_id = d.id and r.status <> 'open')
      order by d.decision_date desc`,
    [scope, today, version],
  );
  // 修订号在 results 里，按行逐条算（revisionOf 同时核对各条一致）；取最新一条修订号相符的。
  for (const row of found.rows) {
    const decision = toDecision(scope, row);
    if (decision.ruleRevision === ruleRevision) return decision;
  }
  return null;
}

// ── E1b 返修（l1）：G-g3-01、G-g5-01 ──
// W-08 补充（activeDecision 的签名与语义不变）：按运行范围读"最近一条决策"，不论结论（买、不买、卖出建议、暂停），带逐条结果与依据。
// 状态页（console:status 的"三档条件""最近结论"）和月报（notify:quiet-month"写明每个条件为什么不满足"）用它：activeDecision 只返回
// 有效期内的买入决策，不买的决策它读不到。不按规则修订号过滤（展示的是当时写下的结论，修订号在 Decision.ruleRevision 里）；
// 修订号写得不一致的决策照 toDecision 抛错（决策本身不可信，调用方显示"无法判断"）。
//   - onOrBefore（YYYY-MM-DD）：只看这一天及以前的决策（场景时钟下"今天"之后预置的行不算）；
//   - month（YYYY-MM）：只看这个月的决策（月报按报告月份取，别的月份不混进来）。
// 两个都不传时取这个范围里日期最大的一条；没有返回 null。
export const MonthString = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

export async function latestDecision(db: Queryable, scope: string, opts: { onOrBefore?: string; month?: string } = {}): Promise<Decision | null> {
  const onOrBefore = opts.onOrBefore === undefined ? null : IsoDate.parse(opts.onOrBefore);
  const month = opts.month === undefined ? null : MonthString.parse(opts.month);
  const found = await db.query<Row>(
    `select d.* from decisions d
      where d.scope = $1 and ($2::date is null or d.decision_date <= $2::date)
        and ($3::text is null or (d.decision_date >= ($3 || '-01')::date and d.decision_date < (($3 || '-01')::date + interval '1 month')))
      order by d.decision_date desc limit 1`,
    [scope, onOrBefore, month],
  );
  const row = found.rows[0];
  return row ? toDecision(scope, row) : null;
}

/** 同一个月里的全部决策（按日期从早到晚），月报要列当月每天的结论时用；排除别的运行范围和别的月份。 */
export async function decisionsInMonth(db: Queryable, scope: string, month: string): Promise<Decision[]> {
  const m = MonthString.parse(month);
  const found = await db.query<Row>(
    `select d.* from decisions d where d.scope = $1 and d.decision_date >= ($2 || '-01')::date and d.decision_date < (($2 || '-01')::date + interval '1 month') order by d.decision_date`,
    [scope, m],
  );
  return found.rows.map((r) => toDecision(scope, r));
}
