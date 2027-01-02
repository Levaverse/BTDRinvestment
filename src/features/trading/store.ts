import Decimal from "decimal.js";
import { easternDate } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import { loadState, transition } from "@/lib/state/system-state";
import { enqueueAt, type NotificationInputType } from "@/lib/notify/outbox";
import { readLedger, type HolderLedgerRow } from "@/lib/ledger/holder-ledger";
import type { JobContext } from "@/lib/runner/types";

// trading 自己的读写小工具：订单意向、全停、通知、快照份额。
export const JOB = {
  recover: "trading.recover",
  buy: "trading.buy",
  sell: "trading.sell",
  trial: "trading.trial",
  reconcile: "trading.reconcile",
  redeem: "trading.redeem-sell",
} as const;

export const SYMBOL = "BTDR";

export type Purpose = "buy" | "sell" | "trial-buy" | "trial-sell" | "redeem-sell";
export type Intent = {
  id: string;
  producedBy: string;
  createdAt: Date;
  intentKey: string;
  attempt: number;
  clientOrderId: string;
  side: "BUY" | "SELL";
  purpose: Purpose;
  limitPrice: string;
  quantity: string;
  status: string;
  fee: string | null;
  decisionId: string | null;
  redemptionId: string | null;
  lockVersion: number | null;
  statusAt: Date;
  reason: string | null;
};

export const TERMINAL = ["filled", "partial_canceled", "canceled", "rejected", "expired"];
/** 没有发到交易所就作废的单（查不到满 10 分钟、发单前一刻被拦下）：不占当天的名额。 */
export const NEVER_SENT = ["voided-not-found", "blocked-before-send"];

type Row = Record<string, unknown>;
const asDate = (v: unknown) => (v instanceof Date ? v : new Date(String(v)));
const text = (v: unknown) => (v === null || v === undefined ? null : String(v));

function toIntent(r: Row): Intent {
  return {
    id: String(r.id), producedBy: String(r.produced_by), createdAt: asDate(r.created_at), intentKey: String(r.intent_key), attempt: Number(r.attempt),
    clientOrderId: String(r.client_order_id), side: r.side as "BUY" | "SELL", purpose: r.purpose as Purpose, limitPrice: String(r.limit_price),
    quantity: new Decimal(String(r.quantity)).toFixed(), status: String(r.status), fee: text(r.fee), decisionId: text(r.decision_id), redemptionId: text(r.redemption_id),
    lockVersion: r.lock_version === null || r.lock_version === undefined ? null : Number(r.lock_version), statusAt: asDate(r.status_at), reason: text(r.reason),
  };
}

export async function intents(db: Queryable, scope: string, purposes?: Purpose[]): Promise<Intent[]> {
  const found = await db.query<Row>(
    "select * from order_intents where scope = $1 and ($2::text[] is null or purpose = any($2::text[])) order by created_at, attempt, id",
    [scope, purposes ?? null],
  );
  return found.rows.map(toIntent);
}

export async function intentById(db: Queryable, scope: string, id: string): Promise<Intent> {
  const r = (await db.query<Row>("select * from order_intents where scope = $1 and id = $2", [scope, id])).rows[0];
  if (!r) throw new Error("intent-missing");
  return toIntent(r);
}

export async function openIntents(db: Queryable, scope: string): Promise<Intent[]> {
  return (await intents(db, scope)).filter((i) => !TERMINAL.includes(i.status));
}

/** 今天（美东）由本板块任务发到（或正要发到）交易所的单。 */
export const sentToday = (list: Intent[], now: Date) =>
  list.filter((i) => i.producedBy.startsWith("trading.") && easternDate(i.createdAt) === easternDate(now) && !NEVER_SENT.includes(i.reason ?? ""));

export type Fill = { executionId: string; orderIntentId: string; quantity: string; price: string; filledAt: Date };

export async function fillsOf(db: Queryable, scope: string, intentId?: string): Promise<Fill[]> {
  const found = await db.query<Row>(
    "select execution_id, order_intent_id, quantity::text as quantity, price::text as price, filled_at from fills where scope = $1 and ($2::text is null or order_intent_id::text = $2) order by filled_at, execution_id",
    [scope, intentId ?? null],
  );
  return found.rows.map((r) => ({ executionId: String(r.execution_id), orderIntentId: String(r.order_intent_id), quantity: String(r.quantity), price: String(r.price), filledAt: asDate(r.filled_at) }));
}

export type Allocation = { fillId: string; holder: string; shares: Decimal; amount: Decimal; fee: Decimal };

export async function allocations(db: Queryable, scope: string): Promise<Allocation[]> {
  const found = await db.query<Row>("select fill_id, holder, shares::text as shares, amount::text as amount, fee::text as fee from follow_allocations where scope = $1 order by fill_id, holder", [scope]);
  return found.rows.map((r) => ({ fillId: String(r.fill_id), holder: String(r.holder), shares: new Decimal(String(r.shares)), amount: new Decimal(String(r.amount)), fee: new Decimal(String(r.fee)) }));
}

export const ledgerMap = async (db: Queryable, scope: string): Promise<Map<string, HolderLedgerRow>> => new Map((await readLedger(db, scope)).map((r) => [r.holder, r]));

/** 某一版快照里每位持有人的本金；读不出抛错。 */
export async function lockPrincipals(db: Queryable, scope: string, version: number): Promise<{ holder: string; principal: Decimal }[]> {
  const r = (await db.query<{ shares: unknown }>("select shares from follow_locks where scope = $1 and version = $2", [scope, version])).rows[0];
  const list = (Array.isArray(r?.shares) ? r.shares : []) as Array<{ holder: string; principal: string }>;
  if (list.length === 0) throw new Error("lock-unreadable");
  return list.map((s) => ({ holder: s.holder, principal: new Decimal(s.principal) }));
}

export async function currentLockVersion(db: Queryable, scope: string): Promise<number | null> {
  const r = (await db.query<{ version: number }>("select version from follow_locks where scope = $1 and is_current", [scope])).rows[0];
  return r ? Number(r.version) : null;
}

export async function notify(db: Queryable, ctx: JobContext, job: string, eventKey: string, template: NotificationInputType["template"], params: NonNullable<NotificationInputType["params"]>, level: NotificationInputType["level"] = "immediate") {
  await enqueueAt(db, { scope: ctx.scope, eventKey, level, template, params, producedBy: job }, ctx.now);
}

/** 全停并通知（plan 1.5）；已经全停时不再记一次。 */
export async function halt(db: Queryable, ctx: JobContext, job: string, reason: string): Promise<void> {
  const state = await loadState(db, ctx.scope, job, true);
  if (state.pauseLevel === "all") return;
  await transition(db, { kind: "pause", scope: ctx.scope, level: "all", reason, actor: "auto", producedBy: job, now: ctx.now });
  await notify(db, ctx, job, `halt:${reason}:${ctx.now.getTime()}`, "auto-pause", { reason });
}
