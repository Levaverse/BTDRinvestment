import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdapters } from "@/lib/adapters";
import type { ExchangeAdapter } from "@/lib/adapters/exchange";
import type { Deposit, Trade } from "@/lib/adapters/exchange/parse";
import type { Queryable } from "@/lib/db/types";
import { credit, openHolder, recordSale } from "@/lib/ledger/holder-ledger";
import { depositDestinationFor } from "@/lib/policy/deposit";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// PR #111 审查第一轮 F1–F4、F6–F10 的回归：PGlite 实跑，交易所用桩。
let tdb: TestDb;
type Prepare = { prepare?: (db: Queryable) => Promise<void>; readOnly?: boolean };
const tx = (role: string) => async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: Prepare = {}) =>
  tdb.as(role, async (q) => {
    if (opts.prepare) await opts.prepare(q);
    return fn(q, { slot: null });
  });
vi.mock("@/lib/db/admin", () => ({ withWorkerTransaction: tx("test_worker"), workerConnectionUrl: () => undefined }));
vi.mock("@/lib/db/server", () => ({ withWebTransaction: tx("test_web") }));

const { activeRunDb, registerRun } = await import("@/lib/debug/run");
const { checkAccount, readEvidence, settleArrived, uncredited } = await import("./account");
const { permissionsFor } = await import("./checks");
const { resolve } = await import("./orders");
const { runReconcile } = await import("./reconcile");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

const NOW = "2027-01-14T15:00:00.000Z";
type Stub = {
  usdc?: string;
  shares?: string | null;
  deposits?: Deposit[];
  trades?: Trade[];
  complete?: boolean;
  detail?: { status: "FILLED" | "NEW"; filledQty: string | null; fee: string | null };
  keys?: string[];
};

let seq = 0;
async function setup() {
  const scope = `e2e-traderepair-${++seq}`;
  await registerRun(scope);
  const stub: Stub = {};
  const clock = { now: () => new Date(NOW) };
  const base = createAdapters({ clock, env: { ADAPTER_MODE: "mock" } });
  const exchange: ExchangeAdapter = {
    ...base.exchange,
    permissions: async (which = "trade") => (stub.keys?.push(which), { ok: true, value: { tradeable: true, problems: [] } }),
    corpActions: async () => ({ ok: true, value: [] }),
    balances: async () => ({ ok: true, value: { usdcFree: stub.usdc ?? "0", usdcLocked: "0", shares: stub.shares ?? null, tokens: [] } }),
    depositHistory: async () => ({ ok: true, value: stub.deposits ?? [] }),
    depositConfig: async () => ({ ok: true, value: [{ network: "BASE", depositable: true, contractAddress: null, reason: null, depositDust: null, withdrawMultiple: "0.01", withdrawFee: "1", withdrawEnable: true }] }),
    tradeHistory: async () => ({ ok: true, value: { trades: stub.trades ?? [], complete: stub.complete ?? true } }),
    orderDetail: async () => {
      const d = stub.detail!;
      return { ok: true, value: { orderId: "1", terminal: d.status === "FILLED", avgPrice: "3", filledValue: null, ...d } };
    },
    cancelOrder: async () => ({ ok: true, value: { accepted: true } }),
  };
  const ctx: JobContext = {
    scope, cycleId: `repair:${seq}`, now: clock.now(), clock, adapters: { ...base, exchange }, rules: loadRules(), db: activeRunDb(scope),
    fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true, scenario: null,
  };
  return { scope, ctx, stub };
}

const balances = (usdc: string, shares: string | null = null) => ({ usdcFree: usdc, usdcLocked: "0", shares, tokens: [] });
const check = async (ctx: JobContext, usdc: string, shares: string | null = null) => {
  const evidence = await readEvidence(ctx, balances(usdc, shares));
  return ctx.db((db) => checkAccount(db, ctx, balances(usdc, shares), evidence));
};
const fund = (ctx: JobContext, holder: string, amount: string) =>
  ctx.db((db) => credit(db, { scope: ctx.scope, holder, ref: `seed:${holder}`, reason: "测试", lockVersion: null, producedBy: "fixture", amount }));
const rows = (ctx: JobContext, sql: string) => ctx.db(async (db) => (await db.query<Record<string, unknown>>(sql, [ctx.scope])).rows);
const pause = async (ctx: JobContext) => (await rows(ctx, "select pause_level from system_state where scope = $1"))[0]?.pause_level ?? "none";

function deposit(scope: string, amount: string): Deposit {
  const d = depositDestinationFor(scope, 8453)!;
  return { id: randomUUID(), amount, coin: "USDC", network: d.network, txId: `0x${"a".repeat(64)}`, address: d.address, status: 1, verdict: "credit", reason: null };
}

async function order(ctx: JobContext, side: "BUY" | "SELL", quantity: string, lockVersion: number | null) {
  const r = await rows(
    ctx,
    `insert into order_intents (scope, produced_by, created_at, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, reserved_usdc, status, lock_version, status_at)
     values ($1, 'trading.sell', '${NOW}', 'k', 1, '${"c".repeat(36)}', '${side}', '${side === "BUY" ? "buy" : "sell"}', 3, ${quantity}, 0, 'accepted', ${lockVersion ?? "null"}, '${NOW}') returning id::text as id`,
  );
  return String(r[0]!.id);
}

/** 一笔已终态、扣了股、所得还没到账的 10 股卖出（净额 30）。 */
async function unsettledSale(ctx: JobContext) {
  await fund(ctx, "owner", "100");
  const id = await order(ctx, "SELL", "10", null);
  await rows(ctx, `update order_intents set status = 'filled', fee = 0 where scope = $1`);
  await rows(ctx, `insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'trading.sell', 'x1', '${id}', '${"c".repeat(36)}', 10, 3, '${NOW}')`);
  await rows(ctx, "update holder_ledger set shares = 10 where scope = $1");
  await ctx.db((db) => recordSale(db, { scope: ctx.scope, holder: "owner", executionId: "x1", shares: "10", lockVersion: null, producedBy: "fixture" }));
}

describe("F1 权限检查按模式选密钥", () => {
  it("watch、shadow 查只读密钥，trial、live 查交易密钥", async () => {
    const { ctx, stub } = await setup();
    stub.keys = [];
    for (const mode of ["watch", "shadow", "trial", "live"]) await permissionsFor(ctx, mode);
    expect(stub.keys).toEqual(["read", "read", "trade", "trade"]);
  });
});

describe("F2 对账证据缺失或有差异不算成功", () => {
  it("成交历史不完整：failed", async () => {
    const { ctx, stub } = await setup();
    stub.complete = false;
    await expect(runReconcile(ctx)).resolves.toMatchObject({ status: "failed", reason: "trade-history-unreadable" });
  });
  it("账实不符：failed 并全停", async () => {
    const { ctx, stub } = await setup();
    await fund(ctx, "owner", "100");
    stub.usdc = "90";
    await expect(runReconcile(ctx)).resolves.toMatchObject({ status: "failed", reason: "cash-mismatch" });
    expect(await pause(ctx)).toBe("all");
  });
});

describe("F3 POSITION_SOURCE=api 时核对交易所股数", () => {
  it("有差异或读不到都拦；fills 模式不看", async () => {
    const { ctx } = await setup();
    await fund(ctx, "owner", "100");
    expect((await check(ctx, "100", "9")).problem).toBeNull();
    vi.stubEnv("POSITION_SOURCE", "api");
    try {
      expect((await check(ctx, "100", "9")).problem).toBe("shares-mismatch");
      expect((await check(ctx, "100", null)).problem).toBe("shares-unreadable");
      expect((await check(ctx, "100", "0")).problem).toBeNull();
    } finally {
      vi.stubEnv("POSITION_SOURCE", "");
    }
  });
});

describe("F4 终态但成交数量缺失或矛盾", () => {
  it.each([null, "0", "5"])("FILLED 而 filledQty=%s：订单不了结、预留不动", async (filledQty) => {
    const { ctx, stub } = await setup();
    const id = await order(ctx, "BUY", "10", null);
    stub.detail = { status: "FILLED", filledQty, fee: "0" };
    stub.trades = filledQty === "5" ? [{ executionId: "y1", qty: "5", price: "3" }] : [];
    await expect(resolve(ctx, "trading.recover", id)).resolves.toMatchObject({ status: "accepted" });
  });
});

describe("F6、F7 充值记录", () => {
  it("等额的独立充值不能当成卖出款到账；真到账了才认", async () => {
    const { ctx, stub } = await setup();
    await unsettledSale(ctx);
    stub.deposits = [deposit(ctx.scope, "30")];
    const settle = async (usdc: string) => {
      const evidence = await readEvidence(ctx, balances(usdc));
      return ctx.db((db) => settleArrived(db, ctx, "trading.reconcile", balances(usdc), evidence));
    };
    expect(await settle("130")).toBe(0);
    expect(await settle("160")).toBe(1);
  });

  it("只到了发起人钱包的登记不冲抵差额；子账户充值记录里对得上才认", async () => {
    const { ctx, stub } = await setup();
    await fund(ctx, "owner", "1000");
    await rows(
      ctx,
      `insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, registered_at, status)
       values ($1, 'fixture', '${randomUUID()}', 8453, 500, '0x00000000000000000000000000000000000000c3', '${NOW}', 'confirmed')`,
    );
    expect((await check(ctx, "1100")).problem).toBe("cash-mismatch");
    stub.deposits = [deposit(ctx.scope, "100")];
    expect((await check(ctx, "1100")).problem).toBeNull();
  });
});

describe("F8 手续费记到持有人自己卖出的成交上", () => {
  it("两笔各卖一个人的股，待交割净额 = 毛额 - 手续费", async () => {
    const { ctx, stub } = await setup();
    const follower = randomUUID();
    await ctx.db(async (db) => {
      for (const h of ["owner", follower]) {
        await openHolder(db, ctx.scope, h, "fixture");
        await db.query("update holder_ledger set shares = 1 where scope = $1 and holder = $2", [ctx.scope, h]);
      }
    });
    const id = await order(ctx, "SELL", "2", 1);
    stub.detail = { status: "FILLED", filledQty: "2", fee: "0.5" };
    stub.trades = [{ executionId: "z1", qty: "1", price: "3" }, { executionId: "z2", qty: "1", price: "3" }];
    await expect(resolve(ctx, "trading.recover", id)).resolves.toMatchObject({ status: "filled" });
    const pending = await ctx.db((db) => uncredited(db, ctx.scope));
    expect(pending.reduce((s, x) => s + x.net.toNumber(), 0)).toBe(5.5);
  });
});

describe("F9 空账户先监测、后入金", () => {
  it("首次入金记为期初余额，之后的对账相符", async () => {
    const { ctx, stub } = await setup();
    await expect(runReconcile(ctx)).resolves.toMatchObject({ status: "ok" });
    stub.usdc = "500";
    stub.deposits = [deposit(ctx.scope, "500")];
    await expect(runReconcile(ctx)).resolves.toMatchObject({ status: "ok" });
    await expect(runReconcile(ctx)).resolves.toMatchObject({ status: "ok" });
    expect(await rows(ctx, "select available::numeric(20,2)::text as a from holder_ledger where scope = $1 and holder = 'owner'")).toEqual([{ a: "500.00" }]);
    expect(await pause(ctx)).toBe("none");
  });
});

describe("F10 在途提现", () => {
  it("少掉的钱正好是付款单加提现费：按在途处理并提醒登记；对不上照旧全停", async () => {
    const { ctx, stub } = await setup();
    const follower = randomUUID();
    await fund(ctx, "owner", "1000");
    await fund(ctx, follower, "100");
    await rows(
      ctx,
      `insert into payouts (scope, produced_by, created_at, follower_id, refund_deposit_id, payout_address, chain_id, usdc_contract, amount, status, kind)
       values ($1, 'fixture', '2027-01-04T15:00:00Z', '${follower}', '${randomUUID()}', '0x00000000000000000000000000000000000000c3', 8453, '0x00000000000000000000000000000000000000c4', 99, 'pending', 'refund')`,
    );
    stub.usdc = "1000";
    await expect(runReconcile(ctx)).resolves.toMatchObject({ status: "ok" });
    expect(await rows(ctx, "select 1 as n from notifications where scope = $1 and event_key like 'withdrawal-unregistered:%'")).toHaveLength(1);
    stub.usdc = "950";
    await expect(runReconcile(ctx)).resolves.toMatchObject({ status: "failed", reason: "cash-mismatch" });
    expect(await pause(ctx)).toBe("all");
  });
});
