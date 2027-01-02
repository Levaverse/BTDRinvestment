import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { DecimalString, Scope } from "@/lib/contracts/common";
import { settleRedemption } from "@/lib/money";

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
  | "exceeds-reservation" | "lock-version-mismatch" | "no-review" | "review-mismatch"
  // E1b 第二轮返修（l1）追加：no-sale（入账的卖出所得没有对应的卖出扣股）、payout-mismatch（付款单已按另一笔交易过账，或这笔交易已过账给另一张付款单）。
  | "no-sale" | "payout-mismatch"
  // 地基修订 8（follow 审查 r1 F9）追加：odd-lot-mismatch（零头股数不等于跟投人名下剩下的全部股数，或赎回不属于这位跟投人）、
  // proceeds-pending（这位跟投人还有已扣股、所得没到账的卖出）。
  | "odd-lot-mismatch" | "proceeds-pending";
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

// ── E1b 第二轮返修（l1）：G2-g1-03 ──
// W-33 补充：卖出（确认卖出、赎回卖出）的两步。plan 2.7、2.8：成交时扣股，所得交割到账之后才计入可用（"未到账"不算可用，卖出款 3 个交易日没到账要通知）。
// settle 只了结这张单自己的预留，卖出没有预留，所以另给两个入口，关联单号都按成交的 executionId 定，重跑幂等：
//   - recordSale：成交时按这位持有人的分摊股数（W-28 follow_allocations 的绝对值；只有发起人本金时就是成交数量）扣股，记 settle、ref = sale:<executionId>、金额 0。
//     股数不够（会变负）整笔拒绝 insufficient。
//   - creditSaleProceeds：交割到账后按这位持有人分到的所得（已扣手续费）计入可用，记 credit、ref = sale-proceeds:<executionId>；
//     要先有同一持有人、同一 executionId 的 recordSale，否则 no-sale。赎回卖出传 redemptionId：同一个保存点里再把这笔所得转为赎回应付
//     （move_to_payable、同一个 ref），两步要么都记、要么都不记。
//   - pendingSaleProceeds：列出已扣股、所得还没入账的卖出（持有人、executionId、股数、扣股流水的写入时刻），供"卖出款 3 个交易日还没到账就通知"与对账用；只读。
// 赎回时"没投出去的现金转为赎回应付"照旧用 moveToPayable，ref 约定为 redemption-cash:<赎回编号>。
const POSITIVE_SHARES = /^\d+(\.\d{1,8})?$/;

export async function recordSale(
  db: Queryable,
  m: { scope: string; holder: string; executionId: string; shares: string; lockVersion: number | null; producedBy: string; reason?: string },
): Promise<MoveResult> {
  if (!POSITIVE_SHARES.test(m.shares) || !new Decimal(m.shares).gt(0) || !m.executionId) throw new LedgerRejected("bad-amount", "卖出股数要是正的十进制字符串，最多 8 位小数；成交编号不能为空");
  const move = { scope: m.scope, holder: m.holder, ref: `sale:${m.executionId}`, reason: m.reason ?? "卖出成交：扣股", lockVersion: m.lockVersion, producedBy: m.producedBy };
  return apply(db, "settle", move, "0", new Decimal(m.shares).neg().toFixed(), "shares = shares - $4::numeric", [m.shares]);
}

export async function creditSaleProceeds(
  db: Queryable,
  m: { scope: string; holder: string; executionId: string; amount: string; lockVersion: number | null; producedBy: string; redemptionId?: string; reason?: string },
): Promise<MoveResult> {
  if (!amountOk(m.amount) || !m.executionId) throw new LedgerRejected("bad-amount", "金额要是不超过 6 位小数的非负十进制字符串；成交编号不能为空");
  const ref = `sale-proceeds:${m.executionId}`;
  await db.query("savepoint holder_ledger_proceeds");
  try {
    await db.query("select 1 from holder_ledger where scope = $1 and holder = $2 for update", [m.scope, m.holder]);
    const sale = (await db.query("select 1 from holder_ledger_moves where scope = $1 and holder = $2 and kind = 'settle' and ref = $3", [m.scope, m.holder, `sale:${m.executionId}`])).rows[0];
    if (!sale) throw new LedgerRejected("no-sale", `成交 ${m.executionId} 没有给 ${m.holder} 扣过股，不能入账所得`);
    const move = { scope: m.scope, holder: m.holder, ref, reason: m.reason ?? (m.redemptionId ? `赎回卖出所得到账：${m.redemptionId}` : "卖出所得到账"), lockVersion: m.lockVersion, producedBy: m.producedBy };
    const credited = await apply(db, "credit", move, m.amount, "0", "available = available + $4::numeric", [m.amount]);
    let result: MoveResult = credited;
    if (m.redemptionId) {
      const moved = await apply(db, "move_to_payable", move, m.amount, "0", "available = available - $4::numeric, payable = payable + $4::numeric", [m.amount]);
      if (credited.applied !== moved.applied) throw new LedgerRejected("review-mismatch", `卖出所得 ${ref} 只记了一半，账本不一致`);
      result = moved;
    }
    await db.query("release savepoint holder_ledger_proceeds");
    return result;
  } catch (error) {
    await db.query("rollback to savepoint holder_ledger_proceeds");
    throw error;
  }
}

// recordedAt 是扣股那条流水的写入时刻（数据库时钟）；"3 个交易日"按成交本身的时刻算，trading 按 executionId 对 fills。
export type PendingSaleProceeds = { holder: string; executionId: string; shares: string; recordedAt: string };

export async function pendingSaleProceeds(db: Queryable, scope: string): Promise<PendingSaleProceeds[]> {
  const rows = (await db.query<{ holder: string; ref: string; shares: unknown; created_at: unknown }>(
    `select s.holder, s.ref, s.shares, s.created_at from holder_ledger_moves s
      where s.scope = $1 and s.kind = 'settle' and s.ref like 'sale:%'
        and not exists (select 1 from holder_ledger_moves c where c.scope = s.scope and c.holder = s.holder and c.kind = 'credit' and c.ref = 'sale-proceeds:' || substr(s.ref, 6))
      order by s.created_at, s.holder`,
    [scope],
  )).rows;
  return rows.map((r) => ({
    holder: r.holder, executionId: r.ref.slice("sale:".length), shares: new Decimal(String(r.shares)).abs().toFixed(8),
    recordedAt: (r.created_at instanceof Date ? r.created_at : new Date(String(r.created_at))).toISOString(),
  }));
}

// ── E1b 第二轮返修（l1）：G2-g2-02 ──
// W-33 补充：按赎回编号保存、读取结算结果（plan 2.9"算账与付款"）。shareProfit 只记分成，重跑返回 duplicate、零分成什么都不写，
// follow.payouts 跨轮只看得到扣减后的应付，分不清"已结算""零分成"和"结算失败"。settleRedemptionLedger 在一个保存点里：
//   1. 锁住跟投人与发起人两行；这位跟投人的"赎回应付"要不少于所得（所得要先经 creditSaleProceeds / moveToPayable 全部转进应付），否则 insufficient；
//   2. 按 src/lib/money#settleRedemption 算盈利、发起人所得（20%，向下到 0.01）、应付（所得 − 发起人所得 − 提现费，按提现精度向下取）；
//   3. 发起人所得大于 0 时经 shareProfit 过账（profit-share:<赎回编号>）；
//   4. 写一条结算记录：settle、ref = redemption-settlement:<赎回编号>、金额与股数都是 0（不动任何一栏），reason 是固定格式的结算明细
//      （所得、本金、盈利、发起人所得、提现费、应付、结算时刻），零分成、亏损也写。
// 不加新表（本线不加迁移，见报告"小决定"）：结算记录和分成同在 holder_ledger_moves、同一个事务里。重跑返回 duplicate 和第一次保存的结果，
// 不按新的入参重算。redemptionSettlement 读回：settled（带明细）、unsettled（还没结算或结算失败回滚了）、unreadable（记录写法读不出）。
// follow.payouts 先读它：只有 settled 且应付大于 0、再经 W-15 withdrawReadiness 判定可提现，才生成金额为 payable 的付款单，付款单的提现费快照取 withdrawFee。
export type RedemptionSettlement = {
  redemptionId: string; follower: string; proceeds: string; principal: string; profit: string; ownerTake: string; withdrawFee: string; payable: string; lockVersion: number | null; settledAt: string;
};
const SETTLEMENT_PREFIX = "redemption-settlement:";
const SETTLEMENT_FORMAT = /^settlement\.v1 proceeds=(\d+\.\d{6}) principal=(\d+\.\d{6}) profit=(-?\d+\.\d{6}) ownerTake=(\d+\.\d{6}) withdrawFee=(\d+\.\d{6}) payable=(\d+\.\d{6}) at=(\S+)$/;
const fx6 = (x: string) => new Decimal(x).toFixed(6);

function settlementReason(r: Omit<RedemptionSettlement, "redemptionId" | "follower" | "lockVersion">): string {
  return `settlement.v1 proceeds=${fx6(r.proceeds)} principal=${fx6(r.principal)} profit=${fx6(r.profit)} ownerTake=${fx6(r.ownerTake)} withdrawFee=${fx6(r.withdrawFee)} payable=${fx6(r.payable)} at=${r.settledAt}`;
}

function parseSettlement(redemptionId: string, row: { holder: string; reason: string; lock_version: number | null }): RedemptionSettlement | null {
  const m = SETTLEMENT_FORMAT.exec(row.reason);
  if (!m || Number.isNaN(new Date(m[7]!).getTime())) return null;
  return {
    redemptionId, follower: row.holder, proceeds: m[1]!, principal: m[2]!, profit: m[3]!, ownerTake: m[4]!, withdrawFee: m[5]!, payable: m[6]!,
    lockVersion: row.lock_version === null || row.lock_version === undefined ? null : Number(row.lock_version), settledAt: new Date(m[7]!).toISOString(),
  };
}

export type SettlementReading = ({ status: "settled" } & RedemptionSettlement) | { status: "unsettled" } | { status: "unreadable" };

async function readSettlement(db: Queryable, scope: string, redemptionId: string): Promise<RedemptionSettlement | "unsettled" | "unreadable"> {
  const rows = (await db.query<{ holder: string; reason: string; lock_version: number | null }>(
    "select holder, reason, lock_version from holder_ledger_moves where scope = $1 and kind = 'settle' and ref = $2",
    [scope, SETTLEMENT_PREFIX + redemptionId],
  )).rows;
  if (rows.length === 0) return "unsettled";
  return (rows.length === 1 ? parseSettlement(redemptionId, rows[0]!) : null) ?? "unreadable";
}

export async function redemptionSettlement(db: Queryable, scope: string, redemptionId: string): Promise<SettlementReading> {
  const r = await readSettlement(db, scope, redemptionId);
  return typeof r === "string" ? { status: r } : { status: "settled", ...r };
}

export async function settleRedemptionLedger(
  db: Queryable,
  m: { scope: string; follower: string; redemptionId: string; proceeds: string; principal: string; withdrawFee: string; withdrawMultiple: string; lockVersion: number | null; producedBy: string; at: Date },
): Promise<{ applied: true; settlement: RedemptionSettlement } | { applied: false; duplicate: true; settlement: RedemptionSettlement }> {
  if (m.follower === "owner") throw new LedgerRejected("bad-amount", "只结算跟投人的赎回");
  for (const x of [m.proceeds, m.principal, m.withdrawFee]) if (!amountOk(x)) throw new LedgerRejected("bad-amount", "所得、本金、提现费要是不超过 6 位小数的非负十进制字符串");
  if (!m.redemptionId || Number.isNaN(m.at.getTime())) throw new LedgerRejected("bad-amount", "赎回编号和结算时刻都要有");
  const ref = SETTLEMENT_PREFIX + m.redemptionId;
  await db.query("savepoint holder_ledger_settlement");
  try {
    const locked = (await db.query<{ holder: string; payable: string }>(
      "select holder, payable::text as payable from holder_ledger where scope = $1 and holder = any($2::text[]) order by holder for update",
      [m.scope, [m.follower, "owner"]],
    )).rows;
    const seen = await readSettlement(db, m.scope, m.redemptionId);
    if (typeof seen !== "string") {
      await db.query("release savepoint holder_ledger_settlement");
      return { applied: false, duplicate: true, settlement: seen };
    }
    if (seen === "unreadable") throw new LedgerRejected("review-mismatch", `赎回 ${m.redemptionId} 的结算记录读不出，账本不一致`);
    const follower = locked.find((r) => r.holder === m.follower);
    if (!follower) throw new LedgerRejected("no-holder", `账本里没有持有人 ${m.follower}`);
    if (new Decimal(follower.payable).lt(m.proceeds)) throw new LedgerRejected("insufficient", `赎回 ${m.redemptionId} 的所得 ${m.proceeds} 还没全部转进 ${m.follower} 的赎回应付`);
    const calc = settleRedemption({ proceeds: m.proceeds, principal: m.principal, withdrawFee: m.withdrawFee, withdrawMultiple: m.withdrawMultiple });
    if (new Decimal(calc.ownerTake).gt(0)) {
      await shareProfit(db, { scope: m.scope, follower: m.follower, redemptionId: m.redemptionId, amount: calc.ownerTake, lockVersion: m.lockVersion, producedBy: m.producedBy });
    }
    const settlement: RedemptionSettlement = {
      redemptionId: m.redemptionId, follower: m.follower, proceeds: fx6(m.proceeds), principal: fx6(m.principal), profit: fx6(calc.profit), ownerTake: fx6(calc.ownerTake),
      withdrawFee: fx6(m.withdrawFee), payable: fx6(calc.payable), lockVersion: m.lockVersion, settledAt: m.at.toISOString(),
    };
    await apply(db, "settle", { scope: m.scope, holder: m.follower, ref, reason: settlementReason(settlement), lockVersion: m.lockVersion, producedBy: m.producedBy }, "0", "0", "payable = payable", []);
    await db.query("release savepoint holder_ledger_settlement");
    return { applied: true, settlement };
  } catch (error) {
    await db.query("rollback to savepoint holder_ledger_settlement");
    throw error;
  }
}

// ── E1b 第二轮返修（l1）：G2-g2-03（只做过账接线那一半）──
// W-33、W-29 补充：付款凭证核销时的过账（plan 2.8"已付出（付款和退款，含提现费）"、2.9 Q8）。follow.payouts 判定这张付款单
// 核销了这笔转账（W-24 judgePayoutDetail 的 applies 为真：paid、overpaid、short 的 mismatch）之后，在改付款单状态的同一个事务里调用：
//   - 过账金额 = min(付款单金额, 实际转账金额) + 这张付款单的提现费快照：精确付款记全额，少付只记实际核销的部分（差额由补付单另行过账），
//     多付只记付款单金额（多出的由发起人线下追回，人工结清时不再过账）；应付 → 已付出，记 pay_out。
//   - 关联单号 payout:<付款单编号>:<交易编号>，把这条流水同时绑定付款单和核销交易：同一张单、同一笔交易重跑返回 duplicate；
//     同一张单已按另一笔交易过账、或这笔交易已过账给另一张单，拒绝 payout-mismatch，什么都不写。
//   - 不核销的凭证（错地址、错链、错币种、早于付款单、读不出）不调用，不写流水。
//   - 应付不够（会变负）整笔拒绝 insufficient。
// 提现费快照：赎回付款单取 redemptionSettlement 的 withdrawFee；退款单、补付单跟投人一侧按 0（发起人 2026-12-30 答复，退款单与补付单的实际提现费
// 由发起人承担，见文件末尾 payOutForPayoutSheet，它从付款单读种类、两边一起记）。
export async function payOutForPayout(
  db: Queryable,
  m: { scope: string; holder: string; payoutId: string; txHash: string; sheetAmount: string; transferred: string; withdrawFee: string; lockVersion: number | null; producedBy: string },
): Promise<MoveResult & { posted: string }> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(m.txHash) || !m.payoutId) throw new LedgerRejected("bad-amount", "交易编号要是 0x + 64 位十六进制，付款单编号不能为空");
  for (const x of [m.sheetAmount, m.transferred, m.withdrawFee]) if (!amountOk(x)) throw new LedgerRejected("bad-amount", "金额要是不超过 6 位小数的非负十进制字符串");
  const tx = m.txHash.toLowerCase();
  const ref = `payout:${m.payoutId}:${tx}`;
  const posted = Decimal.min(m.sheetAmount, m.transferred).plus(m.withdrawFee).toFixed(6);
  await db.query("savepoint holder_ledger_payout");
  try {
    await db.query("select 1 from holder_ledger where scope = $1 and holder = $2 for update", [m.scope, m.holder]);
    const prior = (await db.query<{ ref: string; holder: string }>(
      "select ref, holder from holder_ledger_moves where scope = $1 and kind = 'pay_out' and (ref like $2 or ref like $3)",
      [m.scope, `payout:${m.payoutId}:%`, `payout:%:${tx}`],
    )).rows;
    // E1b 收尾补修（G3-a-04）：流水唯一键带持有人，同一组（单、交易）换一个持有人也算"另一组"，拒绝，不再过一次账。
    if (prior.some((r) => r.ref !== ref || r.holder !== m.holder)) throw new LedgerRejected("payout-mismatch", `付款单 ${m.payoutId} 或交易 ${tx} 已经按另一组核销过账`);
    const result = await apply(db, "pay_out", { scope: m.scope, holder: m.holder, ref, reason: `付款单核销：${m.payoutId}`, lockVersion: m.lockVersion, producedBy: m.producedBy }, posted, "0", "payable = payable - $4::numeric, paid_out = paid_out + $4::numeric", [posted]);
    await db.query("release savepoint holder_ledger_payout");
    return { ...result, posted };
  } catch (error) {
    await db.query("rollback to savepoint holder_ledger_payout");
    throw error;
  }
}

// ── E1b 第三轮返修：G3-a-04 ──
// W-33、W-29 补充：按链核销的过账出口。payOutForPayout 在同一范围里只按交易编号查重，付款单的唯一约束（payouts_tx_applied_once）
// 却是按（范围、链、交易编号）认凭证：不同链上编号相同的两笔交易会被它误判为同一笔、拒绝 payout-mismatch。这里多收 chainId：
//   - 付款单要在本范围里读得到、链编号等于 chainId，否则 payout-mismatch（凭证核销的是这张单在这条链上的转账）；
//   - 流水的关联单号格式不变（payout:<付款单编号>:<交易编号（小写）>），同一单同一交易重跑 duplicate；
//   - 同一张单已按另一笔交易过账，拒绝 payout-mismatch；同一交易编号已过账给另一张单时，只有那张单读得到、而且在另一条链上才放行，
//     同链或读不到一律 payout-mismatch（保守：宁可拒绝，不重复过账）；
//   - 金额、提现费、应付不够（insufficient）的规则与 payOutForPayout 相同，都不写；
//   - E1b 收尾补修：付款单的 follower_id 要等于 holder（没有归属也拒绝），同一组（单、交易）已记给另一位持有人也拒绝——
//     流水唯一键是（范围、持有人、种类、关联单号），不核对归属时换一个持有人重跑会再过一次账。
// payOutForPayout 原样保留（签名、行为都不变）：它对异链同编号是更严的拒绝，不会重复过账。follow.payouts 核销凭证时改用这个出口。
export async function payOutForPayoutOnChain(
  db: Queryable,
  m: { scope: string; holder: string; payoutId: string; chainId: number; txHash: string; sheetAmount: string; transferred: string; withdrawFee: string; lockVersion: number | null; producedBy: string },
): Promise<MoveResult & { posted: string }> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(m.txHash) || !m.payoutId) throw new LedgerRejected("bad-amount", "交易编号要是 0x + 64 位十六进制，付款单编号不能为空");
  if (!Number.isSafeInteger(m.chainId) || m.chainId <= 0) throw new LedgerRejected("bad-amount", "链编号要是正整数");
  for (const x of [m.sheetAmount, m.transferred, m.withdrawFee]) if (!amountOk(x)) throw new LedgerRejected("bad-amount", "金额要是不超过 6 位小数的非负十进制字符串");
  const tx = m.txHash.toLowerCase();
  const ref = `payout:${m.payoutId}:${tx}`;
  const posted = Decimal.min(m.sheetAmount, m.transferred).plus(m.withdrawFee).toFixed(6);
  const sheetOf = async (payoutId: string): Promise<{ chainId: number; follower: string | null } | null> => {
    const r = (await db.query<{ chain_id: number; follower_id: string | null }>(
      "select chain_id, follower_id::text as follower_id from payouts where scope = $1 and id::text = $2", [m.scope, payoutId],
    )).rows[0];
    return r ? { chainId: Number(r.chain_id), follower: r.follower_id } : null;
  };
  const chainOf = async (payoutId: string): Promise<number | null> => (await sheetOf(payoutId))?.chainId ?? null;
  await db.query("savepoint holder_ledger_payout_chain");
  try {
    await db.query("select 1 from holder_ledger where scope = $1 and holder = $2 for update", [m.scope, m.holder]);
    const own = await sheetOf(m.payoutId);
    if (own?.chainId !== m.chainId) throw new LedgerRejected("payout-mismatch", `付款单 ${m.payoutId} 读不到，或不在链 ${m.chainId} 上`);
    // E1b 收尾补修（G3-a-04）：付款单要归属这位持有人（payouts.follower_id）；没有归属的单读不出该记给谁，保守拒绝。
    if (own.follower === null || own.follower.toLowerCase() !== m.holder.toLowerCase()) {
      throw new LedgerRejected("payout-mismatch", `付款单 ${m.payoutId} 不属于持有人 ${m.holder}`);
    }
    const prior = (await db.query<{ ref: string; holder: string }>(
      "select ref, holder from holder_ledger_moves where scope = $1 and kind = 'pay_out' and (ref like $2 or ref like $3)",
      [m.scope, `payout:${m.payoutId}:%`, `payout:%:${tx}`],
    )).rows;
    for (const r of prior) {
      // 同一组（单、交易）已记给另一位持有人：拒绝（流水唯一键带持有人，不拦就会再过一次账）。
      if (r.ref === ref && r.holder !== m.holder) throw new LedgerRejected("payout-mismatch", `付款单 ${m.payoutId} 的交易 ${tx} 已经过账给另一位持有人`);
      if (r.ref === ref) continue;
      const other = r.ref.slice("payout:".length, r.ref.lastIndexOf(":"));
      const sameTxOtherSheet = r.ref.endsWith(`:${tx}`) && other !== m.payoutId;
      const otherChain = sameTxOtherSheet ? await chainOf(other) : null;
      if (!sameTxOtherSheet || otherChain === null || otherChain === m.chainId) {
        throw new LedgerRejected("payout-mismatch", `付款单 ${m.payoutId} 或链 ${m.chainId} 上的交易 ${tx} 已经按另一组核销过账`);
      }
    }
    const result = await apply(db, "pay_out", { scope: m.scope, holder: m.holder, ref, reason: `付款单核销：${m.payoutId}`, lockVersion: m.lockVersion, producedBy: m.producedBy }, posted, "0", "payable = payable - $4::numeric, paid_out = paid_out + $4::numeric", [posted]);
    await db.query("release savepoint holder_ledger_payout_chain");
    return { ...result, posted };
  } catch (error) {
    await db.query("rollback to savepoint holder_ledger_payout_chain");
    throw error;
  }
}

// ── 地基返修（答复落地，2026-12-30）：退款付款单、补付单的提现费 ──
// 发起人 2026-12-30 对报告"E1b 第二轮返修 / 需要你决定"第 2 条照推荐答复（推翻已有答案：否；计划 2.8、2.9 没写，属补充口径）：
//   - 赎回付款单（kind = redemption）：提现费由跟投人承担，取这笔赎回结算记录（redemptionSettlement）的 withdrawFee 快照，从他的应付里扣；
//   - 退款付款单（kind = refund）：款没投出去，不扣跟投人——跟投人一侧只记付款单金额（提现费按 0），这次提现交易所实际收的提现费由发起人承担，
//     从发起人的可用转进已付出（plan 2.8 CR-002"已付出（付款和退款，含提现费）"：手续费仍要记进已付出，账实才对得上）；
//   - 补付单（kind = topup）：同一笔赎回或退款只扣跟投人一次（已含在原付款单的快照里），补付单跟投人一侧提现费按 0；
//     补付这次提现实际收的提现费同样由发起人承担（地基小决定，见 docs/decisions/foundation.md"答复落地"）。
// 付款单的种类、金额、赎回编号都从 payouts 这一行读，不信调用方自称；跟投人一侧经 payOutForPayoutOnChain 过账（规则、拒绝码都与它相同），
// 发起人一侧在同一个保存点里记 pay_out、ref = payout-fee:<付款单编号>:<交易编号（小写）>、holder = owner：可用 → 已付出。
// 两边要么都写要么都不写：发起人可用不够付提现费（insufficient）、赎回单没有读得出的结算记录（payout-mismatch）都整笔拒绝。重跑两边都 duplicate。
// payOutForPayout、payOutForPayoutOnChain 原样保留（签名、行为都不变）；follow.payouts 核销凭证时改用这个出口。
export type PayoutSheetKind = "redemption" | "refund" | "topup";
export const PAYOUT_FEE_BEARER: Readonly<Record<PayoutSheetKind, "follower" | "owner">> = { redemption: "follower", refund: "owner", topup: "owner" };
const OWNER_FEE_PREFIX = "payout-fee:";

export async function payOutForPayoutSheet(
  db: Queryable,
  m: { scope: string; holder: string; payoutId: string; chainId: number; txHash: string; transferred: string; actualWithdrawFee: string; lockVersion: number | null; producedBy: string },
): Promise<MoveResult & { posted: string; kind: PayoutSheetKind; followerFee: string; ownerFee: string }> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(m.txHash) || !m.payoutId) throw new LedgerRejected("bad-amount", "交易编号要是 0x + 64 位十六进制，付款单编号不能为空");
  for (const x of [m.transferred, m.actualWithdrawFee]) if (!amountOk(x)) throw new LedgerRejected("bad-amount", "金额要是不超过 6 位小数的非负十进制字符串");
  const tx = m.txHash.toLowerCase();
  await db.query("savepoint holder_ledger_payout_sheet");
  try {
    const sheet = (await db.query<{ kind: string; amount: string; redemption_id: string | null }>(
      "select kind, amount::text as amount, redemption_id::text as redemption_id from payouts where scope = $1 and id::text = $2",
      [m.scope, m.payoutId],
    )).rows[0];
    if (!sheet || !(sheet.kind in PAYOUT_FEE_BEARER)) throw new LedgerRejected("payout-mismatch", `付款单 ${m.payoutId} 读不到，或种类读不出`);
    const kind = sheet.kind as PayoutSheetKind;
    let followerFee = "0";
    if (PAYOUT_FEE_BEARER[kind] === "follower") {
      const s = sheet.redemption_id ? await redemptionSettlement(db, m.scope, sheet.redemption_id) : null;
      if (!s || s.status !== "settled" || s.follower !== m.holder) throw new LedgerRejected("payout-mismatch", `赎回付款单 ${m.payoutId} 没有这位持有人读得出的结算记录，取不到提现费快照`);
      followerFee = s.withdrawFee;
    }
    const ownerFee = PAYOUT_FEE_BEARER[kind] === "owner" ? m.actualWithdrawFee : "0";
    const result = await payOutForPayoutOnChain(db, {
      scope: m.scope, holder: m.holder, payoutId: m.payoutId, chainId: m.chainId, txHash: m.txHash,
      sheetAmount: sheet.amount, transferred: m.transferred, withdrawFee: followerFee, lockVersion: m.lockVersion, producedBy: m.producedBy,
    });
    const ownerRef = `${OWNER_FEE_PREFIX}${m.payoutId}:${tx}`;
    if (!result.applied) {
      // 合并前全量审查预跑（3.2b r13）F1：跟投人一侧已按这一组（单、交易）过过账，就是重复核销，两边都不再写——
      // 原来这里照样按这次传入的提现费给发起人补记：首次按 0 过账（发起人一侧没写），重试带上非零提现费就会扣发起人的可用，接口却回 duplicate。
      // 回的金额取第一次记下的（跟投人一侧的 pay_out、发起人一侧的 payout-fee；没写过发起人一侧按 0），不按这次的入参重算。
      const recorded = async (holder: string, ref: string) =>
        (await db.query<{ amount: string }>("select amount::text as amount from holder_ledger_moves where scope = $1 and holder = $2 and kind = 'pay_out' and ref = $3", [m.scope, holder, ref])).rows[0]?.amount ?? null;
      const posted = (await recorded(m.holder, `payout:${m.payoutId}:${tx}`)) ?? result.posted;
      const ownerRecorded = (await recorded("owner", ownerRef)) ?? "0";
      await db.query("release savepoint holder_ledger_payout_sheet");
      return { applied: false, duplicate: true, posted: fx6(posted), kind, followerFee: fx6(followerFee), ownerFee: fx6(ownerRecorded) };
    }
    if (new Decimal(ownerFee).gt(0)) {
      const owner = await apply(
        db, "pay_out",
        { scope: m.scope, holder: "owner", ref: ownerRef, reason: `提现费由发起人承担：${kind} 付款单 ${m.payoutId}`, lockVersion: m.lockVersion, producedBy: m.producedBy },
        ownerFee, "0", "available = available - $4::numeric, paid_out = paid_out + $4::numeric", [ownerFee],
      );
      // 同类入口举一反三：跟投人一侧这次才写、发起人一侧却已有这组的提现费流水（不该出现），按账本不一致整笔拒绝，不只记一边。
      if (!owner.applied) throw new LedgerRejected("payout-mismatch", `付款单 ${m.payoutId} 的交易 ${tx} 发起人一侧已记过提现费，跟投人一侧却没有：账本不一致`);
    }
    await db.query("release savepoint holder_ledger_payout_sheet");
    return { ...result, kind, followerFee: fx6(followerFee), ownerFee: fx6(ownerFee) };
  } catch (error) {
    await db.query("rollback to savepoint holder_ledger_payout_sheet");
    throw error;
  }
}

// ── 地基修订 8（follow 审查 r1 F9）：零头折现 ──
// W-33 补充（plan 2.9"赎回"：取整剩下、或低于币安最小下单量的零头，由发起人按当天收盘价买下，折成现金记给跟投人；
// "算账与付款"：所得 = 卖出所得 + 拨出的现金 + 零头折现）。follow.redemptions 在这笔赎回的卖单都到终态、所得都经 creditSaleProceeds 到账之后调用，
// 再调 settleRedemptionLedger（所得里算上这里的 amount）。一个保存点里两边一起记，要么都记、要么都不记：
//   - 发起人：可用 − amount，股数 + shares（settle，ref = odd-lot:<赎回编号>）；
//   - 跟投人：股数 − shares（settle，金额 0，reason 是固定格式的折现明细），再 credit amount、move_to_payable amount（同一个 ref），现金直接进赎回应付。
//   amount = shares × closePrice 精确算出后向下取到 6 位小数（账本精度，plan 2.9 Q12；收盘价本身不限 6 位，见 ODD_LOT_FORMAT 上的说明）；两边股数合计、现金合计都不变。
// 先按持有人名排序锁两行，再判断：
//   - 同一赎回已有流水：按 checkOddLotRows 逐条核对对上了（和读回 settled 同一口径），返回 duplicate 和第一次记下的明细，不按这次的入参重算；
//     缺条、多条、记给了别人、金额或股数对不上（不该出现）按账本不一致拒绝 review-mismatch，不补记；
//   - 赎回要在本范围里读得到、follower_id 等于 follower，否则 odd-lot-mismatch；
//   - 这位跟投人还有已扣股、所得没入账的卖出（pendingSaleProceeds 会列出的），拒绝 proceeds-pending：卖单终态、所得到账之后才折现；
//   - shares 要正好等于跟投人名下剩下的全部股数（零头就是卖完整步长之后剩的），否则 odd-lot-mismatch；名下股数为 0 什么都不写，返回 zero；
//     返回 zero 之前不看收盘价与交易日（没有零头不要求当天行情，可传 null；返修第 4 轮 F1），确有零头时两者写法不对才拒绝 bad-amount；
//   - 发起人可用不够（insufficient）、任一边没开户（no-holder）都整笔拒绝，两边都不写。
// 收盘价与交易日由调用方按 W-05（src/lib/contracts/price-reading.ts）取当天的读数传入，这里只记账，原样写进明细供核对。
export type OddLotSettlement = { redemptionId: string; follower: string; shares: string; closePrice: string; tradingDay: string; amount: string; lockVersion: number | null };
export type OddLotResult =
  | { applied: true; settlement: OddLotSettlement }
  | { applied: false; duplicate: true; settlement: OddLotSettlement }
  | { applied: false; zero: true };
export type OddLotReading = ({ status: "settled" } & OddLotSettlement) | { status: "unsettled" } | { status: "unreadable" };

const ODD_LOT_PREFIX = "odd-lot:";
// 地基修订 8 返修 F2：收盘价不是 USDC 入账金额，不限 6 位小数（W-05 的 close_primary 是不限精度的 numeric）；
// 6 位只是入账金额 amount 的精度（plan 2.9 Q12"账本按 USDC 的原始 6 位小数记"）。明细里的收盘价按原值记（至少写到 6 位，原来 6 位以内的写法不变）。
// 乘积按足够的有效位精确算出再向下取到 6 位（默认的 20 位有效数字可能在取整之前就先进位）。
const ODD_LOT_FORMAT = /^oddlot\.v1 shares=(\d+\.\d{8}) close=(\d+\.\d{6,30}) day=(\d{4}-\d{2}-\d{2}) amount=(\d+\.\d{6})$/;
const PRICE = /^\d{1,12}(\.\d{1,30})?$/;
const OddLotExact = Decimal.clone({ precision: 80, rounding: Decimal.ROUND_DOWN });
const closeText = (price: string) => {
  const c = new OddLotExact(price);
  return c.decimalPlaces() <= 6 ? c.toFixed(6) : c.toFixed();
};
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// 地基修订 8 返修第 3 轮 F4：读回按对手方与分录逐条核对，不只数条数。
// 同一关联号 odd-lot:<赎回编号> 下必须正好是这四条，且每条的持有人、种类、金额、股数都对得上明细：
//   发起人 settle（金额 = amount，股数 = +shares）；跟投人 settle（金额 0，股数 = −shares，reason 是可解析的明细）；
//   跟投人 credit（金额 = amount，股数 0）；跟投人 move_to_payable（金额 = amount，股数 0，这就是进赎回应付的那一条）。
// 跟投人（对手方）只能有一位，而且就是这笔赎回的 follower_id；四条的快照版本一致；明细里的 amount 要等于 shares × close 向下取到 6 位。
// 任何一条缺、多、记给了别人、金额或股数对不上，都是 inconsistent：读回 unreadable，重跑 settleOddLot 拒绝 review-mismatch，两处同一口径。
type OddLotRows = { status: "none" } | { status: "complete"; settlement: OddLotSettlement } | { status: "inconsistent" };
type OddLotMoveRow = { holder: string; kind: string; amount: string; shares: string; reason: string; lock_version: number | null };

function checkOddLotRows(rows: OddLotMoveRow[], redemptionId: string, redemptionFollower: string | null): OddLotRows {
  if (rows.length === 0) return { status: "none" };
  const bad = { status: "inconsistent" } as const;
  const followers = [...new Set(rows.filter((r) => r.holder !== "owner").map((r) => r.holder))];
  if (rows.length !== 4 || followers.length !== 1 || redemptionFollower === null) return bad;
  const f = followers[0]!;
  if (f.toLowerCase() !== redemptionFollower.toLowerCase()) return bad;
  const one = (holder: string, kind: string) => {
    const hit = rows.filter((r) => r.holder === holder && r.kind === kind);
    return hit.length === 1 ? hit[0]! : null;
  };
  const ownerSettle = one("owner", "settle");
  const detail = one(f, "settle");
  const creditRow = one(f, "credit");
  const payableRow = one(f, "move_to_payable");
  if (!ownerSettle || !detail || !creditRow || !payableRow) return bad;
  const m = ODD_LOT_FORMAT.exec(detail.reason);
  if (!m) return bad;
  const [shares, closePrice, tradingDay, amount] = [m[1]!, m[2]!, m[3]!, m[4]!];
  const same = (x: string, y: string | Decimal) => new Decimal(x).eq(y);
  if (!new Decimal(shares).gt(0)) return bad;
  if (!new OddLotExact(shares).times(closePrice).toDecimalPlaces(6, Decimal.ROUND_DOWN).eq(amount)) return bad;
  if (!same(ownerSettle.amount, amount) || !same(ownerSettle.shares, shares)) return bad;
  if (!same(detail.amount, "0") || !same(detail.shares, new Decimal(shares).neg())) return bad;
  if (!same(creditRow.amount, amount) || !same(creditRow.shares, "0")) return bad;
  if (!same(payableRow.amount, amount) || !same(payableRow.shares, "0")) return bad;
  const lv = (r: OddLotMoveRow) => (r.lock_version === null || r.lock_version === undefined ? null : Number(r.lock_version));
  const lockVersion = lv(detail);
  if (![ownerSettle, creditRow, payableRow].every((r) => lv(r) === lockVersion)) return bad;
  return { status: "complete", settlement: { redemptionId, follower: f, shares, closePrice, tradingDay, amount, lockVersion } };
}

async function readOddLot(db: Queryable, scope: string, redemptionId: string): Promise<OddLotRows> {
  const rows = (await db.query<OddLotMoveRow>(
    "select holder, kind, amount::text as amount, shares::text as shares, reason, lock_version from holder_ledger_moves where scope = $1 and ref = $2 order by holder, kind",
    [scope, ODD_LOT_PREFIX + redemptionId],
  )).rows;
  if (rows.length === 0) return { status: "none" };
  const r = (await db.query<{ follower_id: string }>("select follower_id::text as follower_id from redemptions where scope = $1 and id::text = $2", [scope, redemptionId])).rows[0];
  return checkOddLotRows(rows, redemptionId, r?.follower_id ?? null);
}

export async function oddLotSettlement(db: Queryable, scope: string, redemptionId: string): Promise<OddLotReading> {
  const seen = await readOddLot(db, scope, redemptionId);
  if (seen.status === "none") return { status: "unsettled" };
  return seen.status === "complete" ? { status: "settled", ...seen.settlement } : { status: "unreadable" };
}

export async function settleOddLot(
  db: Queryable,
  m: { scope: string; follower: string; redemptionId: string; shares: string; closePrice: string | null; tradingDay: string | null; lockVersion: number | null; producedBy: string },
): Promise<OddLotResult> {
  if (m.follower === "owner" || !m.redemptionId) throw new LedgerRejected("bad-amount", "零头折现只在跟投人与发起人之间做，赎回编号不能为空");
  if (!POSITIVE_SHARES.test(m.shares)) throw new LedgerRejected("bad-amount", "零头股数要是非负十进制字符串（最多 8 位小数）");
  await db.query("savepoint holder_ledger_odd_lot");
  try {
    const locked = (await db.query<{ holder: string; shares: string }>(
      "select holder, shares::text as shares from holder_ledger where scope = $1 and holder = any($2::text[]) order by holder for update",
      [m.scope, [m.follower, "owner"]],
    )).rows;
    const seen = await readOddLot(db, m.scope, m.redemptionId);
    if (seen.status !== "none") {
      // 和 oddLotSettlement 同一口径（checkOddLotRows）：读回 settled 的，重跑才返回 duplicate；其余一律按账本不一致拒绝，不补记。
      if (seen.status !== "complete" || seen.settlement.follower.toLowerCase() !== m.follower.toLowerCase()) {
        throw new LedgerRejected("review-mismatch", `零头折现 ${ODD_LOT_PREFIX}${m.redemptionId} 只记了一部分、记给了别人或金额对不上，账本不一致`);
      }
      await db.query("release savepoint holder_ledger_odd_lot");
      return { applied: false, duplicate: true, settlement: seen.settlement };
    }
    const owner = (await db.query<{ follower_id: string }>("select follower_id::text as follower_id from redemptions where scope = $1 and id::text = $2", [m.scope, m.redemptionId])).rows[0];
    if (!owner || owner.follower_id.toLowerCase() !== m.follower.toLowerCase()) throw new LedgerRejected("odd-lot-mismatch", `赎回 ${m.redemptionId} 读不到，或不属于 ${m.follower}`);
    const pending = (await db.query(
      `select 1 from holder_ledger_moves s where s.scope = $1 and s.holder = $2 and s.kind = 'settle' and s.ref like 'sale:%'
          and not exists (select 1 from holder_ledger_moves c where c.scope = s.scope and c.holder = s.holder and c.kind = 'credit' and c.ref = 'sale-proceeds:' || substr(s.ref, 6))
        limit 1`,
      [m.scope, m.follower],
    )).rows[0];
    if (pending) throw new LedgerRejected("proceeds-pending", `${m.follower} 还有卖出所得没到账，先等所得到账再折现零头`);
    const follower = locked.find((r) => r.holder === m.follower);
    if (!follower || !locked.some((r) => r.holder === "owner")) throw new LedgerRejected("no-holder", `账本里没有 ${follower ? "owner" : m.follower}`);
    const held = new Decimal(follower.shares);
    if (held.eq(0) && new Decimal(m.shares).eq(0)) {
      await db.query("release savepoint holder_ledger_odd_lot");
      return { applied: false, zero: true };
    }
    if (!held.eq(m.shares) || held.lte(0)) throw new LedgerRejected("odd-lot-mismatch", `${m.follower} 名下剩 ${held.toFixed(8)} 股，不是 ${new Decimal(m.shares).toFixed(8)}`);
    // 地基修订 8 返修第 4 轮 F1：确有零头才要当天行情；名下没有零头的在上面已返回 zero，不要求收盘价与交易日（可传 null），不卡结算。
    if (m.closePrice === null || !PRICE.test(m.closePrice) || !new Decimal(m.closePrice).gt(0) || m.tradingDay === null || !DAY.test(m.tradingDay)) {
      throw new LedgerRejected("bad-amount", "有零头时收盘价要是正的十进制字符串（最多 30 位小数），交易日写成 YYYY-MM-DD");
    }
    const shares = held.toFixed(8);
    const closePrice = closeText(m.closePrice);
    const amount = new OddLotExact(shares).times(m.closePrice).toDecimalPlaces(6, Decimal.ROUND_DOWN).toFixed(6);
    const settlement: OddLotSettlement = { redemptionId: m.redemptionId, follower: m.follower, shares, closePrice, tradingDay: m.tradingDay, amount, lockVersion: m.lockVersion };
    const base = { scope: m.scope, ref: ODD_LOT_PREFIX + m.redemptionId, lockVersion: m.lockVersion, producedBy: m.producedBy };
    const detail = `oddlot.v1 shares=${shares} close=${closePrice} day=${m.tradingDay} amount=${amount}`;
    const results = [
      await apply(db, "settle", { ...base, holder: "owner", reason: `零头折现：发起人按 ${m.tradingDay} 收盘价买下赎回 ${m.redemptionId} 的零头` }, amount, shares,
        "available = available - $4::numeric, shares = shares + $5::numeric", [amount, shares]),
      await apply(db, "settle", { ...base, holder: m.follower, reason: detail }, "0", new Decimal(shares).neg().toFixed(), "shares = shares - $4::numeric", [shares]),
      await apply(db, "credit", { ...base, holder: m.follower, reason: `零头折现所得：赎回 ${m.redemptionId}` }, amount, "0", "available = available + $4::numeric", [amount]),
      await apply(db, "move_to_payable", { ...base, holder: m.follower, reason: `零头折现所得转赎回应付：${m.redemptionId}` }, amount, "0",
        "available = available - $4::numeric, payable = payable + $4::numeric", [amount]),
    ];
    if (results.some((r) => !r.applied)) throw new LedgerRejected("review-mismatch", `零头折现 ${base.ref} 只记了一部分，账本不一致`);
    await db.query("release savepoint holder_ledger_odd_lot");
    return { applied: true, settlement };
  } catch (error) {
    await db.query("rollback to savepoint holder_ledger_odd_lot");
    throw error;
  }
}
