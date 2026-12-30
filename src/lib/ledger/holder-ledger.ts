import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { DecimalString, Scope } from "@/lib/contracts/common";

// 持有人账本（plan 2.8、W-33）：USDC 按持有人记（发起人 owner、每位跟投人的编号），每人分可用、预留、赎回应付、待核实、已付出，另记股数。
// 待核实只经 holdForReview 记入、resolveReview 了结，调用方不直接改表。
// trading 与 follow 都只经这里改资金。每个入口都在调用方的事务里用一个保存点完成：数据库约束保证任何一栏不为负；
// 同一个关联单号（ref）对同一持有人的同一种变动只记一次，所以"预留后中断再跑"不会预留两次。每次变动都记下快照版本。
export const HolderLedgerSchema = z.object({
  scope: Scope, holder: z.string(), available: DecimalString, reserved: DecimalString, payable: DecimalString, pendingReview: DecimalString, paidOut: DecimalString, shares: DecimalString, lockVersion: z.number().int().nullable(),
});
export type HolderLedgerRow = z.infer<typeof HolderLedgerSchema>;

export type MoveInput = { scope: string; holder: string; ref: string; reason: string; lockVersion: number | null; producedBy: string };
export type MoveResult = { applied: true } | { applied: false; duplicate: true };

export type LedgerRejectCode =
  | "insufficient" | "no-holder" | "bad-amount" | "no-reservation" | "reservation-mismatch"
  | "exceeds-reservation" | "lock-version-mismatch" | "no-review" | "review-mismatch";
export class LedgerRejected extends Error {
  readonly code: LedgerRejectCode;
  constructor(code: LedgerRejectCode, message: string) {
    super(message);
    this.code = code;
    this.name = "LedgerRejected";
  }
}

const amountOk = (x: string) => /^\d+(\.\d{1,6})?$/.test(x) && new Decimal(x).gte(0);
const sharesOk = (x: string) => /^-?\d+(\.\d{1,8})?$/.test(x);

async function apply(db: Queryable, kind: string, m: MoveInput, amount: string, shares: string, update: string, params: unknown[]): Promise<MoveResult> {
  if (!amountOk(amount) || !sharesOk(shares)) throw new LedgerRejected("bad-amount", "金额要是不超过 6 位小数的非负十进制字符串");
  await db.query("savepoint holder_ledger");
  try {
    const inserted = await db.query(
      `insert into holder_ledger_moves (scope, produced_by, holder, kind, ref, amount, shares, reason, lock_version)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (scope, holder, kind, ref) do nothing`,
      [m.scope, m.producedBy, m.holder, kind, m.ref, amount, shares, m.reason, m.lockVersion],
    );
    if ((inserted.rowCount ?? 0) === 0) {
      await db.query("release savepoint holder_ledger");
      return { applied: false, duplicate: true };
    }
    const updated = await db.query(`update holder_ledger set ${update}, lock_version = $3, updated_at = now() where scope = $1 and holder = $2`, [m.scope, m.holder, m.lockVersion, ...params]);
    if ((updated.rowCount ?? 0) !== 1) throw new LedgerRejected("no-holder", `账本里没有持有人 ${m.holder}`);
    await db.query("release savepoint holder_ledger");
    return { applied: true };
  } catch (error) {
    await db.query("rollback to savepoint holder_ledger");
    if (error instanceof LedgerRejected) throw error;
    if (error && typeof error === "object" && (error as { code?: string }).code === "23514") throw new LedgerRejected("insufficient", "余额不够：任何一栏都不能为负");
    throw error;
  }
}

/** 给持有人开户（没有就建一行，全为 0）。 */
export async function openHolder(db: Queryable, scope: string, holder: string, producedBy: string): Promise<void> {
  await db.query("insert into holder_ledger (scope, produced_by, holder) values ($1, $2, $3) on conflict (scope, holder) do nothing", [scope, producedBy, holder]);
}

/** 计入可用（跟投本金核对通过、卖出所得到账）。 */
export async function credit(db: Queryable, m: MoveInput & { amount: string }): Promise<MoveResult> {
  await openHolder(db, m.scope, m.holder, m.producedBy);
  return apply(db, "credit", m, m.amount, "0", "available = available + $4::numeric", [m.amount]);
}

/** 预留：可用 → 预留。两张单抢同一笔现金时，后到的因"可用不能为负"整笔拒绝。 */
export async function reserve(db: Queryable, m: MoveInput & { amount: string }): Promise<MoveResult> {
  return apply(db, "reserve", m, m.amount, "0", "available = available - $4::numeric, reserved = reserved + $4::numeric", [m.amount]);
}

/**
 * 结算和释放只能针对这张单自己的预留（plan 2.1、2.7、2.8）：这个持有人、这个关联单号必须有一笔预留，还没被释放或结算过，
 * 金额和那笔预留相等；否则整笔拒绝，不会动到别的单的预留。同一种变动重复来按幂等返回"重复"。先锁住持有人这一行，串行判断。
 */
async function closeReservation(db: Queryable, m: MoveInput, kind: "settle" | "release", reserved: string): Promise<MoveResult | null> {
  await db.query("select 1 from holder_ledger where scope = $1 and holder = $2 for update", [m.scope, m.holder]);
  const moves = (await db.query<{ kind: string; amount: string; lock_version: number | null }>(
    "select kind, amount::text as amount, lock_version from holder_ledger_moves where scope = $1 and holder = $2 and ref = $3 and kind in ('reserve', 'settle', 'release')",
    [m.scope, m.holder, m.ref],
  )).rows;
  if (moves.some((x) => x.kind === kind)) return { applied: false, duplicate: true };
  const r = moves.find((x) => x.kind === "reserve");
  if (!r) throw new LedgerRejected("no-reservation", `关联单号 ${m.ref} 没有预留`);
  if (moves.some((x) => x.kind !== "reserve")) throw new LedgerRejected("no-reservation", `关联单号 ${m.ref} 的预留已经释放或结算过`);
  if (!new Decimal(r.amount).eq(reserved)) throw new LedgerRejected("reservation-mismatch", `关联单号 ${m.ref} 的预留是 ${r.amount}，不是 ${reserved}`);
  // 一张单从预留到结算用同一个快照版本：新快照只影响之后的单（plan 2.9，地基返修 a3：F7）。
  const reservedVersion = r.lock_version === null || r.lock_version === undefined ? null : Number(r.lock_version);
  if (reservedVersion !== m.lockVersion) throw new LedgerRejected("lock-version-mismatch", `关联单号 ${m.ref} 预留时用的快照版本是 ${reservedVersion ?? "空"}，不是 ${m.lockVersion ?? "空"}`);
  return null;
}

/**
 * 结算：释放这一单的预留，按实际花费扣减，余下的回到可用；股数按成交增减。
 * 实际花费超过这张单的预留就整笔拒绝（plan 2.1"上限在发单前就挡住"，地基返修 a3：F6），不从可用里补扣，由调用方按异常处理。
 */
export async function settle(db: Queryable, m: MoveInput & { reserved: string; spent: string; sharesDelta: string }): Promise<MoveResult> {
  if (!amountOk(m.reserved) || !amountOk(m.spent)) throw new LedgerRejected("bad-amount", "金额要是非负十进制字符串");
  const closed = await closeReservation(db, m, "settle", m.reserved);
  if (closed) return closed;
  if (new Decimal(m.spent).gt(m.reserved)) throw new LedgerRejected("exceeds-reservation", `关联单号 ${m.ref} 实际花费 ${m.spent} 超过预留 ${m.reserved}`);
  return apply(
    db, "settle", m, m.spent, m.sharesDelta,
    "reserved = reserved - $4::numeric, available = available + $4::numeric - $5::numeric, shares = shares + $6::numeric",
    [m.reserved, m.spent, m.sharesDelta],
  );
}

/** 释放预留（订单没成交、被拒或作废）。 */
export async function release(db: Queryable, m: MoveInput & { amount: string }): Promise<MoveResult> {
  if (!amountOk(m.amount)) throw new LedgerRejected("bad-amount", "金额要是不超过 6 位小数的非负十进制字符串");
  const closed = await closeReservation(db, m, "release", m.amount);
  if (closed) return closed;
  return apply(db, "release", m, m.amount, "0", "reserved = reserved - $4::numeric, available = available + $4::numeric", [m.amount]);
}

/** 赎回：把没投出去的现金转为"赎回应付"。 */
export async function moveToPayable(db: Queryable, m: MoveInput & { amount: string }): Promise<MoveResult> {
  return apply(db, "move_to_payable", m, m.amount, "0", "available = available - $4::numeric, payable = payable + $4::numeric", [m.amount]);
}

/** 付出（付款单核销）：应付 → 已付出。 */
export async function payOut(db: Queryable, m: MoveInput & { amount: string }): Promise<MoveResult> {
  return apply(db, "pay_out", m, m.amount, "0", "payable = payable - $4::numeric, paid_out = paid_out + $4::numeric", [m.amount]);
}

/**
 * 待核实（plan 2.8、2.9"入金"）：已到子账户、但还没核对上的款记进"待核实"，不进可用，不能用来买（地基返修 a3：F8）。
 * ref 用这笔款自己的编号（例如充值记录编号），之后核实或退款都按同一个 ref。
 */
export async function holdForReview(db: Queryable, m: MoveInput & { amount: string }): Promise<MoveResult> {
  await openHolder(db, m.scope, m.holder, m.producedBy);
  return apply(db, "review", m, m.amount, "0", "pending_review = pending_review + $4::numeric", [m.amount]);
}

/**
 * 了结一笔待核实款：核实通过转进可用（outcome = credit，记一笔 credit），或转成赎回应付、之后按退款付款单付出（outcome = refund，记一笔 move_to_payable）。
 * 这个持有人、这个 ref 必须有一笔还没了结的待核实，金额和它相等；同一种了结重复来按幂等返回"重复"；已经按另一种了结过的拒绝。
 */
export async function resolveReview(db: Queryable, m: MoveInput & { amount: string; outcome: "credit" | "refund" }): Promise<MoveResult> {
  if (!amountOk(m.amount)) throw new LedgerRejected("bad-amount", "金额要是不超过 6 位小数的非负十进制字符串");
  const kind = m.outcome === "credit" ? "credit" : "move_to_payable";
  await db.query("select 1 from holder_ledger where scope = $1 and holder = $2 for update", [m.scope, m.holder]);
  const moves = (await db.query<{ kind: string; amount: string }>(
    "select kind, amount::text as amount from holder_ledger_moves where scope = $1 and holder = $2 and ref = $3 and kind in ('review', 'credit', 'move_to_payable')",
    [m.scope, m.holder, m.ref],
  )).rows;
  const held = moves.find((x) => x.kind === "review");
  if (!held) throw new LedgerRejected("no-review", `关联单号 ${m.ref} 没有待核实款`);
  if (moves.some((x) => x.kind === kind)) return { applied: false, duplicate: true };
  if (moves.some((x) => x.kind !== "review")) throw new LedgerRejected("no-review", `关联单号 ${m.ref} 的待核实款已经了结过`);
  if (!new Decimal(held.amount).eq(m.amount)) throw new LedgerRejected("review-mismatch", `关联单号 ${m.ref} 的待核实款是 ${held.amount}，不是 ${m.amount}`);
  const update = m.outcome === "credit"
    ? "pending_review = pending_review - $4::numeric, available = available + $4::numeric"
    : "pending_review = pending_review - $4::numeric, payable = payable + $4::numeric";
  return apply(db, kind, m, m.amount, "0", update, [m.amount]);
}

export async function readLedger(db: Queryable, scope: string): Promise<HolderLedgerRow[]> {
  const rows = (await db.query<Record<string, unknown>>(
    "select holder, available::text, reserved::text, payable::text, pending_review::text, paid_out::text, shares::text, lock_version from holder_ledger where scope = $1 order by holder",
    [scope],
  )).rows;
  return rows.map((r) => HolderLedgerSchema.parse({
    scope, holder: r.holder, available: r.available, reserved: r.reserved, payable: r.payable, pendingReview: r.pending_review, paidOut: r.paid_out, shares: r.shares,
    lockVersion: r.lock_version === null ? null : Number(r.lock_version),
  }));
}

// ── E1b 返修（l1）：G-g2-06 ──
// W-33 补充：赎回结算时发起人的分成（plan 2.9"算账与付款"：盈利大于 0 时发起人得 20%，向下取到 0.01；应付 = 所得 − 发起人所得 − 提现费）。
// 分成从这位跟投人名下的"赎回应付"扣下，同一个事务里计入发起人的"可用"：子账户里的钱没有动，只是记到谁名下变了，
// 所以两边合计不变，也不算"已付出"（plan 2.8 子账户合计里的"已付出"只含付款和退款）。金额由调用方按 src/lib/money#settleRedemption 的 ownerTake 算好传入。
// 按赎回编号幂等：两边各记一笔变动，关联单号都是 profit-share:<赎回编号>——跟投人一侧记 settle（赎回结算扣下的分成），
// 发起人一侧记 credit（计入可用）；holder_ledger_moves.kind 的检查约束只认已有的几种，不另加种类（加种类要改迁移，见 E1b l1 报告）。
// 同一赎回重复调用：两边都已记过返回 duplicate；只记过一边（不该出现）按账本不一致抛错，不补记。金额为 0（亏损或盈利为 0）什么都不写，返回 zero。
// 跟投人应付不够、发起人没开户：整笔拒绝（insufficient、no-holder），两边都不写。
export type ProfitShareResult = { applied: true } | { applied: false; duplicate: true } | { applied: false; zero: true };

export async function shareProfit(
  db: Queryable,
  m: { scope: string; follower: string; redemptionId: string; amount: string; lockVersion: number | null; producedBy: string; reason?: string },
): Promise<ProfitShareResult> {
  if (!amountOk(m.amount)) throw new LedgerRejected("bad-amount", "金额要是不超过 6 位小数的非负十进制字符串");
  if (m.follower === "owner") throw new LedgerRejected("bad-amount", "分成只能从跟投人名下转给发起人");
  if (new Decimal(m.amount).eq(0)) return { applied: false, zero: true };
  const ref = `profit-share:${m.redemptionId}`;
  const reason = m.reason ?? "赎回结算：发起人分成";
  await db.query("savepoint holder_ledger_share");
  try {
    // 先锁两行（按持有人名排序，避免和别的入口反向加锁），再看这笔分成记过没有。
    await db.query("select 1 from holder_ledger where scope = $1 and holder = any($2::text[]) order by holder for update", [m.scope, [m.follower, "owner"]]);
    const seen = (await db.query<{ holder: string; kind: string }>(
      "select holder, kind from holder_ledger_moves where scope = $1 and ref = $2 and ((holder = $3 and kind = 'settle') or (holder = 'owner' and kind = 'credit'))",
      [m.scope, ref, m.follower],
    )).rows;
    if (seen.length === 2) {
      await db.query("release savepoint holder_ledger_share");
      return { applied: false, duplicate: true };
    }
    if (seen.length === 1) throw new LedgerRejected("review-mismatch", `分成 ${ref} 只记了一边，账本不一致`);
    const base = { scope: m.scope, ref, reason, lockVersion: m.lockVersion, producedBy: m.producedBy };
    await apply(db, "settle", { ...base, holder: m.follower }, m.amount, "0", "payable = payable - $4::numeric", [m.amount]);
    await apply(db, "credit", { ...base, holder: "owner" }, m.amount, "0", "available = available + $4::numeric", [m.amount]);
    await db.query("release savepoint holder_ledger_share");
    return { applied: true };
  } catch (error) {
    await db.query("rollback to savepoint holder_ledger_share");
    throw error;
  }
}

// ── E1b 返修（收尾）：G-e1c-03（E1c 参考实现 trading 暂时直接读 holder_ledger_moves） ──
// W-33 补充：按关联单号（买入是意向编号）读每位持有人的预留，结算、释放按原样对上（plan 2.8、2.9"按快照分预留"）。
// 只读；按持有人排序。closed 是这一笔已经了结的方式（同一单号已有 settle 记 "settled"，已有 release 记 "released"，都没有为 null），
// 中断重跑时据此跳过已了结的人。别的单号、别的范围不返回。
export type Reservation = { holder: string; amount: string; lockVersion: number | null; closed: "settled" | "released" | null };

export async function reservationsFor(db: Queryable, scope: string, ref: string): Promise<Reservation[]> {
  const rows = (await db.query<{ holder: string; amount: unknown; lock_version: number | null; settled: boolean; released: boolean }>(
    `select r.holder, r.amount, r.lock_version,
            exists (select 1 from holder_ledger_moves s where s.scope = r.scope and s.holder = r.holder and s.ref = r.ref and s.kind = 'settle') as settled,
            exists (select 1 from holder_ledger_moves l where l.scope = r.scope and l.holder = r.holder and l.ref = r.ref and l.kind = 'release') as released
       from holder_ledger_moves r
      where r.scope = $1 and r.ref = $2 and r.kind = 'reserve'
      order by r.holder`,
    [scope, ref],
  )).rows;
  return rows.map((r) => ({
    holder: r.holder,
    amount: new Decimal(String(r.amount)).toFixed(6),
    lockVersion: r.lock_version ?? null,
    closed: r.settled ? "settled" : r.released ? "released" : null,
  }));
}
