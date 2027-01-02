import Decimal from "decimal.js";
import { addTradingDays, easternDate } from "@/lib/calendar";
import type { Queryable } from "@/lib/db/types";
import { openHolder, credit } from "@/lib/ledger/holder-ledger";
import type { Balances } from "@/lib/adapters/exchange/parse";
import { Deferred, type JobContext, type JobResult, type JsonValue } from "@/lib/runner/types";
import { checkAccount, claimDeposits, readEvidence, settleArrived, sumOf, unbookedDeposits, uncredited, type Evidence } from "./account";
import { permissionsFor, reference, stateBlock } from "./checks";
import { resolve } from "./orders";
import { fillsOf, halt, intents, JOB, notify, openIntents } from "./store";

// trading.recover（plan 2.7 第 6 项）与 trading.reconcile（plan 2.8、1.5）。

/** 确认报价（docs/wiring.md"契约补充·确认报价"）：网页主动卖出时读最近一条。取不到就不写。 */
async function confirmQuote(ctx: JobContext): Promise<Record<string, JsonValue>> {
  try {
    const r = await reference(ctx);
    return r.ok ? { confirmQuote: { price: r.price, capturedAt: r.capturedAt, source: "alpaca-iex" } } : {};
  } catch {
    return {};
  }
}

export async function runRecover(ctx: JobContext): Promise<JobResult> {
  const open = await ctx.db((db) => openIntents(db, ctx.scope), { readOnly: true });
  const states: string[] = [];
  for (const o of open) states.push((await resolve(ctx, JOB.recover, o.id)).status);
  const details = await confirmQuote(ctx);
  return open.length === 0 ? { status: "skipped", reason: "no-open-order", details } : { status: "ok", details: { ...details, orders: states } };
}

/**
 * 发起人的期初余额（plan 2.8；CR-010 按实际入金算）：账本里发起人还没有任何记录、也从来没有订单时，
 * 把子账户里不属于别人的 USDC（减掉别人账上的钱和充值记录里认得出的跟投款）记为发起人可用。
 * 只在真的看到钱时算完成：空账户先监测的，等首次入金到了再记。当时已在的充值记进账本，之后不再当作新充值。
 */
async function openingBalance(db: Queryable, ctx: JobContext, balances: Balances, evidence: Evidence) {
  const free = balances.usdcFree;
  if (free === null || evidence.deposits === null) return;
  const done = await db.query(
    `select 1 from holder_ledger_moves where scope = $1 and holder = 'owner'
     union all select 1 from holder_ledger where scope = $1 and holder = 'owner' and (available + reserved + payable + pending_review + paid_out <> 0 or shares <> 0)`,
    [ctx.scope],
  );
  if (done.rows.length > 0 || (await intents(db, ctx.scope)).length > 0) return;
  const others = (await db.query<{ total: string }>("select coalesce(sum(available + reserved + payable + pending_review), 0)::text as total from holder_ledger where scope = $1", [ctx.scope])).rows[0];
  const followers = await claimDeposits(db, ctx.scope, evidence.deposits);
  const amount = new Decimal(free).minus(others?.total ?? "0").minus(sumOf(followers));
  if (amount.lte(0)) return;
  const move = { scope: ctx.scope, holder: "owner", lockVersion: null, producedBy: JOB.reconcile };
  const theirs = new Set(followers.map((d) => d.id));
  const included = (await unbookedDeposits(db, ctx.scope, evidence.deposits)).filter((d) => !theirs.has(d.id));
  await openHolder(db, ctx.scope, "owner", JOB.reconcile);
  await credit(db, { ...move, ref: "opening-balance", reason: "期初余额", amount: amount.toFixed(6) });
  for (const d of included) await credit(db, { ...move, ref: `opening-deposit:${d.id}`, reason: "期初余额已含这笔充值", amount: "0" });
}

export async function runReconcile(ctx: JobContext): Promise<JobResult> {
  const problems: string[] = [];
  const day = easternDate(ctx.now);
  const details = await confirmQuote(ctx);

  const permissions = await permissionsFor(ctx, (await stateBlock(ctx, "SELL")).mode);
  if (!permissions.ok || !permissions.value.tradeable) {
    problems.push("permissions");
    await ctx.db((db) => notify(db, ctx, JOB.reconcile, `permissions:${day}`, "generic", { title: "交易密钥权限检查没过" }));
  }

  // 公司行动：有新记录就全停。
  const actions = await ctx.adapters.exchange.corpActions();
  if (!actions.ok) problems.push("corp-actions-unreadable");
  else if (actions.value.length > 0) {
    await ctx.db(async (db) => {
      let added = 0;
      for (const a of actions.value) {
        const id = String(a.id ?? JSON.stringify(a));
        const r = await db.query(
          "insert into corp_actions (scope, produced_by, external_id, symbol, kind, raw) values ($1, $2, $3, $4, $5, $6::jsonb) on conflict (scope, external_id) do nothing",
          [ctx.scope, JOB.reconcile, id, String(a.symbol ?? "BTDR"), String(a.type ?? "unknown"), JSON.stringify(a)],
        );
        added += r.rowCount ?? 0;
      }
      if (added > 0) {
        problems.push("corp-action");
        await halt(db, ctx, JOB.reconcile, "corp-action");
      }
    });
  }

  const balances = await ctx.adapters.exchange.balances();
  if (!balances.ok) return { status: "failed", reason: "balance-unreadable", details };
  // 有未了结订单时余额还在变：等它了结再核对。
  if ((await ctx.db((db) => openIntents(db, ctx.scope), { readOnly: true })).length > 0) return { status: "skipped", reason: [...problems, "open-order"].join(","), details };

  let history: string[] = [];
  try {
    const trades = await ctx.adapters.exchange.tradeHistory(ctx.now.getTime() - 30 * 86_400_000, ctx.now.getTime() + 60_000);
    if (trades.ok && trades.value.complete) history = trades.value.trades.map((t) => t.executionId);
    else problems.push("trade-history-unreadable");
  } catch (error) {
    if (!(error instanceof Deferred)) throw error;
    problems.push("trade-history-unreadable");
  }

  const evidence = await readEvidence(ctx, balances.value);
  await ctx.db(async (db) => {
    await openingBalance(db, ctx, balances.value, evidence);
    await settleArrived(db, ctx, JOB.reconcile, balances.value, evidence);
    const known = new Set((await fillsOf(db, ctx.scope)).map((f) => f.executionId));
    const account = await checkAccount(db, ctx, balances.value, evidence);
    // 子账户里出现系统没记过的成交：账实不符（plan 第 7 节"发起人手动买入"）。
    const mismatch = history.some((id) => !known.has(id)) ? "unknown-trade" : account.problem;
    if (mismatch) {
      problems.push(mismatch);
      // 充值记录读不到是证据缺失，不是查出了差异：记下、挡住下单，不全停。
      if (mismatch !== "deposit-history-unreadable") await halt(db, ctx, JOB.reconcile, mismatch);
    }
    // 在途提现超过 3 个交易日还没在付款单上登记交易编号，提醒发起人（plan 2.8）。
    for (const sheet of account.inTransit) {
      if (sheet.status === "pending" && day > addTradingDays(easternDate(sheet.createdAt), 3)) {
        await notify(db, ctx, JOB.reconcile, `withdrawal-unregistered:${sheet.id}`, "generic", { title: "提现超过 3 个交易日还没登记交易编号", amount: new Decimal(sheet.amount).toFixed(2) });
      }
    }
    const pending = await uncredited(db, ctx.scope);
    // 卖出款 3 个交易日还没到账就通知。
    for (const sale of pending) {
      if (day > addTradingDays(easternDate(sale.at), 3)) await notify(db, ctx, JOB.reconcile, `unsettled:${sale.executionId}`, "generic", { title: "卖出款 3 个交易日还没到账", amount: sale.net.toFixed(2) });
    }
    await db.query(
      "insert into account_snapshots (scope, produced_by, taken_at, usdc_free, usdc_locked, usdc_pending, shares, source) values ($1, $2, $3, $4, $5, $6, $7, 'api')",
      [ctx.scope, JOB.reconcile, ctx.now.toISOString(), balances.value.usdcFree, balances.value.usdcLocked, pending.reduce((s, x) => s.plus(x.net), new Decimal(0)).toFixed(6), balances.value.shares],
    );
  });
  // 关键证据缺失或账实有差异，这一次对账不算成功（进 live 的证据看它，src/runner/evidence.ts）。权限没过另有通知，不影响账实结论。
  const status = problems.some((p) => p !== "permissions") ? "failed" : "ok";
  return { status, ...(problems.length ? { reason: problems.join(",") } : {}), details };
}
