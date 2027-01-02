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

