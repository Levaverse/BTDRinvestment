import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { dec, DecimalString, iso, IsoTime, Scope } from "./common";
import { readPositions } from "./position";

// SellProposal：rules、console（主动卖出）提供；trading、console、notify 使用（W-11、W-21）。
export const SellProposalStatus = z.enum(["open", "later", "rejected", "confirmed", "used", "expired", "void"]);
export const SellProposalSchema = z.object({
  scope: Scope,
  id: z.string().uuid(),
  source: z.enum(["rules", "manual"]),
  tier: z.enum(["scout-1", "scout-2", "confirm", "upgrade", "trial"]),
  shares: DecimalString,
  reason: z.string(),
  reasonKey: z.string(),
  priceFloor: DecimalString.nullable(),
  validUntil: IsoTime,
  status: SellProposalStatus,
});
export type SellProposal = z.infer<typeof SellProposalSchema>;

export const CreateProposalInput = z.object({
  scope: Scope,
  producedBy: z.string().min(1),
  source: z.enum(["rules", "manual"]),
  tier: SellProposalSchema.shape.tier,
  shares: DecimalString,
  reason: z.string().min(1),
  reasonKey: z.string().min(1),
  priceFloor: DecimalString.nullable(),
  validUntil: IsoTime,
  status: z.enum(["open", "confirmed"]).default("open"),
  commandId: z.string().uuid().nullable().default(null),
});

type Row = Record<string, unknown>;
/** 数据库唯一索引冲突（23505），而且是指定的那个索引；node-postgres 与 PGlite 都把索引名放在 constraint。 */
function uniqueViolation(error: unknown, index: string): boolean {
  const e = error as { code?: unknown; constraint?: unknown; message?: unknown } | null;
  return e?.code === "23505" && (e.constraint === index || (typeof e.message === "string" && e.message.includes(`"${index}"`)));
}
function toProposal(scope: string, r: Row): SellProposal {
  return SellProposalSchema.parse({
    scope, id: r.id, source: r.source, tier: r.tier, shares: dec(r.shares), reason: r.reason, reasonKey: r.reason_key, priceFloor: dec(r.price_floor), validUntil: iso(r.valid_until), status: r.status,
  });
}

export type ProposalRejectCode = "exceeds-position" | "duplicate-reason" | "not-confirmed";
const REJECT_TEXT: Record<ProposalRejectCode, string> = {
  "exceeds-position": "超过持仓",
  "duplicate-reason": "同一理由已有一条未处理的建议",
  "not-confirmed": "没有经动态码核验、还没用过的卖出指令，不能直接写成已确认",
};
export class ProposalRejected extends Error {
  readonly code: ProposalRejectCode;
  constructor(code: ProposalRejectCode) {
    super(REJECT_TEXT[code]);
    this.code = code;
  }
}

/**
 * 新建卖出建议：股数超过这一档的持仓就拒绝，不写入；同一理由只有一条未处理（数据库唯一索引）。
 * 规则只生成建议（plan 2.5）：只有发起人主动卖出、并带着一条同范围里已核验的卖出指令（sell 或 manual-sell）时，才能直接写成"已确认"（地基返修 a3：F17）。
 * 一次确认只用一次（plan 2.6 第 4 项"确认已核验、没用过"、2.7 第 1 步"卖出时同时把确认标为已用"，第六轮审查 F2）：
 * 那条指令必须还没执行（exec_status = 'pending'；已执行、失败、跳过的都算用过），也没有被别的建议引用过；
 * 两个请求同时拿同一条指令来建，由唯一索引 sell_proposals_command_once 挡下后一个，同样拒绝为 not-confirmed。
 */
export async function createProposal(db: Queryable, input: z.input<typeof CreateProposalInput>): Promise<SellProposal> {
  const p = CreateProposalInput.parse(input);
  if (p.status === "confirmed") {
    if (p.source !== "manual" || !p.commandId) throw new ProposalRejected("not-confirmed");
    const cmd = await db.query(
      "select 1 from commands where scope = $1 and id = $2 and verify_status = 'verified' and exec_status = 'pending' and kind in ('sell', 'manual-sell')",
      [p.scope, p.commandId],
    );
    if (cmd.rows.length === 0) throw new ProposalRejected("not-confirmed");
    const used = await db.query("select 1 from sell_proposals where scope = $1 and command_id = $2", [p.scope, p.commandId]);
    if (used.rows.length > 0) throw new ProposalRejected("not-confirmed");
  }
  const positions = await readPositions(db, p.scope);
  const held = positions.find((x) => x.tier === p.tier)?.shares ?? "0";
  if (new Decimal(p.shares).gt(held) || new Decimal(p.shares).lte(0)) throw new ProposalRejected("exceeds-position");
  const open = await db.query("select 1 from sell_proposals where scope = $1 and reason_key = $2 and status in ('open', 'later')", [p.scope, p.reasonKey]);
  if (open.rows.length > 0) throw new ProposalRejected("duplicate-reason");
  let row;
  try {
    row = await db.query<Row>(
      `insert into sell_proposals (scope, produced_by, source, tier, shares, reason, reason_key, price_floor, valid_until, status, command_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning *`,
      [p.scope, p.producedBy, p.source, p.tier, p.shares, p.reason, p.reasonKey, p.priceFloor, p.validUntil, p.status, p.commandId],
    );
  } catch (error) {
    if (uniqueViolation(error, "sell_proposals_command_once")) throw new ProposalRejected("not-confirmed");
    throw error;
  }
  return toProposal(p.scope, row.rows[0] as Row);
}

/** 打开一条建议：过期或已用的返回"已失效"。 */
export async function openProposal(db: Queryable, scope: string, id: string, now: Date): Promise<SellProposal | { status: "invalid"; proposal: SellProposal | null }> {
  const found = await db.query<Row>("select * from sell_proposals where scope = $1 and id = $2", [scope, id]);
  const row = found.rows[0];
  if (!row) return { status: "invalid", proposal: null };
  const p = toProposal(scope, row);
  if (["used", "expired", "void", "rejected"].includes(p.status) || new Date(p.validUntil) < now) return { status: "invalid", proposal: p };
  return p;
}
