import { z } from "zod";
import raw from "./rules.v1.json";

// 交易规则的唯一读取入口（plan 第 2 节）。规则文件受保护，只有发起人能合并改动；每条决策记下 version。
const decimal = z.string().regex(/^-?\d+(\.\d+)?$/, "金额、比例一律写十进制字符串");
const tier = z.object({
  id: z.enum(["scout-1", "scout-2", "confirm", "upgrade"]),
  label: z.string(),
  ratio: decimal,
  chaseCap: z.object({ kind: z.enum(["event-close", "breakout"]), multiplier: decimal }),
  afterFirstFillDays: z.number().int().optional(),
  withinTradingDays: z.number().int().optional(),
});
// V-13 记录（CR-007）：没有记录时，先锋仓第一笔的利率条件一律按不满足，依据写"V-13 未完成"。
// 完成日期要是真实的日历日（2027-02-31 不算）；披露编号是 EDGAR 的写法 0001899123-27-000021；field-notes 的条目不能是空白（地基返修 a3：F20）。
const calendarDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}, "不是真实的日期");
const v13 = z.object({ completedOn: calendarDay, accession: z.string().regex(/^\d{10}-\d{2}-\d{6}$/, "披露编号要写成 0001899123-27-000021 的样子"), fieldNote: z.string().trim().min(1) }).strict();

export const RulesSchema = z.object({
  version: z.literal("rules.v1"),
  symbol: z.literal("BTDR"),
  quoteAsset: z.literal("USDC"),
  timezone: z.literal("America/New_York"),
  authorization: z.object({ ownerBudgetUsdc: decimal, expiresAt: z.string(), lastBuyDay: z.string() }),
  money: z.object({
    orderDecimals: z.literal(2),
    ledgerDecimals: z.literal(6),
    feeReservePerOrder: decimal,
    buyLimitMultiplier: decimal,
    sellLimitMultiplier: decimal,
    sellFloorMultiplier: decimal,
    reconcileToleranceUsdc: decimal,
    defaultShareStep: decimal,
  }),
  tiers: z.array(tier).length(4),
  /** 每档的条件与它读的事实键（docs/wiring.md"事实键"）：test 写 eq:<值>、lt:<数>、lte:<数>、gte:<数>；source 表示不读事实（持仓、红线、行情）。 */
  conditions: z.record(
    z.enum(["scout-1", "scout-2", "confirm", "upgrade"]),
    z.array(z.object({ key: z.string().regex(/^[a-z0-9-]+$/), fact: z.string().regex(/^[a-z0-9_]+$/).optional(), test: z.string().regex(/^(eq|lt|lte|gte):[a-z0-9.]+$/).optional(), source: z.enum(["positions", "red_flags", "price_readings"]).optional(), requiresV13: z.boolean().optional() }).refine((c) => (c.fact && c.test) || c.source, "条件要么读事实（fact + test），要么写 source")),
  ),
  rounds: z.object({ validTradingDays: z.number().int(), minDaysBetweenTiers: z.number().int() }),
  thresholds: z.record(z.string(), z.union([decimal, z.number()])),
  redFlags: z.record(z.enum(["R1", "R2", "R3", "R4"]), z.record(z.string(), z.union([z.string(), z.number(), z.array(z.string())]))),
  signals: z.object({ weeklyHighWeeks: z.number().int(), weeklyMaWeeks: z.number().int(), monthlyMaMonths: z.number().int() }),
  sell: z.object({ scoutLossPct: decimal, remindDailyDays: z.number().int(), laterDays: z.number().int() }),
  preTrade: z.object({
    sessionStart: z.string(),
    sessionEnd: z.string(),
    halfDayEnd: z.string(),
    retryEveryMinutes: z.number().int(),
    quoteMaxAgeSeconds: z.number().int(),
    maxSpreadPct: decimal,
    maxMidDeviationPct: decimal,
    scanFreshMinutes: z.number().int(),
    orderTimeoutSeconds: z.number().int(),
    unknownHaltMinutes: z.number().int(),
    maxBuyOrdersPerDay: z.literal(1),
  }),
  trial: z.object({ maxUsdcInclFees: decimal, targetUsdc: decimal, maxDays: z.number().int() }),
  follow: z.object({
    ownerShareOfProfit: decimal,
    claimWindowBeforeMinutes: z.number().int(),
    claimWindowAfterMinutes: z.number().int(),
    redeemSellMaxDays: z.number().int(),
    signatureMaxAgeSeconds: z.number().int(),
    accountCap: z.number().int(),
    moveInReminderHours: z.number().int(),
    refundDays: z.number().int(),
  }),
  v13: v13.nullable(),
});

export type Rules = z.infer<typeof RulesSchema> & { /** 派生的规则修订号，见 ruleRevision。 */ revision: string };
export type TierId = Rules["tiers"][number]["id"];

/**
 * 规则修订号（plan 4.4 CR-007，地基返修 a3 F19，发起人 2026-12-29 照推荐定）：没有 V-13 记录时等于 version（"rules.v1"），
 * 有记录时为 "rules.v1+v13-<披露编号>"。决策的 rule_version 照旧只记 version（锁定的 rules:scout-buy 要求 "rules.v1"），
 * 修订号由 rules 写进 decisions.results 每一条结果的附加字段 ruleRevision，activeDecision 按它比对，所以查得出当时有没有 V-13 记录。
 */
export function ruleRevision(rules: Pick<Rules, "version" | "v13">): string {
  return rules.v13 ? `${rules.version}+v13-${rules.v13.accession}` : rules.version;
}

/** 读规则；传入的覆盖值只给场景用（例如 rules:scout-buy 的"带 V-13 记录"），生产永远读文件本身。 */
export function loadRules(override?: Partial<z.infer<typeof RulesSchema>>): Rules {
  // RulesSchema 不是 strict：覆盖值里带的 revision 会被丢掉，修订号永远从 version 与 v13 重新派生。
  const parsed = RulesSchema.parse(override ? { ...raw, ...override } : raw);
  return { ...parsed, revision: ruleRevision(parsed) };
}

export function tierRule(rules: Rules, id: TierId) {
  const found = rules.tiers.find((t) => t.id === id);
  if (!found) throw new Error("规则里没有这一档：" + id);
  return found;
}
