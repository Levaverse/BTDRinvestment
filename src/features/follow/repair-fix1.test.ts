import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdapters } from "@/lib/adapters";
import type { TxLookup } from "@/lib/adapters/chain";
import type { ExchangeAdapter } from "@/lib/adapters/exchange";
import type { Deposit, NetworkConfig } from "@/lib/adapters/exchange/parse";
import { MOCK_USERS } from "@/lib/auth/identities";
import type { Queryable } from "@/lib/db/types";
import { depositDestinationFor } from "@/lib/policy/deposit";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// PR #90 第四轮审查的欠账返修（fix-1：F1、F2、F4、F7、F8）的 PGlite Mock 回归：后台任务以 test_worker、网页以 test_web 实跑。
let tdb: TestDb;
type Prepare = { prepare?: (db: Queryable) => Promise<void>; readOnly?: boolean };
const tx = (role: string) => async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: Prepare = {}) =>
  tdb.as(role, async (q) => {
    if (opts.prepare) await opts.prepare(q);
    return fn(q, { slot: null });
  });
vi.mock("@/lib/db/admin", () => ({ withWorkerTransaction: tx("test_worker"), workerConnectionUrl: () => undefined }));
vi.mock("@/lib/db/server", () => ({ withWebTransaction: tx("test_web") }));

const { activeRunDb, readBack, registerRun, runScenario } = await import("@/lib/debug/run");
const session = await import("@/lib/auth/session");
const { runCommands } = await import("./commands");
const { runLock } = await import("./lock");
const { runRedemptions } = await import("./redemptions");
const { runPayouts } = await import("./payouts");
const { requestPayoutFreeze } = await import("./web");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

type Row = Record<string, unknown>;
let seq = 0;
async function play(scenario: string) {
  const scope = `e2e-followf1-${++seq}-${scenario.replace(/^follow-/, "")}`.slice(0, 60);
  await registerRun(scope);
  await runScenario({ scope, scenario });
  return scope;
}
const q = async (sql: string, params: unknown[] = []) => (await tdb.as("test_worker", (db) => db.query<Row>(sql, params), { commit: true, viewer: "system" })).rows;
const refs = async (scope: string) => (await readBack(scope)).refs;

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const NETS: NetworkConfig[] = [
  { network: "BASE", depositable: true, contractAddress: null, reason: null, depositDust: null, withdrawMultiple: "0.01", withdrawFee: "1", withdrawEnable: true },
  { network: "ARBITRUM", depositable: true, contractAddress: null, reason: null, depositDust: null, withdrawMultiple: "1", withdrawFee: "5", withdrawEnable: true },
];

/** 币安充值记录；arrivedAt 是币安收到它的时刻（查询窗口按它过滤，和真实接口的 startTime、endTime 一样）。 */
type Arrived = Deposit & { arrivedAt: string };
const deposit = (scope: string, id: string, amount: string, arrivedAt: string, over: Partial<Deposit> = {}): Arrived => ({
  id, amount, coin: "USDC", network: "BASE", txId: `0x${id}`, address: depositDestinationFor(scope, 8453)?.address ?? null, status: 1, verdict: "credit", reason: null, arrivedAt, ...over,
});
type Fakes = { deposits?: Arrived[]; txs?: Record<string, TxLookup> };
function ctxFor(scope: string, now: string, fakes: Fakes = {}): JobContext {
  const clock = { now: () => new Date(now) };
  const base = createAdapters({ clock, env: { ADAPTER_MODE: "mock" } });
  const exchange: ExchangeAdapter = {
    ...base.exchange,
    withPriority: () => exchange,
    depositConfig: async () => ({ ok: true, value: NETS }),
    balances: async () => ({ ok: true, value: { usdcFree: "100000", usdcLocked: "0", shares: "0", tokens: [] } }),
    depositHistory: async (start, end) => ({ ok: true, value: (fakes.deposits ?? []).filter((d) => Date.parse(d.arrivedAt) >= start && Date.parse(d.arrivedAt) <= end && Date.parse(d.arrivedAt) <= Date.parse(now)) }),
  };
  const chain = { ...base.chain, transferByHash: async (x: { chainId: number; txHash: string }) => ({ ok: true as const, value: fakes.txs?.[x.txHash.toLowerCase()] ?? { found: false as const, chainId: x.chainId, txHash: x.txHash } }) };
  return {
    scope, cycleId: `fix1:${now}`, now: clock.now(), clock, adapters: { ...base, exchange, chain }, rules: loadRules(), db: activeRunDb(scope),
    fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true, scenario: { name: "repair-fix1", step: "t", data: {} },
  };
}

async function command(scope: string, kind: string, payload: Record<string, unknown>, submittedAt: string) {
  const [r] = await q(
    `insert into commands (scope, produced_by, kind, target, payload, submitted_at, verify_status, verified_at)
     values ($1, 'fixture', $2, $3, $4::jsonb, $5, 'verified', $5) returning id::text as id`,
    [scope, kind, String(payload.claimId ?? payload.payoutId ?? ""), JSON.stringify(payload), submittedAt],
  );
  return String(r?.id);
}
const cmdRow = async (id: string) => (await q("select exec_status, reason from commands where id = $1", [id]))[0] ?? {};
async function sessionFor(scope: string, userId: string = MOCK_USERS.follower) {
  const follower = await session.withViewer({ kind: "system" }, (db) => session.findFollower(db, scope, userId), { readOnly: true });
  if (!follower) throw new Error("场景里没有这位跟投人");
  return { viewer: { userId, scope, via: "mock" as const, debug: false }, role: "follower" as const, follower };
}

/** follow-moved-in 场景上给跟投人 B 加一条已确认到账、还没转入的登记。 */
async function confirmed(scope: string, follower: string, amount = "250") {
  const [c] = await q(
    `insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, registered_at, status, tx_hash, block_time)
     values ($1, 'fixture', $2, 8453, $3, $4, '2027-02-01T13:50:00Z', 'confirmed', $5, '2027-02-01T14:00:00Z') returning id::text as id`,
    [scope, follower, amount, addr(0xc8), hash(0x8000 + ++seq)],
  );
  return String(c?.id);
}
const sheetsOf = async (scope: string, claimId: string) => (await q("select amount::text as amount, refund_deposit_id from payouts where scope = $1 and refund_claim_id = $2", [scope, claimId]));
const endFollow = (scope: string) => q("update follow_locks set state = 'ended' where scope = $1 and is_current", [scope]);
const statusOf = async (id: string) => (await q("select status from follow_claims where id = $1", [id]))[0]?.status;

describe("F1 开退款单前确认资金位置", () => {
  it("结束跟投后，钱已进子账户、指令还没提交：不按登记金额开单，提交后按到账金额入账并退款", async () => {
    const scope = await play("follow-moved-in");
    const c = await confirmed(scope, (await refs(scope))["@follower-b"] as string);
    await endFollow(scope);
    const dep = deposit(scope, "dep_f1", "249.5", "2027-02-01T15:00:00.000Z");
    const now = "2027-02-02T11:00:00.000Z";
    expect((await runLock(ctxFor(scope, now, { deposits: [dep] }))).details).toMatchObject({ issues: { [`claim:${c}`]: "money-maybe-moved" } });
    expect(await sheetsOf(scope, c)).toEqual([]);
    const cmd = await command(scope, "moved-in", { claimId: c, binanceTxId: dep.txId }, now);
    await runCommands(ctxFor(scope, now, { deposits: [dep] }));
    expect(await cmdRow(cmd)).toMatchObject({ exec_status: "done" });
    expect((await sheetsOf(scope, c)).map((x) => Number(x.amount))).toEqual([249.5]);
  });

  it("先查不到、之后才到账：中间不开单，再提交照常入账；充值记录读不到时也不开单", async () => {
    const scope = await play("follow-moved-in");
    const c = await confirmed(scope, (await refs(scope))["@follower-b"] as string);
    await endFollow(scope);
    const dep = deposit(scope, "dep_late", "249.5", "2027-02-02T12:00:00.000Z");
    const first = await command(scope, "moved-in", { claimId: c, binanceTxId: dep.txId }, "2027-02-02T10:00:00.000Z");
    const early = ctxFor(scope, "2027-02-02T11:00:00.000Z", { deposits: [dep] });
    await runCommands(early);
    expect(await cmdRow(first)).toMatchObject({ exec_status: "failed", reason: "deposit-not-found" });
    await runLock(early);
    expect(await sheetsOf(scope, c)).toEqual([]);
    const other = await confirmed(scope, (await refs(scope))["@follower-b"] as string, "70");
    const down = ctxFor(scope, "2027-02-02T11:30:00.000Z");
    down.adapters.exchange.withPriority("deposit").depositHistory = async () => ({ ok: false, failure: { kind: "malformed" } });
    await runLock(down);
    expect(await sheetsOf(scope, other)).toEqual([]);
    await command(scope, "moved-in", { claimId: c, binanceTxId: dep.txId }, "2027-02-02T13:00:00.000Z");
    await runCommands(ctxFor(scope, "2027-02-02T13:10:00.000Z", { deposits: [dep] }));
    expect((await sheetsOf(scope, c)).map((x) => Number(x.amount))).toEqual([249.5]);
    expect(await statusOf(c)).toBe("refunded");
  });
});

describe("F2 被更正的旧待核实记录不挡退款", () => {
  it("结束跟投后第一笔充值记待核实，更正为另一笔成功：按到账金额开退款单，旧记录结清", async () => {
    const scope = await play("follow-moved-in");
    const c = await confirmed(scope, (await refs(scope))["@follower-b"] as string);
    await endFollow(scope);
    const wrong = deposit(scope, "dep_wrong", "260", "2027-02-01T15:00:00.000Z");
    const right = deposit(scope, "dep_right", "249.5", "2027-02-01T15:30:00.000Z");
    const fakes = { deposits: [wrong, right] };
    await command(scope, "moved-in", { claimId: c, binanceTxId: wrong.txId }, "2027-02-02T10:00:00.000Z");
    await runCommands(ctxFor(scope, "2027-02-02T10:10:00.000Z", fakes));
    const fix = await command(scope, "moved-in", { claimId: c, binanceTxId: right.txId }, "2027-02-02T11:00:00.000Z");
    await runCommands(ctxFor(scope, "2027-02-02T11:10:00.000Z", fakes));
    expect(await cmdRow(fix)).toMatchObject({ exec_status: "done" });
    const sheets = await sheetsOf(scope, c);
    expect(sheets.map((x) => Number(x.amount))).toEqual([249.5]);
    expect(sheets[0]?.refund_deposit_id).not.toBeNull();
    expect((await q("select reason from follow_deposits where scope = $1 and binance_deposit_id = 'dep_wrong'", [scope]))[0]).toMatchObject({ reason: "superseded:dep_right" });
  });
});

describe("F4 按固定期限和实际到账时刻划分本金与退款", () => {
  // 截止 2027-02-01T15:00Z，等待期限是下一个交易日的同一美东时刻；runner 过了期限才恢复。
  const closedAt = "2027-02-01T15:00:00.000Z";
  const resumed = "2027-02-04T16:00:00.000Z";

  it("期限前到账的算本金，期限后才转进子账户的不算、按到账金额退", async () => {
    const scope = await play("follow-moved-in");
    const fb = (await refs(scope))["@follower-b"] as string;
    const early = await confirmed(scope, fb, "250");
    const late = await confirmed(scope, fb, "100");
    await q("update follow_locks set state = 'closed', closed_at = $2 where scope = $1 and is_current", [scope, closedAt]);
    const a = deposit(scope, "dep_intime", "250", "2027-02-02T14:00:00.000Z");
    const b = deposit(scope, "dep_overdue", "100", "2027-02-03T15:00:00.000Z");
    await command(scope, "moved-in", { claimId: early, binanceTxId: a.txId }, "2027-02-02T14:10:00.000Z");
    await command(scope, "moved-in", { claimId: late, binanceTxId: b.txId }, "2027-02-03T15:10:00.000Z");
    const ctx = ctxFor(scope, resumed, { deposits: [a, b] });
    await runCommands(ctx);
    await runLock(ctx);
    const [lock] = await q("select shares from follow_locks where scope = $1 and is_current", [scope]);
    const shares = lock?.shares as Array<{ holder: string; principal: string }>;
    expect(Number(shares.find((s) => s.holder === fb)?.principal)).toBe(250);
    expect(await sheetsOf(scope, early)).toEqual([]);
    expect((await sheetsOf(scope, late)).map((x) => Number(x.amount))).toEqual([100]);
  });

  it("到账时间还查不到：指令等下一轮，快照先不写", async () => {
    const scope = await play("follow-moved-in");
    const c = await confirmed(scope, (await refs(scope))["@follower-b"] as string);
    await q("update follow_locks set state = 'closed', closed_at = $2 where scope = $1 and is_current", [scope, closedAt]);
    const a = deposit(scope, "dep_unknown", "250", "2027-02-02T14:00:00.000Z");
    const cmd = await command(scope, "moved-in", { claimId: c, binanceTxId: a.txId }, "2027-02-02T14:10:00.000Z");
    const ctx = ctxFor(scope, resumed, { deposits: [a] });
    const full = ctx.adapters.exchange.depositHistory;
    ctx.adapters.exchange.withPriority("deposit").depositHistory = async (start, end) => (end < Date.parse(resumed) ? { ok: false, failure: { kind: "malformed" } } : full(start, end));
    await runCommands(ctx);
    expect(await cmdRow(cmd)).toMatchObject({ exec_status: "pending" });
    expect(await runLock(ctx)).toMatchObject({ status: "skipped", reason: "verifying-move-in" });
    expect(await statusOf(c)).toBe("confirmed");
  });
});

describe("F7 结算时定下付款目标", () => {
  it("链 A 结算之后新入链 B，付款单仍用链 A 的地址、合约和金额", async () => {
    const scope = await play("follow-moved-in");
    const fa = (await refs(scope))["@follower-a"] as string;
    const t0 = "2027-02-01T18:00:00.000Z";
    const [red] = await q("insert into redemptions (scope, produced_by, follower_id, trigger_kind, submitted_at, verify_status, exec_status) values ($1, 'fixture', $2, 'expiry', $3, 'verified', 'pending') returning id::text as id", [scope, fa, "2027-02-01T17:55:00.000Z"]);
    await runRedemptions(ctxFor(scope, t0));
    await runRedemptions(ctxFor(scope, "2027-02-01T18:10:00.000Z"));
    await q(
      `insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, registered_at, status, tx_hash, block_time)
       values ($1, 'fixture', $2, 42161, 10, $3, '2027-02-01T18:11:00Z', 'moved_in', $4, '2027-02-01T18:11:00Z')`,
      [scope, fa, addr(0xab), hash(0x9001)],
    );
    await runPayouts(ctxFor(scope, "2027-02-01T18:20:00.000Z"));
    const [sheet] = await q("select chain_id, payout_address, usdc_contract, amount::text as amount from payouts where scope = $1 and redemption_id = $2", [scope, red?.id]);
    expect(sheet).toMatchObject({ chain_id: 8453, payout_address: addr(0xc3), usdc_contract: USDC });
    expect(Number(sheet?.amount)).toBe(498.5);
  });
});

describe("F8 冻结入口与换址", () => {
  it("真实生成的待付单：本人按版本冻结，发起人登记新地址，新版本用新地址", async () => {
    const scope = await play("follow-payout-sheet");
    const r = await refs(scope);
    const ready = ctxFor(scope, "2027-02-02T18:00:00.000Z");
    await runRedemptions(ready);
    await runPayouts(ready);
    const [sheet] = await q("select id::text as id, status, version from payouts where scope = $1 and redemption_id = $2", [scope, r["@redeem-a"]]);
    expect(sheet).toMatchObject({ status: "pending", version: 1 });
    const id = String(sheet?.id);
    const f = await sessionFor(scope);
    const other = await sessionFor(scope, MOCK_USERS.followerB);
    await expect(requestPayoutFreeze(other, id, { version: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(requestPayoutFreeze(f, id, { version: 2 })).rejects.toMatchObject({ status: 409, reason: "payout-changed" });
    await requestPayoutFreeze(f, id, { version: 1 });
    await expect(requestPayoutFreeze(f, id, { version: 1 })).resolves.toMatchObject({ status: "freeze-requested" });
    await runPayouts(ctxFor(scope, "2027-02-02T19:00:00.000Z"));
    expect((await q("select status from payouts where id = $1", [id]))[0]).toMatchObject({ status: "frozen" });
    await expect(requestPayoutFreeze(f, id, { version: 1 })).rejects.toMatchObject({ status: 409 });

    const next = addr(0xd7);
    const cmd = await command(scope, "payout-readdress", { payoutId: id, newAddress: next }, "2027-02-02T20:00:00.000Z");
    await runCommands(ctxFor(scope, "2027-02-02T20:10:00.000Z"));
    expect(await cmdRow(cmd)).toMatchObject({ exec_status: "done" });
    await runPayouts(ctxFor(scope, "2027-02-02T20:20:00.000Z"));
    const chain = await q("select version, status, payout_address from payouts where scope = $1 and redemption_id = $2 order by version", [scope, r["@redeem-a"]]);
    expect(chain).toEqual([{ version: 1, status: "void", payout_address: addr(0xc3) }, { version: 2, status: "pending", payout_address: next }]);
  });
});

