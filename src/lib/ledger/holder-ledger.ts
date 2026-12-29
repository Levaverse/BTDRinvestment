import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { DecimalString, Scope } from "@/lib/contracts/common";

// 持有人账本（plan 2.8、W-33）：USDC 按持有人记（发起人 owner、每位跟投人的编号），每人分可用、预留、赎回应付、待核实、已付出，另记股数。
// trading 与 follow 都只经这里改资金。每个入口都在调用方的事务里用一个保存点完成：数据库约束保证任何一栏不为负；
// 同一个关联单号（ref）对同一持有人的同一种变动只记一次，所以"预留后中断再跑"不会预留两次。每次变动都记下快照版本。
export const HolderLedgerSchema = z.object({
  scope: Scope, holder: z.string(), available: DecimalString, reserved: DecimalString, payable: DecimalString, pendingReview: DecimalString, paidOut: DecimalString, shares: DecimalString, lockVersion: z.number().int().nullable(),
});
export type HolderLedgerRow = z.infer<typeof HolderLedgerSchema>;

export type MoveInput = { scope: string; holder: string; ref: string; reason: string; lockVersion: number | null; producedBy: string };
export type MoveResult = { applied: true } | { applied: false; duplicate: true };

export type LedgerRejectCode = "insufficient" | "no-holder" | "bad-amount" | "no-reservation" | "reservation-mismatch";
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
  const moves = (await db.query<{ kind: string; amount: string }>(
    "select kind, amount::text as amount from holder_ledger_moves where scope = $1 and holder = $2 and ref = $3 and kind in ('reserve', 'settle', 'release')",
    [m.scope, m.holder, m.ref],
  )).rows;
  if (moves.some((x) => x.kind === kind)) return { applied: false, duplicate: true };
  const r = moves.find((x) => x.kind === "reserve");
  if (!r) throw new LedgerRejected("no-reservation", `关联单号 ${m.ref} 没有预留`);
  if (moves.some((x) => x.kind !== "reserve")) throw new LedgerRejected("no-reservation", `关联单号 ${m.ref} 的预留已经释放或结算过`);
  if (!new Decimal(r.amount).eq(reserved)) throw new LedgerRejected("reservation-mismatch", `关联单号 ${m.ref} 的预留是 ${r.amount}，不是 ${reserved}`);
  return null;
}

/** 结算：释放这一单的预留，按实际花费扣减，余下的回到可用；股数按成交增减。 */
export async function settle(db: Queryable, m: MoveInput & { reserved: string; spent: string; sharesDelta: string }): Promise<MoveResult> {
  if (!amountOk(m.reserved) || !amountOk(m.spent)) throw new LedgerRejected("bad-amount", "金额要是非负十进制字符串");
  const closed = await closeReservation(db, m, "settle", m.reserved);
  if (closed) return closed;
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
