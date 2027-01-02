import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { createAdapters } from "@/lib/adapters";
import type { TxLookup } from "@/lib/adapters/chain";
import type { ExchangeAdapter } from "@/lib/adapters/exchange";
import type { Deposit, NetworkConfig } from "@/lib/adapters/exchange/parse";
import type { PrivyAdapter } from "@/lib/adapters/privy";
import { MOCK_USERS } from "@/lib/auth/identities";
import type { Queryable } from "@/lib/db/types";
import { redeemTypedData } from "@/lib/follow/eip712";
import { MOCK_PRIVY_APP_ID, MOCK_SIGNERS } from "@/lib/follow/mock-wallet";
import { depositDestinationFor } from "@/lib/policy/deposit";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext, JsonValue } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// PR #90 第一轮审查返修（按类别）的 PGlite Mock 回归：后台任务以 test_worker、网页以 test_web 实跑（行级权限照旧），
// 外部服务全是 Mock——在场景种子之上，链上回执、币安充值与提现设置、Privy 查询按每条用例给定。
let tdb: TestDb;
type Prepare = { prepare?: (db: Queryable) => Promise<void>; readOnly?: boolean };
const recorded: Array<{ sql: string; params: unknown[] }> = [];
const recording = (q: Queryable): Queryable => ({
  query: (sql, params) => {
    recorded.push({ sql, params: params ?? [] });
    return q.query(sql, params);
  },
});
const tx = (role: string, record = false) => async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: Prepare = {}) =>
  tdb.as(role, async (q) => {
    const db = record ? recording(q) : q;
    if (opts.prepare) await opts.prepare(db);
    return fn(db, { slot: null });
  });
vi.mock("@/lib/db/admin", () => ({ withWorkerTransaction: tx("test_worker"), workerConnectionUrl: () => undefined }));
vi.mock("@/lib/db/server", () => ({ withWebTransaction: tx("test_web", true) }));
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, requireFollower: vi.fn(actual.requireFollower) };
});

// 本次操作认证：没带 actionAuth 的 Mock 会话按服务端代做认证器处理（地基修订 8），会话摘要取自这个签名 Cookie。
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (name === "btdr_session" ? { value: "unit-test-session" } : undefined) }) }));
vi.stubEnv("MOCK_SESSION_SECRET", "unit-test-mock-session-secret-0123456789");

const { activeRunDb, readBack, registerRun, runScenario } = await import("@/lib/debug/run");
const session = await import("@/lib/auth/session");
const { followerProjectionTx } = await import("@/lib/contracts/follow");
const { redemptionSettlement: redemptionSettlementOf } = await import("@/lib/ledger/holder-ledger");
const { runPayouts } = await import("./payouts");
const { runCommands, configuredTestUser } = await import("./commands");
const { runRedemptions } = await import("./redemptions");
const { runLock } = await import("./lock");
const { submitClaim, submitRedemption, investView, WebRejected, WEB_LIMITS } = await import("./web");
const { followerPost, jsonBody, sessionAllowed, SESSION_RATE } = await import("./api");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

type Row = Record<string, unknown>;
let seq = 0;
async function play(scenario: string, opts: { variant?: string; data?: Record<string, unknown> } = {}) {
  const scope = `e2e-followr1-${++seq}-${scenario.replace(/^follow-/, "")}`.slice(0, 60);
  await registerRun(scope);
  await runScenario({ scope, scenario, variant: opts.variant, data: opts.data });
  return scope;
}
const w = <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { commit: true, viewer: "system" });
const q = async (sql: string, params: unknown[] = []) => (await w((db) => db.query<Row>(sql, params))).rows;
const refs = async (scope: string) => (await readBack(scope)).refs;

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const at = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();
const NETS: NetworkConfig[] = [{ network: "BASE", depositable: true, contractAddress: null, reason: null, depositDust: null, withdrawMultiple: "0.01", withdrawFee: "1", withdrawEnable: true }];

/** 链上回执里的 USDC 金额照适配器的写法：6 位小数。 */
function txTo(txHash: string, to: string, value: string, blockTime: string, from = addr(0xe9)): TxLookup {
  return { found: true, chainId: 8453, txHash, blockNumber: 60, blockTime, finalized: true, success: true, transfers: [{ logIndex: 0, contract: USDC, from, to, isUsdc: true, value: Number(value).toFixed(6) }] };
}

type Fakes = { txs?: Record<string, TxLookup>; deposits?: Deposit[]; lookupUser?: PrivyAdapter["lookupUser"] };
function ctxFor(scope: string, now: string, fakes: Fakes = {}, data: Record<string, JsonValue> = {}): JobContext {
  const clock = { now: () => new Date(now) };
  const base = createAdapters({ clock, env: { ADAPTER_MODE: "mock" } });
  const exchange: ExchangeAdapter = {
    ...base.exchange,
    withPriority: () => exchange,
    depositConfig: async () => ({ ok: true, value: NETS }),
    balances: async () => ({ ok: true, value: { usdcFree: "100000", usdcLocked: "0", shares: "0", tokens: [] } }),
    depositHistory: async () => ({ ok: true, value: fakes.deposits ?? [] }),
  };
  const chain = { ...base.chain, transferByHash: async (x: { chainId: number; txHash: string }) => ({ ok: true as const, value: fakes.txs?.[x.txHash.toLowerCase()] ?? { found: false as const, chainId: x.chainId, txHash: x.txHash } }) };
  const privy = { ...base.privy, lookupUser: fakes.lookupUser ?? base.privy.lookupUser };
  return {
    scope, cycleId: `repair:${now}`, now: clock.now(), clock, adapters: { ...base, exchange, chain, privy }, rules: loadRules(), db: activeRunDb(scope),
    fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true, scenario: { name: "repair-r1", step: "t", data },
  };
}

async function insertPayout(scope: string, p: { follower: string | null; redemptionId: string; address: string; amount: string; createdAt: string }) {
  const [r] = await q(
    `insert into payouts (scope, produced_by, created_at, version, follower_id, redemption_id, payout_address, chain_id, usdc_contract, amount, status, kind)
     values ($1, 'fixture', $2, 1, $3, $4, $5, 8453, $6, $7, 'pending', 'redemption') returning id::text as id`,
    [scope, p.createdAt, p.follower, p.redemptionId, p.address, USDC, p.amount],
  );
  return String(r?.id);
}
async function proof(scope: string, payoutId: string, txHash: string, submittedAt: string) {
  const [r] = await q(
    `insert into commands (scope, produced_by, kind, target, payload, submitted_at, verify_status, verified_at)
     values ($1, 'fixture', 'payout-proof', $2, $3::jsonb, $4, 'verified', $4) returning id::text as id`,
    [scope, payoutId, JSON.stringify({ payoutId, txHash }), submittedAt],
  );
  return String(r?.id);
}
async function command(scope: string, kind: string, payload: Record<string, unknown>, submittedAt: string) {
  const [r] = await q(
    `insert into commands (scope, produced_by, kind, target, payload, submitted_at, verify_status, verified_at)
     values ($1, 'fixture', $2, $3, $4::jsonb, $5, 'verified', $5) returning id::text as id`,
    [scope, kind, String(payload.claimId ?? payload.payoutId ?? ""), JSON.stringify(payload), submittedAt],
  );
  return String(r?.id);
}
async function settlement(scope: string, follower: string, redemptionId: string, withdrawFee = "1.000000") {
  await q(
    `insert into holder_ledger_moves (scope, produced_by, holder, kind, ref, amount, shares, reason, lock_version) values ($1, 'fixture', $2, 'settle', $3, 0, 0, $4, null)`,
    [scope, follower, `redemption-settlement:${redemptionId}`, `settlement.v1 proceeds=100.000000 principal=100.000000 profit=0.000000 ownerTake=0.000000 withdrawFee=${withdrawFee} payable=99.000000 at=2027-02-01T10:00:00.000Z`],
  );
}
async function ownerCash(scope: string, amount: string) {
  await q("insert into holder_ledger (scope, produced_by, holder, available) values ($1, 'fixture', 'owner', $2) on conflict (scope, holder) do update set available = excluded.available", [scope, amount]);
}
const payout = async (id: string) => (await q("select * from payouts where id = $1", [id]))[0] ?? {};
const cmdRow = async (id: string) => (await q("select exec_status, reason from commands where id = $1", [id]))[0] ?? {};
const verifiedOf = (r: { details?: Record<string, JsonValue> }) => (r.details?.verified ?? {}) as Record<string, string>;

async function sessionFor(scope: string, userId: string = MOCK_USERS.follower) {
  const follower = await session.withViewer({ kind: "system" }, (db) => session.findFollower(db, scope, userId), { readOnly: true });
  if (!follower) throw new Error("场景里没有这位跟投人");
  return { viewer: { userId, scope, via: "mock" as const, debug: false }, role: "follower" as const, follower };
}
async function outcome(p: Promise<unknown>): Promise<{ status: number; reason: string }> {
  try {
    await p;
    return { status: 201, reason: "" };
  } catch (error) {
    if (error instanceof WebRejected) return { status: error.status, reason: error.reason };
    throw error;
  }
}
const claimBody = { chainId: 8453, amount: "100.00", payoutAddress: addr(0xc3) };

describe("第 1 类：钱的事务一致性", () => {
  it("F2 账本拒绝过账时整笔回滚：付款单、交易编号、指令都不动，留一条简短原因，修好后下一轮照常核销", async () => {
    const scope = await play("follow-payout-verify");
    const fa = (await refs(scope))["@follower-a"] as string;
    const t0 = "2027-02-02T12:00:00.000Z";
    const redemption = randomUUID();
    const sheet = await insertPayout(scope, { follower: fa, redemptionId: redemption, address: addr(0xd1), amount: "50.00", createdAt: at(t0, -120) });
    const cmd = await proof(scope, sheet, hash(0xa1), at(t0, -30));
    const ctx = ctxFor(scope, t0, { txs: { [hash(0xa1)]: txTo(hash(0xa1), addr(0xd1), "50", at(t0, -60)) } });
    // 这笔赎回还没有结算记录：payOutForPayoutSheet 拒绝（取不到提现费快照）。
    expect(verifiedOf(await runPayouts(ctx))[cmd]).toBe("retry:ledger-payout-mismatch");
    expect(await payout(sheet)).toMatchObject({ status: "pending", tx_hash: null });
    expect(await cmdRow(cmd)).toMatchObject({ exec_status: "pending" });
    expect(await q("select 1 from holder_ledger_moves where scope = $1 and ref like $2", [scope, `payout:${sheet}:%`])).toEqual([]);
    const notes = await q("select params from notifications where scope = $1 and event_key like 'payout-ledger-rejected:%'", [scope]);
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes[0]?.params)).toContain("ledger-payout-mismatch");
    await settlement(scope, fa, redemption);
    expect(verifiedOf(await runPayouts(ctx))[cmd]).toBe("paid");
    expect(await payout(sheet)).toMatchObject({ status: "paid", tx_hash: hash(0xa1) });
    expect(await cmdRow(cmd)).toMatchObject({ exec_status: "done" });
  });

  it("F5 连续少付：补付单按版本往上编，按付款单链的剩余欠款判断完结，补付幂等入账", async () => {
    const scope = await play("follow-payout-verify");
    const fa = (await refs(scope))["@follower-a"] as string;
    await ownerCash(scope, "10");
    const t0 = "2027-02-02T12:00:00.000Z";
    const [red] = await q(
      "insert into redemptions (scope, produced_by, follower_id, trigger_kind, submitted_at, verify_status, exec_status) values ($1, 'fixture', $2, 'expiry', $3, 'verified', 'payable') returning id::text as id",
      [scope, fa, at(t0, -300)],
    );
    const rid = String(red?.id);
    await settlement(scope, fa, rid);
    const sheet = await insertPayout(scope, { follower: fa, redemptionId: rid, address: addr(0xd2), amount: "100.00", createdAt: at(t0, -120) });
    const txs: Record<string, TxLookup> = {
      [hash(0xb1)]: txTo(hash(0xb1), addr(0xd2), "99", at(t0, -60)),
      [hash(0xb2)]: txTo(hash(0xb2), addr(0xd2), "0.4", at(t0, 60)),
      [hash(0xb3)]: txTo(hash(0xb3), addr(0xd2), "0.6", at(t0, 180)),
    };
    const topups = async () => (await q("select id::text as id, version, amount::text as amount, status, previous_id::text as previous_id from payouts where scope = $1 and kind = 'topup' and redemption_id = $2 order by version", [scope, rid]));
    const redStatus = async () => (await q("select exec_status from redemptions where id = $1", [rid]))[0]?.exec_status;
    await proof(scope, sheet, hash(0xb1), at(t0, -30));
    await runPayouts(ctxFor(scope, t0, { txs }));
    expect(await payout(sheet)).toMatchObject({ status: "mismatch", mismatch_reason: "short" });
    const first = await topups();
    expect(first.map((t) => [t.version, Number(t.amount), t.previous_id])).toEqual([[1, 1, sheet]]);
    expect(await redStatus()).toBe("payable");
    await proof(scope, String(first[0]?.id), hash(0xb2), at(t0, 90));
    expect(Object.values(verifiedOf(await runPayouts(ctxFor(scope, at(t0, 120), { txs }))))).toContain("mismatch:short");
    const second = await topups();
    expect(second.map((t) => [t.version, Number(t.amount), t.status])).toEqual([[1, 1, "mismatch"], [2, 0.6, "pending"]]);
    expect(await redStatus()).toBe("payable");
    await proof(scope, String(second[1]?.id), hash(0xb3), at(t0, 200));
    const late = ctxFor(scope, at(t0, 240), { txs });
    await runPayouts(late);
    expect((await topups()).map((t) => t.status)).toEqual(["mismatch", "paid"]);
    expect(await redStatus()).toBe("paid");
    const moves = async () => (await q("select holder, amount::text as amount from holder_ledger_moves where scope = $1 and kind = 'pay_out' and (ref like $2 or ref like $3 or ref like $4) order by holder, amount", [scope, `%${sheet}%`, `%${first[0]?.id}%`, `%${second[1]?.id}%`]));
    const posted = await moves();
    // 跟投人：原单 99 + 提现费快照 1、补付 0.4、补付 0.6；发起人：两张补付各自的实际提现费 1。
    expect(posted.filter((m) => m.holder === fa).map((m) => Number(m.amount)).sort((a, b) => a - b)).toEqual([0.4, 0.6, 100]);
    expect(posted.filter((m) => m.holder === "owner").map((m) => Number(m.amount))).toEqual([1, 1]);
    await runPayouts(late);
    expect(await moves()).toEqual(posted);
  });

  it("F6 未核销的 mismatch 接受新的已核验凭证，旧的核对结果留在通知里", async () => {
    const scope = await play("follow-payout-verify");
    const fa = (await refs(scope))["@follower-a"] as string;
    const t0 = "2027-02-02T12:00:00.000Z";
    const rid = randomUUID();
    await settlement(scope, fa, rid);
    const sheet = await insertPayout(scope, { follower: fa, redemptionId: rid, address: addr(0xd3), amount: "30.00", createdAt: at(t0, -120) });
    const txs = { [hash(0xc1)]: txTo(hash(0xc1), addr(0xd4), "30", at(t0, -60)), [hash(0xc2)]: txTo(hash(0xc2), addr(0xd3), "30", at(t0, -50)) };
    const wrong = await proof(scope, sheet, hash(0xc1), at(t0, -40));
    await runPayouts(ctxFor(scope, t0, { txs }));
    expect(await payout(sheet)).toMatchObject({ status: "mismatch", mismatch_reason: "wrong-address", tx_hash: null });
    const right = await proof(scope, sheet, hash(0xc2), at(t0, -20));
    expect(verifiedOf(await runPayouts(ctxFor(scope, t0, { txs })))[right]).toBe("paid");
    expect(await payout(sheet)).toMatchObject({ status: "paid", tx_hash: hash(0xc2), mismatch_reason: null });
    const notes = await q("select event_key, params from notifications where scope = $1 and template = 'payout-result' and event_key like $2", [scope, `payout-result:${sheet}:%`]);
    expect(notes.find((n) => String(n.event_key).endsWith(wrong))?.params).toMatchObject({ verdict: "mismatch", reason: "wrong-address" });
    expect(notes.find((n) => String(n.event_key).endsWith(right))?.params).toMatchObject({ verdict: "paid", previous: "mismatch:wrong-address" });
  });

  it("F7 转入子账户只给已认领链上转账的登记入账，入账事务里核对累计不超过认领金额", async () => {
    const scope = await play("follow-moved-in");
    const r = await refs(scope);
    const fa = r["@follower-a"] as string;
    const t0 = "2027-02-01T18:00:00.000Z";
    const dep = (id: string, amount: string, txId: string): Deposit => ({ id, amount, coin: "USDC", network: "BASE", txId, address: addr(0xb2), status: 1, verdict: "credit", reason: null });
    const [noTx] = await q(
      `insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, registered_at, status, reason)
       values ($1, 'fixture', $2, 8453, 100, $3, $4, 'pending_review', 'no-transfer') returning id::text as id`,
      [scope, fa, addr(0xc3), at(t0, -300)],
    );
    const [partial] = await q(
      `insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, registered_at, tx_hash, block_time, status, reason)
       values ($1, 'fixture', $2, 8453, 100, $3, $4, $5, $6, 'pending_review', 'deposit-pending') returning id::text as id`,
      [scope, fa, addr(0xc3), at(t0, -300), hash(0xe7), at(t0, -290)],
    );
    await q("insert into follow_deposits (scope, produced_by, claim_id, follower_id, binance_deposit_id, credited_amount, credited_at, status) values ($1, 'fixture', $2, $3, 'dep_0300', 60, $4, 'credited')", [scope, partial?.id, fa, at(t0, -200)]);
    const c1 = await command(scope, "moved-in", { claimId: noTx?.id, binanceTxId: hash(0xd201) }, at(t0, -10));
    const c2 = await command(scope, "moved-in", { claimId: partial?.id, binanceTxId: hash(0xd301) }, at(t0, -5));
    const res = await runCommands(ctxFor(scope, t0, { deposits: [dep("dep_0201", "100", hash(0xd201)), dep("dep_0301", "50", hash(0xd301))] }));
    const out = (res.details?.commands ?? {}) as Record<string, string>;
    expect(out[c1]).toBe("failed:claim-not-claimed");
    expect(out[c2]).toBe("failed:exceeds-claim-amount");
    expect(await q("select binance_deposit_id from follow_deposits where scope = $1 and binance_deposit_id in ('dep_0201', 'dep_0301')", [scope])).toEqual([]);
    expect(await q("select 1 from holder_ledger_moves where scope = $1 and ref in ('deposit:dep_0201', 'deposit:dep_0301')", [scope])).toEqual([]);
  });

  it("F4 没冻结就赎回：按已核实的充值定本金、能结算；这笔款之后不进快照也不退款", async () => {
    const scope = await play("follow-moved-in");
    const r = await refs(scope);
    const fa = r["@follower-a"] as string;
    const claimA = r["@claim-a"] as string;
    const t0 = "2027-02-01T18:00:00.000Z";
    const [red] = await q("insert into redemptions (scope, produced_by, follower_id, trigger_kind, submitted_at, verify_status, exec_status) values ($1, 'fixture', $2, 'expiry', $3, 'verified', 'pending') returning id::text as id", [scope, fa, at(t0, -5)]);
    const rid = String(red?.id);
    await runRedemptions(ctxFor(scope, t0));
    await runRedemptions(ctxFor(scope, at(t0, 10)));
    const s = await w((db) => redemptionSettlementOf(db, scope, rid));
    expect(s).toMatchObject({ status: "settled", principal: "499.500000", proceeds: "499.500000", payable: "498.500000" });
    expect((await q("select reason from follow_deposits where scope = $1 and claim_id = $2", [scope, claimA]))[0]?.reason).toBe(`redeemed:${rid}`);
    // 截止在这笔款的区块时间之后（本来会算进快照），到期冻结：快照只有发起人，也不生成退款单。
    await q("update follow_locks set state = 'closed', closed_at = $2 where scope = $1 and is_current", [scope, "2027-02-01T15:00:00.000Z"]);
    await runLock(ctxFor(scope, "2027-02-04T16:00:00.000Z"));
    const lock = (await q("select state, shares from follow_locks where scope = $1 and is_current", [scope]))[0];
    expect(lock?.state).toBe("frozen");
    expect((lock?.shares as Array<{ holder: string }>).map((x) => x.holder)).toEqual(["owner"]);
    expect(await q("select 1 from payouts where scope = $1 and kind = 'refund'", [scope])).toEqual([]);
  });

  it("F4 先退款后赎回：退款的钱不算赎回所得，同一笔款只走退款；页面只在退款单核销后写已付（F15）", async () => {
    const scope = await play("follow-moved-in");
    const r = await refs(scope);
    const fa = r["@follower-a"] as string;
    const claimA = r["@claim-a"] as string;
    // 截止在这笔款的区块时间之前：迟到款，冻结后生成退款单、转为应付。
    await q("update follow_locks set state = 'closed', closed_at = $2 where scope = $1 and is_current", [scope, "2027-02-01T12:00:00.000Z"]);
    await runLock(ctxFor(scope, "2027-02-04T16:00:00.000Z"));
    const refunds = await q("select id::text as id, amount::text as amount, status from payouts where scope = $1 and kind = 'refund' and refund_claim_id = $2", [scope, claimA]);
    expect(refunds.map((x) => Number(x.amount))).toEqual([499.5]);
    const [red] = await q("insert into redemptions (scope, produced_by, follower_id, trigger_kind, submitted_at, verify_status, exec_status) values ($1, 'fixture', $2, 'expiry', $3, 'verified', 'pending') returning id::text as id", [scope, fa, "2027-02-04T16:05:00.000Z"]);
    const rid = String(red?.id);
    await runRedemptions(ctxFor(scope, "2027-02-04T16:10:00.000Z"));
    await runRedemptions(ctxFor(scope, "2027-02-04T16:20:00.000Z"));
    expect(await w((db) => redemptionSettlementOf(db, scope, rid))).toMatchObject({ status: "unsettled" });
    expect((await q("select exec_status, reason from redemptions where id = $1", [rid]))[0]).toMatchObject({ exec_status: "done", reason: "nothing-to-redeem" });
    expect(await q("select 1 from payouts where scope = $1 and kind = 'redemption'", [scope])).toEqual([]);
    expect(Number((await q("select payable from holder_ledger where scope = $1 and holder = $2", [scope, fa]))[0]?.payable)).toBe(499.5);

    const f = await sessionFor(scope);
    const page = async () => investView(f, await session.withViewer({ kind: "system" }, (db) => followerProjectionTx(db, scope, f.follower.id), { readOnly: true }));
    const before = (await page()).claims.find((c) => c.id === claimA);
    expect(before?.status).toBe("refunded");
    expect(before?.refund).toMatchObject({ done: false });
    expect(before?.refund?.payouts[0]).toMatchObject({ status: "pending", txHash: null });
    await q("update payouts set status = 'paid', tx_hash = $2 where id = $1", [refunds[0]?.id, hash(0xf9)]);
    const after = await page();
    expect(after.claims.find((c) => c.id === claimA)?.refund).toMatchObject({ done: true, payouts: [{ status: "paid", txHash: hash(0xf9) }] });
    expect(after.redemption).toMatchObject({ id: rid, execStatus: "done", open: false });
  });

  it("F1 赎回与一次性编号的时刻都在 SQL 里取同一事务的数据库时钟，不把 Date 写回去", async () => {
    const scope = await play("follow-redeem");
    const f = await sessionFor(scope);
    const key = MOCK_SIGNERS[MOCK_USERS.follower];
    if (!key) throw new Error("no key");
    const account = privateKeyToAccount(key.privateKey);
    const message = { appId: MOCK_PRIVY_APP_ID, signer: account.address as string, nonce: "nonce-r1-clock-0001", signedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
    recorded.length = 0;
    expect(await outcome(submitRedemption(f, { chainId: 8453, message, signature: await account.signTypedData(redeemTypedData(8453, message)) }))).toEqual({ status: 201, reason: "" });
    const nonceSql = recorded.find((x) => x.sql.includes("insert into redeem_nonces"));
    const redemptionSql = recorded.find((x) => x.sql.includes("insert into redemptions"));
    expect(nonceSql?.sql).toContain("coalesce($5::timestamptz, now())");
    expect(nonceSql?.params[4]).toBeNull();
    expect(redemptionSql?.sql).toContain("coalesce($10::timestamptz, now())");
    expect(redemptionSql?.params[9]).toBeNull();
    const [same] = await q("select r.submitted_at = n.used_at as same from redemptions r join redeem_nonces n on n.scope = r.scope and n.nonce = r.nonce where r.scope = $1", [scope]);
    expect(same?.same).toBe(true);
  });
});

describe("第 2 类：状态前置条件", () => {
  it("F3 没有锁定记录时不收登记；runner 幂等建首条开放锁后才开放", async () => {
    const scope = await play("follow-claim");
    await q("delete from follow_locks where scope = $1", [scope]);
    const f = await sessionFor(scope);
    expect(await outcome(submitClaim(f, claimBody))).toEqual({ status: 409, reason: "lock-missing" });
    const ctx = ctxFor(scope, "2027-02-03T15:00:00.000Z");
    expect((await runLock(ctx)).details).toMatchObject({ created: true, state: "open" });
    await runLock(ctx);
    expect((await q("select version, state, is_current from follow_locks where scope = $1", [scope]))).toEqual([{ version: 1, state: "open", is_current: true }]);
    expect((await outcome(submitClaim(f, claimBody))).status).toBe(201);
  });

  it("F10 runner 按配置同步唯一的测试标记，并清掉配置换人后残留的标记", async () => {
    const candidate = "did:privy:candidate0000000000000000";
    const scope = await play("follow-approve", { data: { followTestPrivyUserId: candidate } });
    const flags = async () => Object.fromEntries((await q("select privy_user_id, test_account from followers where scope = $1", [scope])).map((x) => [x.privy_user_id, x.test_account]));
    expect(await flags()).toEqual({ [candidate]: true });
    const other = "did:privy:othertest0000000000000000";
    await q("insert into followers (scope, produced_by, privy_user_id, signer_address, email, approved_at, status, test_account) values ($1, 'fixture', $2, $3, 'o@example.com', now(), 'approved', true)", [scope, other, addr(0xd9)]);
    await runCommands(ctxFor(scope, "2027-02-01T17:00:00.000Z", {}, { followTestPrivyUserId: candidate }));
    expect(await flags()).toEqual({ [candidate]: true, [other]: false });
    await runCommands(ctxFor(scope, "2027-02-01T17:10:00.000Z", {}, { followTestPrivyUserId: other }));
    expect(await flags()).toEqual({ [candidate]: false, [other]: true });
    await runCommands(ctxFor(scope, "2027-02-01T17:20:00.000Z", {}, { followTestPrivyUserId: "" }));
    expect(await flags()).toEqual({ [candidate]: false, [other]: false });
    expect(configuredTestUser({ scope: "live", scenario: null }, { FOLLOW_TEST_PRIVY_USER_ID: candidate })).toBe(candidate);
    expect(configuredTestUser({ scope: "live", scenario: null }, {})).toBeNull();
    expect(configuredTestUser({ scope, scenario: { name: "x", step: "y", data: {} } })).toBeUndefined();
  });
});

describe("第 3 类：网页接口与显示", () => {
  it("F13 登记按会话数未完成条数与 10 分钟内的写入次数", async () => {
    const scope = await play("follow-claim");
    const f = await sessionFor(scope);
    for (let i = 0; i < WEB_LIMITS.openClaims; i++) expect((await outcome(submitClaim(f, claimBody))).status).toBe(201);
    expect(await outcome(submitClaim(f, claimBody))).toEqual({ status: 409, reason: "too-many-open-claims" });
    await q("update follow_claims set status = 'confirmed' where scope = $1", [scope]);
    for (let i = WEB_LIMITS.openClaims; i < WEB_LIMITS.writesPer10Min; i++) expect((await outcome(submitClaim(f, claimBody))).status).toBe(201);
    await q("update follow_claims set status = 'confirmed' where scope = $1", [scope]);
    expect(await outcome(submitClaim(f, claimBody))).toEqual({ status: 429, reason: "rate-limited" });
    expect(await q("select 1 from follow_claims where scope = $1", [scope])).toHaveLength(WEB_LIMITS.writesPer10Min);
  });

  it("F13 正文在解析前限大小，会话限流按窗口放行", async () => {
    const big = new Request("http://localhost/api/follow/claims", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(9000) }) });
    const tooBig = await jsonBody(big);
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) {
      expect(tooBig.response.status).toBe(413);
      expect(await tooBig.response.json()).toEqual({ reason: "body-too-large" });
    }
    const declared = await jsonBody(new Request("http://localhost/x", { method: "POST", headers: { "content-type": "application/json", "content-length": "999999" }, body: "{}" }));
    expect(declared.ok ? 0 : declared.response.status).toBe(413);
    expect(await jsonBody(new Request("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(claimBody) }))).toEqual({ ok: true, body: claimBody });
    const t = 1_000_000;
    for (let i = 0; i < SESSION_RATE.max; i++) expect(sessionAllowed("s:rate", t + i)).toBe(true);
    expect(sessionAllowed("s:rate", t + SESSION_RATE.max)).toBe(false);
    expect(sessionAllowed("s:rate", t + SESSION_RATE.windowMs + SESSION_RATE.max)).toBe(true);
  });

  it("F14 401、403 按接线契约返回 reason；已清理的范围先于解析正文回 409", async () => {
    const req = (body: string) => new Request("http://localhost/api/follow/claims", { method: "POST", headers: { "content-type": "application/json" }, body });
    const handle = vi.fn(async () => ({}));
    vi.mocked(session.requireFollower).mockResolvedValueOnce({ ok: false, status: 401 });
    const r401 = await followerPost(req("{}"), handle);
    expect([r401.status, await r401.json()]).toEqual([401, { reason: "unauthenticated" }]);
    vi.mocked(session.requireFollower).mockResolvedValueOnce({ ok: false, status: 403 });
    const r403 = await followerPost(req("{}"), handle);
    expect([r403.status, await r403.json()]).toEqual([403, { reason: "not-approved" }]);
    const scope = await play("follow-claim");
    const f = await sessionFor(scope);
    await q("update e2e_runs set status = 'cleaned' where scope = $1", [scope]);
    vi.mocked(session.requireFollower).mockResolvedValueOnce({ ok: true, value: f });
    const closed = await followerPost(req("{not json"), handle);
    expect([closed.status, await closed.json()]).toEqual([409, { reason: "run-not-active" }]);
    expect(handle).not.toHaveBeenCalled();
  });
});

// PR #90 第二轮审查返修（r2 F1–F7）。
describe("第二轮审查返修", () => {
  const cutoff = "2027-02-01T15:00:00.000Z";
  const freeze = "2027-02-04T16:00:00.000Z";
  const closeLock = (scope: string) => q("update follow_locks set state = 'closed', closed_at = $2 where scope = $1 and is_current", [scope, cutoff]);
  async function claim(scope: string, follower: string, opts: { status?: string; amount?: string; txHash?: string | null; blockTime?: string | null } = {}) {
    const [c] = await q(
      `insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, registered_at, status, tx_hash, block_time)
       values ($1, 'fixture', $2, 8453, $3, $4, '2027-02-01T13:50:00Z', $5, $6, $7) returning id::text as id`,
      [scope, follower, opts.amount ?? "250", addr(0xc8), opts.status ?? "confirmed", opts.txHash === undefined ? hash(0x7001) : opts.txHash, opts.blockTime === undefined ? "2027-02-01T14:00:00.000Z" : opts.blockTime],
    );
    return String(c?.id);
  }
  const refundsOf = (scope: string, claimId: string) => q("select id::text as id, follower_id::text as follower_id, refund_deposit_id, amount::text as amount, status from payouts where scope = $1 and kind = 'refund' and refund_claim_id = $2", [scope, claimId]);
  const ledgerRows = (scope: string, holder: string) => q("select available::text as available, payable::text as payable, paid_out::text as paid_out from holder_ledger where scope = $1 and holder = $2", [scope, holder]);

  it("F1 首个买入决策早于任何锁定记录：建首条锁时直接已截止，截止时间取决策写入时间，登记拒收", async () => {
    const scope = await play("follow-claim");
    await q("delete from follow_locks where scope = $1", [scope]);
    await q("delete from decisions where scope = $1", [scope]);
    const decidedAt = "2027-02-02T01:30:00.000Z";
    const [d] = await q(
      `insert into decisions (scope, produced_by, created_at, decision_date, rule_version, results, condition_states, conclusion, tier, tranche)
       values ($1, 'fixture', $2, '2027-02-01', 'v1', '{}'::jsonb, '[]'::jsonb, 'buy', 'scout-1', 1) returning id::text as id`,
      [scope, decidedAt],
    );
    const ctx = ctxFor(scope, "2027-02-03T15:00:00.000Z");
    expect((await runLock(ctx)).details).toMatchObject({ created: true, state: "closed" });
    const lock = (await q("select state, closed_at, decision_id::text as decision_id from follow_locks where scope = $1 and is_current", [scope]))[0];
    expect(lock).toMatchObject({ state: "closed", decision_id: d?.id });
    expect(new Date(String(lock?.closed_at)).toISOString()).toBe(decidedAt);
    expect(await outcome(submitClaim(await sessionFor(scope), claimBody))).toEqual({ status: 409, reason: "lock-closed" });
  });

  it("F2 没转进子账户的退款核销不动跟投人账本", async () => {
    const scope = await play("follow-moved-in");
    const fb = (await refs(scope))["@follower-b"] as string;
    const c = await claim(scope, fb);
    await closeLock(scope);
    await runLock(ctxFor(scope, freeze));
    const [sheet] = await refundsOf(scope, c);
    expect(sheet).toMatchObject({ follower_id: fb, refund_deposit_id: null });
    const before = await ledgerRows(scope, fb);
    const txs = { [hash(0x7002)]: txTo(hash(0x7002), addr(0xc8), "250", "2027-02-04T17:00:00.000Z") };
    await proof(scope, String(sheet?.id), hash(0x7002), "2027-02-04T17:10:00.000Z");
    await runPayouts(ctxFor(scope, "2027-02-04T17:20:00.000Z", { txs }));
    expect(await payout(String(sheet?.id))).toMatchObject({ status: "paid", tx_hash: hash(0x7002) });
    expect(await ledgerRows(scope, fb)).toEqual(before);
  });

  it("F3 入账核对没通过、改为待核实的已认领款：期限内接着等，期满生成退款单", async () => {
    const scope = await play("follow-moved-in");
    const fb = (await refs(scope))["@follower-b"] as string;
    const c = await claim(scope, fb, { status: "pending_review" });
    await closeLock(scope);
    expect(await runLock(ctxFor(scope, "2027-02-01T20:00:00.000Z"))).toMatchObject({ status: "skipped", reason: "waiting-move-in" });
    await runLock(ctxFor(scope, freeze));
    expect((await refundsOf(scope, c)).map((x) => Number(x.amount))).toEqual([250]);
  });

  it("F5 冻结前结束跟投：还没转入的款照样退，已转入的不走退款，核对不到的转入不入账", async () => {
    const scope = await play("follow-moved-in");
    const r = await refs(scope);
    const fb = r["@follower-b"] as string;
    const c = await claim(scope, fb);
    await q("update follow_locks set state = 'ended' where scope = $1 and is_current", [scope]);
    const moveIn = await command(scope, "moved-in", { claimId: c, binanceTxId: "anything" }, "2027-02-02T10:00:00.000Z");
    const ctx = ctxFor(scope, "2027-02-02T11:00:00.000Z");
    const idle = await claim(scope, fb, { amount: "60", txHash: hash(0x7301) });
    await runCommands(ctx);
    expect(await cmdRow(moveIn)).toMatchObject({ exec_status: "failed", reason: "deposit-not-found" });
    await runLock(ctx);
    // 发起人说转了、币安查不到：钱的位置未定（第四轮 F1），不按登记金额开单；没人说转过的照样退。
    expect(await refundsOf(scope, c)).toEqual([]);
    expect((await refundsOf(scope, idle)).map((x) => Number(x.amount))).toEqual([60]);
    expect(await refundsOf(scope, r["@claim-a"] as string)).toEqual([]);
  });

  const incomingOf = (rows: ReadonlyArray<readonly [string, string]>) => async (x: { chainId: number }) => ({
    ok: true as const,
    value: { transfers: x.chainId === 8453 ? rows.map(([h, v]) => ({ txHash: h, blockNumber: 60, blockTime: "2027-02-01T14:00:00.000Z", value: Number(v).toFixed(6), finalized: true })) : [], windowFinalized: true, fromBlock: 1, toBlock: 2 },
  });
  const unclaimedNotices = (scope: string) => q("select params->>'txHash' as tx, params->>'amount' as amount from notifications where scope = $1 and params->>'source' = 'unclaimed' order by 1", [scope]);

  it("没有登记认领的来款：不开退款单、不动账本，只记任务记录并每笔通知一次；认领过的、还在查找的不报", async () => {
    const scope = await play("follow-moved-in");
    const fb = (await refs(scope))["@follower-b"] as string;
    await claim(scope, fb, { txHash: hash(0x7101) });
    await claim(scope, fb, { status: "searching", amount: "33", txHash: null, blockTime: null });
    // 候选为空的"待核实"登记（审查 r3 F3）：同额来款照样通知，不再被它永久挡住。
    await claim(scope, fb, { status: "pending_review", amount: "77", txHash: null, blockTime: null });
    await q("update followers set approved_at = '2027-01-01T00:00:00Z' where scope = $1", [scope]);
    await closeLock(scope);
    const ctx = ctxFor(scope, freeze);
    ctx.adapters.chain.usdcTransfersTo = incomingOf([[hash(0x7101), "250"], [hash(0x7102), "33"], [hash(0x7103), "77"]]);
    await runLock(ctx);
    const ledger = await q("select holder, available::text, payable::text from holder_ledger where scope = $1 order by holder", [scope]);
    const again = await runLock(ctx);
    expect(again.details).toMatchObject({ unclaimed: { [`tx:8453:${hash(0x7103)}`]: "77.000000" } });
    expect(await unclaimedNotices(scope)).toEqual([{ tx: hash(0x7103), amount: "77.00" }]);
    expect(await q("select 1 from payouts where scope = $1 and follower_id is null", [scope])).toEqual([]);
    expect(await q("select holder, available::text, payable::text from holder_ledger where scope = $1 order by holder", [scope])).toEqual(ledger);
  });

  it("冻结前结束跟投：来款扫描的终点固定在结束后 30 天，不随每轮时间后移", async () => {
    const scope = await play("follow-moved-in");
    await q("update followers set approved_at = '2027-01-01T00:00:00Z' where scope = $1", [scope]);
    await command(scope, "end-follow", {}, "2027-02-01T12:00:00.000Z");
    await runRedemptions(ctxFor(scope, "2027-02-01T13:00:00.000Z"));
    const ctx = ctxFor(scope, "2027-06-01T00:00:00.000Z");
    const ends: string[] = [];
    ctx.adapters.chain.usdcTransfersTo = async (x) => {
      ends.push(x.windowEnd);
      return incomingOf([])(x);
    };
    await runLock(ctx);
    expect(new Set(ends)).toEqual(new Set(["2027-03-03T13:00:00.000Z"]));
  });

  it("结束跟投后才核对到的转入：按到账金额入账并开退款单，指令没执行前锁定任务不按登记金额开单", async () => {
    const scope = await play("follow-moved-in");
    const fb = (await refs(scope))["@follower-b"] as string;
    const c = await claim(scope, fb);
    await q("update follow_locks set state = 'ended' where scope = $1 and is_current", [scope]);
    const dep: Deposit = { id: "dep_end", amount: "249.5", coin: "USDC", network: "BASE", txId: "0xmoved", address: depositDestinationFor(scope, 8453)?.address ?? null, status: 1, verdict: "credit", reason: null };
    const moveIn = await command(scope, "moved-in", { claimId: c, binanceTxId: dep.txId }, "2027-02-02T10:00:00.000Z");
    const ctx = ctxFor(scope, "2027-02-02T11:00:00.000Z", { deposits: [dep] });
    await runLock(ctx);
    expect(await refundsOf(scope, c)).toEqual([]);
    await runCommands(ctx);
    expect(await cmdRow(moveIn)).toMatchObject({ exec_status: "done" });
    await runLock(ctx);
    const sheets = await refundsOf(scope, c);
    expect(sheets.map((x) => Number(x.amount))).toEqual([249.5]);
    expect(sheets[0]?.refund_deposit_id).not.toBeNull();
    const [row] = await ledgerRows(scope, fb);
    expect([Number(row?.available), Number(row?.payable)]).toEqual([0, 249.5]);
    expect((await q("select status from follow_claims where id = $1", [c]))[0]).toMatchObject({ status: "refunded" });
  });

  it("结束跟投后转入核对没通过、钱的位置未定：保留原状，不开退款单", async () => {
    const scope = await play("follow-moved-in");
    const fb = (await refs(scope))["@follower-b"] as string;
    const c = await claim(scope, fb);
    await q("update follow_locks set state = 'ended' where scope = $1 and is_current", [scope]);
    const dep: Deposit = { id: "dep_wait", amount: "249.5", coin: "USDC", network: "BASE", txId: "0xwaiting", address: depositDestinationFor(scope, 8453)?.address ?? null, status: 0, verdict: "wait", reason: "pending" };
    await command(scope, "moved-in", { claimId: c, binanceTxId: dep.txId }, "2027-02-02T10:00:00.000Z");
    const ctx = ctxFor(scope, "2027-02-02T11:00:00.000Z", { deposits: [dep] });
    await runCommands(ctx);
    await runLock(ctx);
    expect(await refundsOf(scope, c)).toEqual([]);
    expect((await q("select status from follow_claims where id = $1", [c]))[0]).toMatchObject({ status: "confirmed" });
  });

  it("买单还占着预留时赎回不结算：成交和释放落定后才转应付", async () => {
    const scope = await play("follow-moved-in");
    const fa = (await refs(scope))["@follower-a"] as string;
    await q("update holder_ledger set available = 0, reserved = 100, shares = 0 where scope = $1 and holder = $2", [scope, fa]);
    const t0 = "2027-02-01T18:00:00.000Z";
    const [red] = await q("insert into redemptions (scope, produced_by, follower_id, trigger_kind, submitted_at, verify_status, exec_status) values ($1, 'fixture', $2, 'expiry', $3, 'verified', 'pending') returning id::text as id", [scope, fa, at(t0, -5)]);
    const state = async () => (await q("select exec_status from redemptions where id = $1", [red?.id]))[0]?.exec_status;
    await runRedemptions(ctxFor(scope, t0));
    expect(await state()).toBe("selling");
    await runRedemptions(ctxFor(scope, at(t0, 10)));
    expect(await state()).toBe("selling");
    // 订单撤销，预留回到可用。
    await q("update holder_ledger set available = 100, reserved = 0 where scope = $1 and holder = $2", [scope, fa]);
    await runRedemptions(ctxFor(scope, at(t0, 20)));
    expect(await state()).toBe("payable");
    const [row] = await ledgerRows(scope, fa);
    expect([Number(row?.available), Number(row?.payable)]).toEqual([0, 100]);
  });

  it("F6 等待链上核对后确定交易失败：付款单回到待付，可以改交凭证", async () => {
    const scope = await play("follow-moved-in");
    const fb = (await refs(scope))["@follower-b"] as string;
    const c = await claim(scope, fb);
    await closeLock(scope);
    await runLock(ctxFor(scope, freeze));
    const id = String((await refundsOf(scope, c))[0]?.id);
    const h = hash(0x7201);
    const good = txTo(h, addr(0xc8), "250", "2027-02-04T17:00:00.000Z") as Extract<TxLookup, { found: true }>;
    const cmd = await proof(scope, id, h, "2027-02-04T17:10:00.000Z");
    await runPayouts(ctxFor(scope, "2027-02-04T17:20:00.000Z", { txs: { [h]: { ...good, finalized: false } } }));
    expect(await payout(id)).toMatchObject({ status: "awaiting_chain" });
    await runPayouts(ctxFor(scope, "2027-02-04T17:30:00.000Z", { txs: { [h]: { ...good, success: false } } }));
    expect(await payout(id)).toMatchObject({ status: "pending", tx_hash: null });
    expect(await cmdRow(cmd)).toMatchObject({ exec_status: "failed", reason: "tx-failed" });
  });

  it("F7 提现费吃掉全部所得、应付为零：赎回结束、不生成付款单", async () => {
    const scope = await play("follow-moved-in");
    const fa = (await refs(scope))["@follower-a"] as string;
    const t0 = "2027-02-01T18:00:00.000Z";
    const [red] = await q("insert into redemptions (scope, produced_by, follower_id, trigger_kind, submitted_at, verify_status, exec_status) values ($1, 'fixture', $2, 'expiry', $3, 'verified', 'pending') returning id::text as id", [scope, fa, at(t0, -5)]);
    const ctx = (now: string) => {
      const c = ctxFor(scope, now);
      c.adapters.exchange.withPriority("deposit").depositConfig = async () => ({ ok: true, value: NETS.map((n) => ({ ...n, withdrawFee: "1000" })) });
      return c;
    };
    await runRedemptions(ctx(t0));
    await runRedemptions(ctx(at(t0, 10)));
    expect((await q("select exec_status, reason from redemptions where id = $1", [red?.id]))[0]).toMatchObject({ exec_status: "done", reason: "nothing-to-pay" });
    await runPayouts(ctx(at(t0, 20)));
    expect(await q("select 1 from payouts where scope = $1 and redemption_id = $2", [scope, red?.id])).toEqual([]);
  });
});
