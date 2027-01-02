import Decimal from "decimal.js";
import type { Balances, Deposit, NetworkConfig } from "@/lib/adapters/exchange/parse";
import { PositionMismatchError, readPositions, totalShares } from "@/lib/contracts/position";
import type { Queryable } from "@/lib/db/types";
import { UnscriptedRequestError } from "@/lib/adapters/transport";
import { creditSaleProceeds, pendingSaleProceeds, readLedger, redemptionSettlement } from "@/lib/ledger/holder-ledger";
import { depositDestinationFor, matchesDestination } from "@/lib/policy/deposit";
import { Deferred, type JobContext } from "@/lib/runner/types";
import { allocations, fillsOf, intents, TERMINAL } from "./store";

// 账实核对与卖出所得交割（plan 2.8）。
//   子账户 USDC（可用 + 冻结）应等于账本里可用、预留、赎回应付、待核实之和；
//   高出的部分只能是还没入账的卖出所得，或子账户充值记录里查得到、还没核验计入的跟投款（只到了发起人钱包的登记不算）；
//   低于的部分只能是快照里记的"未到账"，或付款单认得出的在途提现。认定卖出到账之前先扣掉认得出的充值。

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
    // 没有分摊的单（只有发起人）：订单级手续费按成交先后从毛额里扣，扣不完的顺延到下一笔。
    const orderFills = fills.filter((f) => f.orderIntentId === order.id);
    const before = orderFills.slice(0, orderFills.findIndex((f) => f.executionId === fill.executionId)).reduce((s, f) => s.plus(new Decimal(f.quantity).mul(f.price)), new Decimal(0));
    const gross = new Decimal(fill.quantity).mul(fill.price);
    const feeHere = Decimal.min(Decimal.max(new Decimal(order.fee ?? "0").minus(before), 0), gross);
    const holders = mine.map((p) => {
      const a = alloc.find((x) => x.fillId === fill.executionId && x.holder === p.holder);
      const amount = a ? a.amount.minus(a.fee) : gross.minus(feeHere);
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

/** 充值记录和提现费在事务外读：null 表示要读却读不到。 */
export type Evidence = { deposits: Deposit[] | null; networks: NetworkConfig[] | null };

/** 充值记录查询的时间窗（BD-03：一次查询最多 90 天）。 */
const DEPOSIT_WINDOW_MS = 89 * 86_400_000;

/** 余额高出账本才需要充值记录；低于账本、又有退款或补付单时才需要提现费。 */
export async function readEvidence(ctx: JobContext, balances: Balances): Promise<Evidence> {
  const cash = cashOf(balances);
  if (cash === null) return { deposits: [], networks: [] };
  const need = await ctx.db(async (db) => {
    const book = await ledgerCash(db, ctx.scope);
    return { deposits: cash.gt(book), networks: cash.lt(book) && (await unpostedPayouts(db, ctx.scope)).some((p) => p.kind !== "redemption") };
  }, { readOnly: true });
  const read = async <T,>(wanted: boolean, call: () => Promise<{ ok: true; value: T[] } | { ok: false }>): Promise<T[] | null> => {
    if (!wanted) return [];
    try {
      const r = await call();
      return r.ok ? r.value : null;
    } catch (error) {
      if (error instanceof Deferred) return null;
      // 只有 Mock 传输层会抛这个错：场景没给这个接口准备响应，按"没有记录"算。真实模式读不到走上面的 null。
      if (error instanceof UnscriptedRequestError) return [];
      throw error;
    }
  };
  const exchange = ctx.adapters.exchange;
  return {
    deposits: await read(need.deposits, () => exchange.depositHistory(ctx.now.getTime() - DEPOSIT_WINDOW_MS, ctx.now.getTime() + 60_000)),
    networks: await read(need.networks, () => exchange.depositConfig()),
  };
}

/** 进了子账户、账本里还没有的 USDC 充值：follow 已入账（或入账后退款）和期初余额已含的都不算。 */
export async function unbookedDeposits(db: Queryable, scope: string, deposits: Deposit[]): Promise<Deposit[]> {
  const booked = (await db.query<{ id: string }>(
    `select binance_deposit_id as id from follow_deposits where scope = $1 and status in ('credited', 'refunded')
     union select substr(ref, length('opening-deposit:') + 1) from holder_ledger_moves where scope = $1 and holder = 'owner' and kind = 'credit' and ref like 'opening-deposit:%'`,
    [scope],
  )).rows;
  const known = new Set(booked.map((r) => r.id));
  return deposits.filter((d) => (d.status === 1 || d.status === 6) && d.coin === "USDC" && d.amount !== null && !known.has(d.id));
}

/**
 * 发起人已转进子账户、还没核验计入的跟投款：只认充到这条链子账户目的地的充值记录，每笔对上一条"已确认"的登记，
 * 累计不超过登记金额（与 follow 的入账口径一致）。返回对上的充值记录。
 */
export async function claimDeposits(db: Queryable, scope: string, deposits: Deposit[]): Promise<Deposit[]> {
  const claims = (await db.query<{ chain_id: number; left: string }>(
    `select c.chain_id, (c.amount - coalesce((select sum(d.credited_amount) from follow_deposits d where d.scope = c.scope and d.claim_id = c.id and d.status in ('credited', 'refunded')), 0))::text as left
       from follow_claims c where c.scope = $1 and c.status = 'confirmed' order by c.registered_at, c.id`,
    [scope],
  )).rows.map((c) => ({ destination: depositDestinationFor(scope, Number(c.chain_id)), left: new Decimal(c.left) }));
  const matched: Deposit[] = [];
  for (const d of (await unbookedDeposits(db, scope, deposits)).filter((x) => x.verdict === "credit")) {
    const claim = claims.find((c) => c.left.gte(d.amount!) && matchesDestination(d, c.destination));
    if (!claim) continue;
    claim.left = claim.left.minus(d.amount!);
    matched.push(d);
  }
  return matched;
}

export const sumOf = (deposits: Deposit[]) => deposits.reduce((s, d) => s.plus(d.amount!), new Decimal(0));

type UnpostedPayout = { id: string; kind: string; redemptionId: string | null; chainId: number; amount: string; status: string; createdAt: Date };

/** 钱要从子账户提、账本还没过账的付款单（待付款，或已登记交易编号、还没核销）。 */
async function unpostedPayouts(db: Queryable, scope: string): Promise<UnpostedPayout[]> {
  const rows = (await db.query<Record<string, unknown>>(
    `select p.id::text as id, p.kind, p.redemption_id::text as redemption_id, p.chain_id, p.amount::text as amount, p.status, p.created_at from payouts p
      where p.scope = $1 and p.status in ('pending', 'awaiting_chain') and p.follower_id is not null and (p.redemption_id is not null or p.refund_deposit_id is not null)
        and not exists (select 1 from holder_ledger_moves m where m.scope = p.scope and m.kind = 'pay_out' and m.ref like 'payout:' || p.id::text || ':%')
      order by p.created_at, p.id limit 16`,
    [scope],
  )).rows;
  return rows.map((r) => ({
    id: String(r.id), kind: String(r.kind), redemptionId: r.redemption_id === null ? null : String(r.redemption_id), chainId: Number(r.chain_id),
    amount: String(r.amount), status: String(r.status), createdAt: new Date(r.created_at as string),
  }));
}

/** 余额少掉的钱正好等于某几张付款单的金额加提现费：按在途提现处理。认不出返回 null。 */
async function inTransit(db: Queryable, scope: string, shortfall: Decimal, tol: Decimal, networks: NetworkConfig[] | null): Promise<UnpostedPayout[] | null> {
  let sums: { total: Decimal; sheets: UnpostedPayout[] }[] = [{ total: new Decimal(0), sheets: [] }];
  for (const p of await unpostedPayouts(db, scope)) {
    let fee: string | null | undefined;
    if (p.kind === "redemption") {
      const settled = await redemptionSettlement(db, scope, p.redemptionId!);
      fee = settled?.status === "settled" ? settled.withdrawFee : null;
    } else {
      const network = depositDestinationFor(scope, p.chainId)?.network;
      fee = networks?.find((n) => n.network === network)?.withdrawFee;
    }
    if (fee === null || fee === undefined) continue;
    const need = new Decimal(p.amount).plus(fee);
    sums = [...sums, ...sums.map((s) => ({ total: s.total.plus(need), sheets: [...s.sheets, p] }))];
  }
  return sums.find((s) => s.sheets.length > 0 && s.total.minus(shortfall).abs().lte(tol))?.sheets ?? null;
}

/** 到账的卖出所得计入可用（赎回的同时转进赎回应付）。充值记录读不到时分不清钱从哪来，一笔也不认。 */
export async function settleArrived(db: Queryable, ctx: JobContext, job: string, balances: Balances, evidence: Evidence): Promise<number> {
  const cash = cashOf(balances);
  if (cash === null || evidence.deposits === null) return 0;
  let excess = cash.minus(await ledgerCash(db, ctx.scope)).minus(sumOf(await unbookedDeposits(db, ctx.scope, evidence.deposits)));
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

export type AccountProblem = "balance-unreadable" | "cash-mismatch" | "shares-mismatch" | "shares-unreadable" | "token-found" | "deposit-history-unreadable";

/** 账实核对：problem 为 null 表示相符；inTransit 是被认作在途提现的付款单。 */
export async function checkAccount(db: Queryable, ctx: JobContext, balances: Balances, evidence: Evidence): Promise<{ problem: AccountProblem | null; inTransit: UnpostedPayout[] }> {
  let sheets: UnpostedPayout[] = [];
  const bad = (problem: AccountProblem) => ({ problem, inTransit: sheets });
  if (balances.tokens.length > 0) return bad("token-found");
  const cash = cashOf(balances);
  if (cash === null) return bad("balance-unreadable");
  const pending = (await pendingSales(db, ctx.scope)).reduce((s, x) => s.plus(x.net), new Decimal(0));
  const snapshot = (await db.query<{ p: string | null }>("select usdc_pending::text as p from account_snapshots where scope = $1 order by taken_at desc, created_at desc limit 1", [ctx.scope])).rows[0];
  const unsettled = Decimal.max(new Decimal(snapshot?.p ?? "0").minus(pending), 0);
  const book = await ledgerCash(db, ctx.scope);
  const tol = await tolerance(db, ctx);
  const shortfall = book.minus(unsettled).minus(cash);
  if (shortfall.gt(tol)) {
    const found = await inTransit(db, ctx.scope, shortfall, tol, evidence.networks);
    if (!found) return bad("cash-mismatch");
    sheets = found;
  }
  const over = cash.minus(book).minus(pending);
  if (over.gt(tol)) {
    if (evidence.deposits === null) {
      const claims = (await db.query<{ total: string }>("select coalesce(sum(amount), 0)::text as total from follow_claims where scope = $1 and status = 'confirmed'", [ctx.scope])).rows[0];
      return bad(over.gt(new Decimal(claims?.total ?? "0").plus(tol)) ? "cash-mismatch" : "deposit-history-unreadable");
    }
    if (over.gt(sumOf(await claimDeposits(db, ctx.scope, evidence.deposits)).plus(tol))) return bad("cash-mismatch");
  }
  const held = (await readLedger(db, ctx.scope)).reduce((s, r) => s.plus(r.shares), new Decimal(0));
  try {
    if (!held.eq(totalShares(await readPositions(db, ctx.scope)))) return bad("shares-mismatch");
  } catch (error) {
    if (!(error instanceof PositionMismatchError)) throw error;
    return bad("shares-mismatch");
  }
  // V-2 定为按接口持仓时（plan 2.8），交易所的股数也要和账本一致；读不到不当 0。
  if ((process.env.POSITION_SOURCE ?? "").trim() === "api") {
    if (balances.shares === null) return bad("shares-unreadable");
    if (!held.eq(balances.shares)) return bad("shares-mismatch");
  }
  return { problem: null, inTransit: sheets };
}

export const uncredited = async (db: Queryable, scope: string) => (await pendingSales(db, scope)).map((s) => ({ executionId: s.executionId, net: s.net, at: s.at }));
