import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { dec, DecimalString, iso, IsoTime, Scope } from "./common";
import { readPositions } from "./position";
import { effectivePause } from "@/lib/state/pending-pause";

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
  /** 确认时的价格（plan 2.6"参考价低于确认时价格的 98%，这次确认作废"、2.7 第 8 项"价格下限 = 确认时价格 × 0.98"）：只有已确认的建议写，写进 sell_proposals.confirmed_price。 */
  confirmedPrice: DecimalString.nullable().default(null),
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

export type ProposalRejectCode = "exceeds-position" | "duplicate-reason" | "not-confirmed" | "expired" | "blocked";
const REJECT_TEXT: Record<ProposalRejectCode, string> = {
  "exceeds-position": "超过持仓",
  "duplicate-reason": "同一理由已有一条未处理的建议",
  "not-confirmed": "没有经动态码核验、还没用过、没过期、和这条建议的档位股数价格有效期都一致的主动卖出指令，不能直接写成已确认",
  expired: "有效期已过，不能新建",
  blocked: "当前模式或暂停状态不允许确认卖出",
};
export class ProposalRejected extends Error {
  readonly code: ProposalRejectCode;
  constructor(code: ProposalRejectCode) {
    super(REJECT_TEXT[code]);
    this.code = code;
  }
}

/** 完整的 ISO 时刻（带时区）、而且是真实的日历日，读不出返回 null（与 command.ts#verifiedCommands 同一口径）。 */
function instant(v: unknown): number | null {
  if (typeof v !== "string" || !IsoTime.safeParse(v).success) return null;
  const [y, m, d] = v.slice(0, 10).split("-").map(Number);
  const cal = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 0));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() + 1 !== m || cal.getUTCDate() !== d) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}
/** 指令 payload 里的十进制数，和建议上的值相等（按数值比，"10" 与 "10.0" 相等）；缺、不是十进制字符串都算不相等。 */
function sameDecimal(fromPayload: unknown, value: string | null): boolean {
  if (value === null) return false;
  if (typeof fromPayload !== "string" || !DecimalString.safeParse(fromPayload).success) return false;
  return new Decimal(fromPayload).eq(value);
}

/**
 * 已确认的建议（只有主动卖出，source = "manual"）必须由一条主动卖出指令担保，逐条对照计划（第七轮审查 F1）：
 *   1. 指令在同一范围、种类是 manual-sell（plan 4.6 console:manual-sell）。sell 是对某一条已有建议的确认（payload.proposalId），
 *      只对那一条有效（console:bound），不能拿来新建另一条；
 *   2. 已经过动态码核验（verify_status = 'verified'，plan 2.5"同样要动态码"、2.6 第 4 项"确认已核验"）；
 *   3. 没用过：还没执行（exec_status = 'pending'；done、failed、skipped 都算用过），也没被别的建议引用过（并发由唯一索引
 *      sell_proposals_command_once 挡，plan 2.6 第 4 项"没用过"、2.7 第 1 步，第六轮审查 F2）；
 *   4. 没过期：payload.expiresAt 是读得出的完整时刻、不早于 now（plan 2.6 第 4 项"没过期"、W-10）；建议的 validUntil 不晚于它；
 *   5. 授权的内容和建议一致（plan 4.6 console:bound"绑定股数、价格下限和有效期"）：payload.tier 等于档位、payload.shares 等于股数、
 *      payload.priceFloor 等于价格下限、payload.confirmedPrice 等于确认时价格；价格下限和确认时价格都必须有（plan 2.6 卖出的价格检查、2.7 第 8 项）；
 *   6. 股数加上这一档已确认、还没用掉、没过期的卖出，不超过这一档的持仓（plan 4.6"股数超过持仓时提示超过持仓"；不然两条确认合起来卖得比持仓多）；
 *   7. 模式与暂停允许确认过的卖出（plan 2.6 第 1、2 项）：模式是 live；实际生效的暂停（含还没处理的暂停指令，plan 1.5）不是全停，停买不拦。
 * 1～5 不满足拒绝为 not-confirmed，6 为 exceeds-position，7 为 blocked；都不写入。
 * 规则只生成建议（plan 2.5）：source = "rules" 只能写 open；open 不带指令、不带确认时价格；主动卖出不写 open（没有确认就没有主动卖出）。
 * 不论哪种，validUntil 不晚于 now 的拒绝为 expired（一生成就已失效的建议不写）。股数超过这一档的持仓或不是正数拒绝为 exceeds-position；
 * 同一理由只有一条未处理（数据库唯一索引）。
 * now 由调用方传自己任务的时钟（场景里的假时钟），和 verifiedCommands、openProposal 一样；不传按当前时间。
 */
export async function createProposal(db: Queryable, input: z.input<typeof CreateProposalInput>, now: Date = new Date()): Promise<SellProposal> {
  const p = CreateProposalInput.parse(input);
  const validUntil = new Date(p.validUntil).getTime();
  if (!(validUntil > now.getTime())) throw new ProposalRejected("expired");
  if (p.status === "confirmed") {
    if (p.source !== "manual" || !p.commandId) throw new ProposalRejected("not-confirmed");
    const cmd = (await db.query<{ payload: unknown }>(
      "select payload from commands where scope = $1 and id = $2 and kind = 'manual-sell' and verify_status = 'verified' and exec_status = 'pending'",
      [p.scope, p.commandId],
    )).rows[0];
    if (!cmd) throw new ProposalRejected("not-confirmed");
    const payload = (cmd.payload && typeof cmd.payload === "object" && !Array.isArray(cmd.payload) ? cmd.payload : {}) as Record<string, unknown>;
    const expiresAt = instant(payload.expiresAt);
    if (expiresAt === null || expiresAt < now.getTime() || validUntil > expiresAt) throw new ProposalRejected("not-confirmed");
    if (payload.tier !== p.tier || !sameDecimal(payload.shares, p.shares)) throw new ProposalRejected("not-confirmed");
    if (!sameDecimal(payload.priceFloor, p.priceFloor) || !sameDecimal(payload.confirmedPrice, p.confirmedPrice)) throw new ProposalRejected("not-confirmed");
    if (!(new Decimal(p.priceFloor ?? "0").gt(0) && new Decimal(p.confirmedPrice ?? "0").gt(0))) throw new ProposalRejected("not-confirmed");
    const used = await db.query("select 1 from sell_proposals where scope = $1 and command_id = $2", [p.scope, p.commandId]);
    if (used.rows.length > 0) throw new ProposalRejected("not-confirmed");
  } else if (p.source === "manual" || p.commandId !== null || p.confirmedPrice !== null) {
    throw new ProposalRejected("not-confirmed");
  }
  const positions = await readPositions(db, p.scope);
  const held = new Decimal(positions.find((x) => x.tier === p.tier)?.shares ?? "0");
  if (new Decimal(p.shares).gt(held) || new Decimal(p.shares).lte(0)) throw new ProposalRejected("exceeds-position");
  if (p.status === "confirmed") {
    const pending = (await db.query<{ shares: unknown }>(
      "select coalesce(sum(shares), 0) as shares from sell_proposals where scope = $1 and tier = $2 and status = 'confirmed' and valid_until >= $3",
      [p.scope, p.tier, now.toISOString()],
    )).rows[0];
    if (new Decimal(p.shares).plus(dec(pending?.shares) ?? "0").gt(held)) throw new ProposalRejected("exceeds-position");
    const mode = (await db.query<{ mode: unknown }>("select mode from system_state where scope = $1", [p.scope])).rows[0]?.mode;
    if (mode !== "live" || (await effectivePause(db, p.scope)) === "all") throw new ProposalRejected("blocked");
  }
  const open = await db.query("select 1 from sell_proposals where scope = $1 and reason_key = $2 and status in ('open', 'later')", [p.scope, p.reasonKey]);
  if (open.rows.length > 0) throw new ProposalRejected("duplicate-reason");
  let row;
  try {
    row = await db.query<Row>(
      `insert into sell_proposals (scope, produced_by, source, tier, shares, reason, reason_key, price_floor, confirmed_price, valid_until, status, command_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning *`,
      [p.scope, p.producedBy, p.source, p.tier, p.shares, p.reason, p.reasonKey, p.priceFloor, p.confirmedPrice, p.validUntil, p.status, p.commandId],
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

// ── E1b 返修（l1）：G-g1-03 ──
// W-21 补充（消费者 trading:sell-denied）：卖出时参考价低于确认时价格的 98%，"这次确认作废，重新生成建议再问"（plan 2.6）。
// 在调用方的事务里（一个保存点）：把这条已确认的建议改为 void，再经 createProposal 写一条同档、同股数、同理由的 open 建议
// （source = "rules"、不带指令和确认价、价格下限为空：要重新确认才有新的下限）。producedBy 是调用方任务名（trading.sell）。
// 原建议不在这个范围、不是 confirmed，拒绝为 not-confirmed，什么都不改；新建议被拒（例如已过期、超过持仓）时整笔撤回，原建议保持 confirmed。
export async function voidAndReask(
  db: Queryable,
  input: { scope: string; proposalId: string; producedBy: string; validUntil: string },
  now: Date = new Date(),
): Promise<{ voided: SellProposal; reasked: SellProposal }> {
  await db.query("savepoint sell_proposal_reask");
  try {
    const old = (await db.query<Row>("select * from sell_proposals where scope = $1 and id = $2 and status = 'confirmed' for update", [input.scope, input.proposalId])).rows[0];
    if (!old) throw new ProposalRejected("not-confirmed");
    const voided = (await db.query<Row>("update sell_proposals set status = 'void' where scope = $1 and id = $2 returning *", [input.scope, input.proposalId])).rows[0] as Row;
    const reasked = await createProposal(
      db,
      { scope: input.scope, producedBy: input.producedBy, source: "rules", tier: old.tier as SellProposal["tier"], shares: dec(old.shares) as string, reason: String(old.reason), reasonKey: String(old.reason_key), priceFloor: null, validUntil: input.validUntil },
      now,
    );
    await db.query("release savepoint sell_proposal_reask");
    return { voided: toProposal(input.scope, voided), reasked };
  } catch (error) {
    await db.query("rollback to savepoint sell_proposal_reask");
    throw error;
  }
}

// ── E1b 返修（l1）：G-g5-02 ──
// W-11 补充（消费者 notify:reminders）：按运行范围列出还要提醒的卖出建议，提醒任务不用先知道建议编号。
// 返回状态为 open 或 later、还没过有效期（valid_until 晚于 now）的建议，带提醒计时要用的 createdAt（建议生成时间）、
// remindAfter（点"稍后"后的暂缓截止，没有为 null）和 validUntil；"拒绝"、已确认、已用、已过期、作废的不返回（plan 2.5"点拒绝后同一理由不再提"）。
// paused 表示还在"稍后"的 7 天里（status 为 later 且 remindAfter 晚于 now）；前 7 天每天、之后每周的节奏由 notify 按 createdAt 算。
export type ReminderCandidate = { id: string; tier: SellProposal["tier"]; reasonKey: string; status: "open" | "later"; createdAt: string; remindAfter: string | null; validUntil: string; paused: boolean };

export async function reminderCandidates(db: Queryable, scope: string, now: Date): Promise<ReminderCandidate[]> {
  const rows = (await db.query<Row>(
    "select id, tier, reason_key, status, created_at, remind_after, valid_until from sell_proposals where scope = $1 and status in ('open', 'later') and valid_until > $2 order by created_at, id",
    [scope, now.toISOString()],
  )).rows;
  return rows.map((r) => {
    const remindAfter = iso(r.remind_after);
    const status = r.status as "open" | "later";
    return {
      id: String(r.id), tier: SellProposalSchema.shape.tier.parse(r.tier), reasonKey: String(r.reason_key), status, createdAt: iso(r.created_at) as string, remindAfter, validUntil: iso(r.valid_until) as string,
      paused: status === "later" && remindAfter !== null && new Date(remindAfter).getTime() > now.getTime(),
    };
  });
}

// ── E1b 返修（收尾）：G-e1c-01、G-e1c-07（E1c 参考实现 trading、console 暂时直接读写 sell_proposals） ──
// W-11 补充：卖出建议的状态只经这里改，调用方不直接 update sell_proposals。都在调用方的事务里执行；改不了时返回原因，不抛错、什么都不写
// （与指令的执行结果 command.ts#markCommandExecuted 在同一个事务里配合用：plan 2.7 第 1 步"确认标为已用、指令记为已执行、写意向"）。
const isUuid = (v: string) => z.string().uuid().safeParse(v).success;

/** 确认卖出要用的建议：已确认、还没过有效期、有正的确认时价格；带 confirmedPrice（openProposal 不给）和担保它的指令编号（场景预置的旧行可能为 null）。 */
export type ConfirmedProposal = SellProposal & { confirmedPrice: string; commandId: string | null };
export type ConfirmedProposalInvalid = { status: "invalid"; reason: "no-proposal" | "not-confirmed" | "expired" | "no-confirmed-price" };

export async function confirmedProposal(db: Queryable, scope: string, id: string, now: Date): Promise<ConfirmedProposal | ConfirmedProposalInvalid> {
  if (!isUuid(id)) return { status: "invalid", reason: "no-proposal" };
  const row = (await db.query<Row>("select * from sell_proposals where scope = $1 and id = $2", [scope, id])).rows[0];
  if (!row) return { status: "invalid", reason: "no-proposal" };
  const p = toProposal(scope, row);
  if (p.status !== "confirmed") return { status: "invalid", reason: "not-confirmed" };
  if (new Date(p.validUntil).getTime() < now.getTime()) return { status: "invalid", reason: "expired" };
  const price = dec(row.confirmed_price);
  if (price === null || !new Decimal(price).gt(0)) return { status: "invalid", reason: "no-confirmed-price" };
  return { ...p, confirmedPrice: price, commandId: row.command_id === null || row.command_id === undefined ? null : String(row.command_id) };
}

/** 这条指令担保这条建议：建议记着它的编号，或指令的 target、payload.proposalId 指向这条建议。 */
function binds(cmd: Row, proposal: Row): boolean {
  const payload = (cmd.payload && typeof cmd.payload === "object" && !Array.isArray(cmd.payload) ? cmd.payload : {}) as Record<string, unknown>;
  if (proposal.command_id !== null && proposal.command_id !== undefined) return String(proposal.command_id) === String(cmd.id);
  return String(cmd.target ?? "") === String(proposal.id) || payload.proposalId === String(proposal.id);
}

export type ProposalUpdate = { applied: true; proposal: SellProposal } | { applied: false; reason: string };

/**
 * 卖出发单前把确认记为已用（plan 2.6 第 4 项"没用过"、2.7 第 1 步）：建议是 confirmed、有效期不早于 now，指令是同一范围里的 sell 或 manual-sell
 * 并担保这条建议（见 binds）。不满足返回 not-confirmed、expired、command-mismatch；同一条只能用一次。
 */
export async function markProposalUsed(db: Queryable, input: { scope: string; proposalId: string; commandId: string }, now: Date): Promise<ProposalUpdate> {
  if (!isUuid(input.proposalId) || !isUuid(input.commandId)) return { applied: false, reason: "not-confirmed" };
  const row = (await db.query<Row>("select * from sell_proposals where scope = $1 and id = $2 for update", [input.scope, input.proposalId])).rows[0];
  if (!row || row.status !== "confirmed") return { applied: false, reason: "not-confirmed" };
  if (new Date(String(iso(row.valid_until))).getTime() < now.getTime()) return { applied: false, reason: "expired" };
  const cmd = (await db.query<Row>("select id, target, payload from commands where scope = $1 and id = $2 and kind in ('sell', 'manual-sell')", [input.scope, input.commandId])).rows[0];
  if (!cmd || !binds(cmd, row)) return { applied: false, reason: "command-mismatch" };
  const updated = (await db.query<Row>("update sell_proposals set status = 'used' where scope = $1 and id = $2 and status = 'confirmed' returning *", [input.scope, input.proposalId])).rows[0];
  return updated ? { applied: true, proposal: toProposal(input.scope, updated) } : { applied: false, reason: "not-confirmed" };
}

/**
 * 作废一条建议（不重新询问；要作废并重新询问用 voidAndReask）：只改 open、later、confirmed 的，已用、已拒绝、已过期、已作废的不改（not-open-or-confirmed）。
 * 例如持仓已经没了、确认的档位已清空时由 trading 调用；原建议的 produced_by 不改。
 */
export async function voidProposal(db: Queryable, input: { scope: string; proposalId: string }): Promise<ProposalUpdate> {
  if (!isUuid(input.proposalId)) return { applied: false, reason: "not-open-or-confirmed" };
  const updated = (await db.query<Row>(
    "update sell_proposals set status = 'void' where scope = $1 and id = $2 and status in ('open', 'later', 'confirmed') returning *",
    [input.scope, input.proposalId],
  )).rows[0];
  return updated ? { applied: true, proposal: toProposal(input.scope, updated) } : { applied: false, reason: "not-open-or-confirmed" };
}

/**
 * 发起人对一条规则建议的回答（console.commands 执行 later、reject、sell 指令时调用；plan 2.5、4.6 console:later-reject、console:sell-confirm、console:bound）：
 *   - 建议要是 open 或 later、还没过有效期（否则 proposal-invalid）；主动卖出的建议生成时就已确认，不经这里。
 *   - 指令要在同一范围、种类对得上（later → later，reject → reject，confirm → sell）、已核验、还没执行、担保这条建议；带了 payload.expiresAt 的
 *     必须读得出且不早于 now，卖出确认必须带（同 W-10）；否则 command-invalid。
 *   - later：remindAfter 是晚于 now 的完整时刻（"稍后"停 7 天，天数由 console 按规则文件算），否则 remind-after-invalid；改为 later 并记暂缓截止。
 *   - reject：改为 rejected（同一理由不再提）。
 *   - confirm：payload.confirmedPrice、payload.priceFloor 都是正的十进制数；建议上已有价格下限的必须与指令一致，传了 confirmedPrice 的必须与指令一致，
 *     否则 price-mismatch；payload.shares 写了就必须等于建议的股数（否则 command-invalid）。改为 confirmed，写确认时价格、价格下限（原来为空时）
 *     和指令编号；同一条指令已担保过别的建议时 command-used（唯一索引 sell_proposals_command_once）。
 * 只改建议，不改指令：later、reject 由调用方随后 markCommandExecuted 记 done；sell 指令留给 trading 卖出时再记。
 */
export async function answerProposal(
  db: Queryable,
  input: { scope: string; proposalId: string; commandId: string; answer: "confirm" | "later" | "reject"; remindAfter?: string; confirmedPrice?: string },
  now: Date,
): Promise<ProposalUpdate> {
  if (!isUuid(input.proposalId)) return { applied: false, reason: "proposal-invalid" };
  if (!isUuid(input.commandId)) return { applied: false, reason: "command-invalid" };
  const row = (await db.query<Row>("select * from sell_proposals where scope = $1 and id = $2 for update", [input.scope, input.proposalId])).rows[0];
  if (!row || !["open", "later"].includes(String(row.status)) || row.source !== "rules") return { applied: false, reason: "proposal-invalid" };
  if (!(new Date(String(iso(row.valid_until))).getTime() > now.getTime())) return { applied: false, reason: "proposal-invalid" };
  const kind = { confirm: "sell", later: "later", reject: "reject" }[input.answer];
  const cmd = (await db.query<Row>(
    "select id, target, payload from commands where scope = $1 and id = $2 and kind = $3 and verify_status = 'verified' and exec_status = 'pending'",
    [input.scope, input.commandId, kind],
  )).rows[0];
  if (!cmd || !binds(cmd, row)) return { applied: false, reason: "command-invalid" };
  const payload = (cmd.payload && typeof cmd.payload === "object" && !Array.isArray(cmd.payload) ? cmd.payload : {}) as Record<string, unknown>;
  if ("expiresAt" in payload || input.answer === "confirm") {
    const expiresAt = instant(payload.expiresAt);
    if (expiresAt === null || expiresAt < now.getTime()) return { applied: false, reason: "command-invalid" };
  }
  let updated: Row | undefined;
  if (input.answer === "later") {
    const until = input.remindAfter === undefined ? null : instant(input.remindAfter);
    if (until === null || !(until > now.getTime())) return { applied: false, reason: "remind-after-invalid" };
    updated = (await db.query<Row>("update sell_proposals set status = 'later', remind_after = $3 where scope = $1 and id = $2 returning *", [input.scope, input.proposalId, new Date(until).toISOString()])).rows[0];
  } else if (input.answer === "reject") {
    updated = (await db.query<Row>("update sell_proposals set status = 'rejected' where scope = $1 and id = $2 returning *", [input.scope, input.proposalId])).rows[0];
  } else {
    const price = payload.confirmedPrice;
    const floor = payload.priceFloor;
    if (typeof price !== "string" || !DecimalString.safeParse(price).success || !new Decimal(price).gt(0)) return { applied: false, reason: "price-mismatch" };
    if (typeof floor !== "string" || !DecimalString.safeParse(floor).success || !new Decimal(floor).gt(0)) return { applied: false, reason: "price-mismatch" };
    const existingFloor = dec(row.price_floor);
    if (existingFloor !== null && !new Decimal(existingFloor).eq(floor)) return { applied: false, reason: "price-mismatch" };
    if (input.confirmedPrice !== undefined && !sameDecimal(input.confirmedPrice, price)) return { applied: false, reason: "price-mismatch" };
    if ("shares" in payload && !sameDecimal(payload.shares, dec(row.shares))) return { applied: false, reason: "command-invalid" };
    await db.query("savepoint sell_proposal_answer");
    try {
      updated = (await db.query<Row>(
        "update sell_proposals set status = 'confirmed', confirmed_price = $3, price_floor = coalesce(price_floor, $4), command_id = $5 where scope = $1 and id = $2 returning *",
        [input.scope, input.proposalId, price, floor, input.commandId],
      )).rows[0];
      await db.query("release savepoint sell_proposal_answer");
    } catch (error) {
      await db.query("rollback to savepoint sell_proposal_answer");
      if (uniqueViolation(error, "sell_proposals_command_once")) return { applied: false, reason: "command-used" };
      throw error;
    }
  }
  return updated ? { applied: true, proposal: toProposal(input.scope, updated) } : { applied: false, reason: "proposal-invalid" };
}

/**
 * 按担保它的指令编号读建议（E1b 第二轮收尾，G-e1c-10；W-11 补充；消费者 console.commands 重跑时的幂等：
 * 主动卖出的建议由 createProposal 建成 confirmed、指令留给 trading，verifiedCommands 下一轮还会返回这条指令，
 * 先按指令编号查有没有建过）。任何状态都返回；没有为 null。同一条指令只担保一条建议（answerProposal 的 command-used）。
 */
export async function proposalByCommand(db: Queryable, scope: string, commandId: string): Promise<SellProposal | null> {
  if (!isUuid(commandId)) return null;
  const r = (await db.query<Row>("select * from sell_proposals where scope = $1 and command_id = $2 order by created_at, id limit 1", [scope, commandId])).rows[0];
  return r ? toProposal(scope, r) : null;
}
