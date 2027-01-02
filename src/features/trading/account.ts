import Decimal from "decimal.js";
import type { Balances } from "@/lib/adapters/exchange/parse";
import { PositionMismatchError, readPositions, totalShares } from "@/lib/contracts/position";
import type { Queryable } from "@/lib/db/types";
import { creditSaleProceeds, pendingSaleProceeds, readLedger } from "@/lib/ledger/holder-ledger";
import type { JobContext } from "@/lib/runner/types";
import { allocations, fillsOf, intents, TERMINAL } from "./store";

// 账实核对与卖出所得交割（plan 2.8）。
//   子账户 USDC（可用 + 冻结）应等于账本里可用、预留、赎回应付、待核实之和；
//   高出的部分只能是还没入账的卖出所得，或发起人已转进子账户、还没核验计入的跟投款；低于的部分只能是快照里记的"未到账"。

type Sale = { executionId: string; redemptionId: string | null; net: Decimal; at: Date; holders: { holder: string; amount: Decimal; lockVersion: number | null }[] };

/** 已扣股、所得还没入账的卖出，按成交先后；订单没到终态的手续费还没定，金额按毛额。 */
async function pendingSales(db: Queryable, scope: string): Promise<Array<Sale & { final: boolean }>> {
  const pending = await pendingSaleProceeds(db, scope);
  if (pending.length === 0) return [];
  const fills = await fillsOf(db, scope);
  const orders = new Map((await intents(db, scope)).map((o) => [o.id, o]));
  const alloc = await allocations(db, scope);
  const out: Array<Sale & { final: boolean }> = [];
  for (const fill of fills) {
    const mine = pending.filter((p) => p.executionId === fill.executionId);
    const order = orders.get(fill.orderIntentId);
    if (mine.length === 0 || !order) continue;
    const firstFill = fills.find((f) => f.orderIntentId === order.id)?.executionId === fill.executionId;
    const holders = mine.map((p) => {
      const a = alloc.find((x) => x.fillId === fill.executionId && x.holder === p.holder);
      const amount = a ? a.amount.minus(a.fee) : new Decimal(fill.quantity).mul(fill.price).minus(firstFill ? (order.fee ?? "0") : "0");
      return { holder: p.holder, amount: Decimal.max(amount, 0), lockVersion: order.lockVersion };
    });
    out.push({ executionId: fill.executionId, redemptionId: order.redemptionId, net: holders.reduce((s, h) => s.plus(h.amount), new Decimal(0)), at: fill.filledAt, holders, final: TERMINAL.includes(order.status) });
  }
  return out;
}

const ledgerCash = async (db: Queryable, scope: string) =>
  (await readLedger(db, scope)).reduce((s, r) => s.plus(r.available).plus(r.reserved).plus(r.payable).plus(r.pendingReview), new Decimal(0));

const cashOf = (b: Balances): Decimal | null => (b.usdcFree === null ? null : new Decimal(b.usdcFree).plus(b.usdcLocked ?? "0"));

async function tolerance(db: Queryable, ctx: JobContext): Promise<Decimal> {
  const filled = new Set((await fillsOf(db, ctx.scope)).map((f) => f.orderIntentId)).size;
  return new Decimal(ctx.rules.money.reconcileToleranceUsdc).mul(Math.max(1, filled));
}

/** 到账的卖出所得计入可用（赎回的同时转进赎回应付）。 */
export async function settleArrived(db: Queryable, ctx: JobContext, job: string, balances: Balances): Promise<number> {
  const cash = cashOf(balances);
  if (cash === null) return 0;
  let excess = cash.minus(await ledgerCash(db, ctx.scope));
  const tol = await tolerance(db, ctx);
  let n = 0;
  for (const sale of await pendingSales(db, ctx.scope)) {
    if (!sale.final || sale.net.lte(0) || excess.lt(sale.net.minus(tol))) break;
    for (const h of sale.holders) {
      await creditSaleProceeds(db, {
        scope: ctx.scope, holder: h.holder, executionId: sale.executionId, amount: h.amount.toFixed(6), lockVersion: h.lockVersion, producedBy: job,
        ...(sale.redemptionId ? { redemptionId: sale.redemptionId } : {}),
      });
    }
    excess = excess.minus(sale.net);
    n++;
  }
  return n;
}

/** 账实相符返回 null，否则返回原因。 */
export async function accountProblem(db: Queryable, ctx: JobContext, balances: Balances): Promise<"balance-unreadable" | "cash-mismatch" | "shares-mismatch" | "token-found" | null> {
  if (balances.tokens.length > 0) return "token-found";
  const cash = cashOf(balances);
  if (cash === null) return "balance-unreadable";
  const pending = (await pendingSales(db, ctx.scope)).reduce((s, x) => s.plus(x.net), new Decimal(0));
  const snapshot = (await db.query<{ p: string | null }>("select usdc_pending::text as p from account_snapshots where scope = $1 order by taken_at desc, created_at desc limit 1", [ctx.scope])).rows[0];
  const unsettled = Decimal.max(new Decimal(snapshot?.p ?? "0").minus(pending), 0);
  const claims = (await db.query<{ total: string }>("select coalesce(sum(amount), 0)::text as total from follow_claims where scope = $1 and status = 'confirmed'", [ctx.scope])).rows[0];
  const book = await ledgerCash(db, ctx.scope);
  const tol = await tolerance(db, ctx);
  if (cash.lt(book.minus(unsettled).minus(tol)) || cash.gt(book.plus(pending).plus(claims?.total ?? "0").plus(tol))) return "cash-mismatch";
  const held = (await readLedger(db, ctx.scope)).reduce((s, r) => s.plus(r.shares), new Decimal(0));
  try {
    if (!held.eq(totalShares(await readPositions(db, ctx.scope)))) return "shares-mismatch";
  } catch (error) {
    if (!(error instanceof PositionMismatchError)) throw error;
    return "shares-mismatch";
  }
  return null;
}

export const uncredited = async (db: Queryable, scope: string) => (await pendingSales(db, scope)).map((s) => ({ executionId: s.executionId, net: s.net, at: s.at }));
