import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import { iso } from "@/lib/contracts/common";
import type { Queryable } from "@/lib/db/types";
import type { JobContext } from "@/lib/runner/types";
import { enqueueAt, type NotificationInputType } from "@/lib/notify/outbox";
import { receiveConfigFor, type ChainConfig } from "@/lib/policy/receive";

// follow 板块共用的读写小工具：只读写本板块的表（followers、follow_claims、follow_deposits、follow_locks、redemptions、redeem_nonces、payouts），
// 别的表只经地基或接线列出的出口（outbox、holder-ledger、command、chain、exchange）。
export type Row = Record<string, unknown>;

export const JOB = {
  commands: "follow.commands",
  claims: "follow.claims",
  lock: "follow.lock",
  redemptions: "follow.redemptions",
  payouts: "follow.payouts",
  web: "follow.web",
} as const;

export type LockShareRow = { holder: string; principal: string; numerator: string; denominator: string; share?: string };
export type LockRow = {
  id: string;
  version: number;
  state: "open" | "closed" | "frozen" | "ended";
  closedAt: string | null;
  frozenAt: string | null;
  decisionId: string | null;
  ownerPrincipal: string | null;
  totalPrincipal: string | null;
  shares: LockShareRow[];
};

const toLock = (r: Row): LockRow => ({
  id: String(r.id),
  version: Number(r.version),
  state: r.state as LockRow["state"],
  closedAt: iso(r.closed_at),
  frozenAt: iso(r.frozen_at),
  decisionId: (r.decision_id as string | null) ?? null,
  ownerPrincipal: r.owner_principal === null || r.owner_principal === undefined ? null : String(r.owner_principal),
  totalPrincipal: r.total_principal === null || r.total_principal === undefined ? null : String(r.total_principal),
  shares: Array.isArray(r.shares) ? (r.shares as LockShareRow[]) : [],
});

export async function currentLock(db: Queryable, scope: string, forUpdate = false): Promise<LockRow | null> {
  const r = (await db.query<Row>(`select * from follow_locks where scope = $1 and is_current${forUpdate ? " for update" : ""}`, [scope])).rows[0];
  return r ? toLock(r) : null;
}

/** 这位持有人最近一次出现在哪个快照版本里（赎回算账用他进快照时的本金）。 */
export async function lastLockWith(db: Queryable, scope: string, holder: string): Promise<{ lock: LockRow; share: LockShareRow } | null> {
  const rows = (await db.query<Row>("select * from follow_locks where scope = $1 and state = 'frozen' order by version desc", [scope])).rows;
  for (const r of rows) {
    const lock = toLock(r);
    const share = lock.shares.find((s) => s.holder === holder);
    if (share) return { lock, share };
  }
  return null;
}

/** 份额写法：分子、分母存原值，另给 12 位小数的展示值（plan 第 5 节 FollowLock"份额（12 位小数）"）。 */
export function shareRow(holder: string, principal: Decimal, total: Decimal): LockShareRow {
  return {
    holder,
    principal: principal.toFixed(6),
    numerator: principal.toFixed(6),
    denominator: total.toFixed(6),
    share: total.gt(0) ? principal.div(total).toDecimalPlaces(12, Decimal.ROUND_DOWN).toFixed(12) : "0.000000000000",
  };
}

/**
 * 写一个新的快照版本（plan 2.9"快照带版本号，有人赎回后写一个新版本，旧版本保留"）：旧的当前行改为非当前，新行接着编号。
 * 调用方在同一个事务里先锁住当前行。
 */
export async function writeLockVersion(
  db: Queryable,
  scope: string,
  producedBy: string,
  prev: LockRow,
  next: { state: LockRow["state"]; ownerPrincipal: string | null; totalPrincipal: string | null; shares: LockShareRow[]; frozenAt?: string | null; at: Date },
): Promise<number> {
  await db.query("update follow_locks set is_current = false where scope = $1 and id = $2", [scope, prev.id]);
  const version = prev.version + 1;
  await db.query(
    `insert into follow_locks (scope, produced_by, created_at, version, is_current, state, closed_at, frozen_at, decision_id, owner_principal, total_principal, shares)
     values ($1, $2, $3, $4, true, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
    [scope, producedBy, next.at.toISOString(), version, next.state, prev.closedAt, next.frozenAt ?? prev.frozenAt, prev.decisionId, next.ownerPrincipal, next.totalPrincipal, JSON.stringify(next.shares)],
  );
  return version;
}

export type FollowerRow = { id: string; privyUserId: string; signerAddress: string; email: string; status: string; testAccount: boolean };

export async function followerById(db: Queryable, scope: string, id: string): Promise<FollowerRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const r = (await db.query<Row>("select * from followers where scope = $1 and id = $2", [scope, id])).rows[0];
  return r
    ? { id: String(r.id), privyUserId: String(r.privy_user_id), signerAddress: String(r.signer_address), email: String(r.email), status: String(r.status), testAccount: r.test_account === true }
    : null;
}

export function chainConfig(scope: string, chainId: number): ChainConfig | null {
  return receiveConfigFor(scope).chains.find((c) => c.chainId === chainId) ?? null;
}

/** 写一条给发起人的通知（W-04 enqueueAt，产生时刻取任务的 ctx.now）；事件键唯一，重跑不重复。 */
export async function notifyOwner(db: Queryable, ctx: JobContext, producedBy: string, eventKey: string, template: NotificationInputType["template"], params: NotificationInputType["params"] = {}): Promise<boolean> {
  const r = await enqueueAt(db, { scope: ctx.scope, producedBy, eventKey, level: "immediate", template, params, recipient: "owner" }, ctx.now);
  return r.created;
}

/**
 * 第一条开放锁（审查 F3）：范围里还没有任何锁定记录时，由 runner 建版本 1、状态"开放"的当前行；已有记录什么都不做（唯一索引
 * follow_locks_one_current 与 (scope, version) 兜底并发）。登记入口只在已有开放锁时收下登记，closeLockOnFirstMet 才有行可截止。
 */
export async function ensureOpenLock(db: Queryable, scope: string, producedBy: string, at: Date): Promise<boolean> {
  const r = await db.query(
    `insert into follow_locks (scope, produced_by, created_at, version, is_current, state)
     select $1, $2, $3, 1, true, 'open' where not exists (select 1 from follow_locks where scope = $1)
     on conflict do nothing`,
    [scope, producedBy, at.toISOString()],
  );
  return (r.rowCount ?? 0) === 1;
}

/**
 * 同一笔链上转账（链编号 + 交易编号）的认领、指定归属与"指定不了归属"的原路退款互斥（审查 F8）：三条路径在各自的事务里先取这把事务级咨询锁，
 * 再核对对方有没有占用这笔转账。
 */
export async function lockTransfer(db: Queryable, scope: string, chainId: number, txHash: string): Promise<void> {
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`follow-transfer:${scope}:${chainId}:${txHash.toLowerCase()}`]);
}

/**
 * 指定不了归属的来款，原路退款单的去重编号（审查 F8）：由"范围、链编号、交易编号（小写）"确定地算出，写进 payouts.refund_deposit_id，
 * 同一笔转账按唯一索引 payouts_one_current 只生成一张（这一列没有外键，跟投人充值记录的退款单照旧写真实的充值记录编号）。
 */
export function unattributedRefundKey(scope: string, chainId: number, txHash: string): string {
  const h = createHash("sha256").update(`follow-unattributed:${scope}:${chainId}:${txHash.toLowerCase()}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

/** 这笔转账已作为"指定不了归属"的款生成过原路退款单（没作废的）：认领和指定归属都不能再用它。 */
export async function transferRefunded(db: Queryable, scope: string, chainId: number, txHash: string): Promise<string | null> {
  const r = (await db.query<{ id: string }>(
    "select id::text as id from payouts where scope = $1 and kind = 'refund' and refund_deposit_id = $2::uuid and status <> 'void' order by version limit 1",
    [scope, unattributedRefundKey(scope, chainId, txHash)],
  )).rows[0];
  return r?.id ?? null;
}

/** 账本拒绝或别的可重试失败：这一条整笔回滚、留到下一轮，原因只留简短代码（写进任务记录 job_runs 的 details）。 */
export class RetryLater extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
    this.name = "RetryLater";
  }
}

/** 事件键只许小写字母、数字和 :._-。 */
export const key = (...parts: string[]): string => parts.map((p) => p.toLowerCase().replace(/[^a-z0-9._-]/g, "-")).join(":");

export const isUuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
