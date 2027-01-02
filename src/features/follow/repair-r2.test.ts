import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdapters } from "@/lib/adapters";
import type { ExchangeAdapter } from "@/lib/adapters/exchange";
import type { NetworkConfig } from "@/lib/adapters/exchange/parse";
import { MOCK_USERS } from "@/lib/auth/identities";
import type { Queryable } from "@/lib/db/types";
import { redeemTypedData } from "@/lib/follow/eip712";
import { MOCK_PRIVY_APP_ID, MOCK_SIGNERS } from "@/lib/follow/mock-wallet";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// PR #90 审查 F9、F11、F12（地基修订 8 的出口接进 follow）的 PGlite Mock 回归：后台任务以 test_worker、网页以 test_web 实跑。
let tdb: TestDb;
type Prepare = { prepare?: (db: Queryable) => Promise<void>; readOnly?: boolean };
const tx = (role: string) => async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: Prepare = {}) =>
  tdb.as(role, async (q) => {
    if (opts.prepare) await opts.prepare(q);
    return fn(q, { slot: null });
  });
vi.mock("@/lib/db/admin", () => ({ withWorkerTransaction: tx("test_worker"), workerConnectionUrl: () => undefined }));
vi.mock("@/lib/db/server", () => ({ withWebTransaction: tx("test_web") }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (name === "btdr_session" ? { value: "unit-test-session" } : undefined) }) }));
vi.stubEnv("MOCK_SESSION_SECRET", "unit-test-mock-session-secret-0123456789");

const { activeRunDb, registerRun, runScenario } = await import("@/lib/debug/run");
const session = await import("@/lib/auth/session");
const { runRedemptions } = await import("./redemptions");
const { submitClaim, submitRedemption, startActionAuth } = await import("./web");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

type Row = Record<string, unknown>;
let seq = 0;
async function play(scenario: string) {
  const scope = `e2e-followr2-${++seq}-${scenario.replace(/^follow-/, "")}`.slice(0, 60);
  await registerRun(scope);
  await runScenario({ scope, scenario });
  return scope;
}
const q = async (sql: string, params: unknown[] = []) => (await tdb.as("test_worker", (db) => db.query<Row>(sql, params), { commit: true, viewer: "system" })).rows;
async function sessionFor(scope: string) {
  const follower = await session.withViewer({ kind: "system" }, (db) => session.findFollower(db, scope, MOCK_USERS.follower), { readOnly: true });
  if (!follower) throw new Error("场景里没有这位跟投人");
  return { viewer: { userId: MOCK_USERS.follower, scope, via: "mock" as const, debug: false }, role: "follower" as const, follower };
}
const claimBody = { chainId: 8453, amount: "100.00", payoutAddress: "0x00000000000000000000000000000000000000c3" };
const claimCount = async (scope: string) => Number((await q("select count(*)::int as n from follow_claims where scope = $1", [scope]))[0]?.n);

const NETS: NetworkConfig[] = [{ network: "BASE", depositable: true, contractAddress: null, reason: null, depositDust: null, withdrawMultiple: "0.01", withdrawFee: "1", withdrawEnable: true }];
function ctxFor(scope: string, now: string): JobContext {
  const clock = { now: () => new Date(now) };
  const base = createAdapters({ clock, env: { ADAPTER_MODE: "mock" } });
  const exchange: ExchangeAdapter = { ...base.exchange, withPriority: () => exchange, depositConfig: async () => ({ ok: true, value: NETS }) };
  return {
    scope, cycleId: `repair2:${now}`, now: clock.now(), clock, adapters: { ...base, exchange }, rules: loadRules(), db: activeRunDb(scope),
    fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true, scenario: { name: "repair-r2", step: "t", data: {} },
  };
}

describe("F11 本次操作认证", () => {
  it("发挑战、带认证登记成功一次；同一份认证重放 403，拒绝时不写登记", async () => {
    const scope = await play("follow-claim");
    const f = await sessionFor(scope);
    const c = await startActionAuth(f, { action: "follow-claim", method: "passkey" });
    const actionAuth = { challengeId: c.challengeId, ...c.mockProof };
    await expect(submitClaim(f, { ...claimBody, actionAuth })).resolves.toMatchObject({ status: "searching" });
    await expect(submitClaim(f, { ...claimBody, actionAuth })).rejects.toMatchObject({ status: 403, reason: "challenge-used" });
    expect(await claimCount(scope)).toBe(1);
  });

  it("赎回的挑战不能拿来登记；短信不收；生产环境没带认证一律 403", async () => {
    const scope = await play("follow-claim");
    const f = await sessionFor(scope);
    const c = await startActionAuth(f, { action: "follow-redeem", method: "totp" });
    await expect(submitClaim(f, { ...claimBody, actionAuth: { challengeId: c.challengeId, ...c.mockProof } })).rejects.toMatchObject({ status: 403, reason: "challenge-not-found" });
    await expect(startActionAuth(f, { action: "follow-claim", method: "sms" })).rejects.toMatchObject({ status: 403, reason: "method-not-allowed" });
    vi.stubEnv("VERCEL_ENV", "production");
    try {
      await expect(submitClaim(f, claimBody)).rejects.toMatchObject({ status: 403, reason: "step-up-required" });
    } finally {
      vi.stubEnv("VERCEL_ENV", "");
    }
    expect(await claimCount(scope)).toBe(0);
  });
});

describe("F12 登记门禁", () => {
  it.each([
    ["update follow_locks set state = 'ended' where scope = $1", "lock-ended"],
    ["update system_state set follow_switch = 'off' where scope = $1", "follow-switch-off"],
    ["update followers set status = 'revoked' where scope = $1", "not-approved"],
  ])("关闭之后登记 409 %#，认证挑战与登记都不留", async (sql, reason) => {
    const scope = await play("follow-claim");
    const f = await sessionFor(scope);
    await q(sql, [scope]);
    await expect(submitClaim(f, claimBody)).rejects.toMatchObject({ status: 409, reason });
    expect(await claimCount(scope)).toBe(0);
    expect(await q("select 1 from action_auth_challenges where scope = $1", [scope])).toEqual([]);
  });
});

describe("F9 零头折现", () => {
  it("卖完整股后剩的零头由发起人按当天收盘价买下；没有当天收盘价就等；重跑只过账一次", async () => {
    const scope = await play("follow-redeem");
    const f = await sessionFor(scope);
    const key = MOCK_SIGNERS[MOCK_USERS.follower];
    if (!key) throw new Error("no key");
    const account = privateKeyToAccount(key.privateKey);
    const message = { appId: MOCK_PRIVY_APP_ID, signer: account.address as string, nonce: "nonce-r2-oddlot-0001", signedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
    const { redemptionId } = await submitRedemption(f, { chainId: 8453, message, signature: await account.signTypedData(redeemTypedData(8453, message)) });
    // 付款去向取他的跟投登记（场景里没有）。
    await q(
      `insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, registered_at, window_start, window_end, status)
       values ($1, 'fixture', $2, 8453, 500, $3, '2027-01-05T15:00:00Z', '2027-01-05T14:40:00Z', '2027-01-05T16:00:00Z', 'moved_in')`,
      [scope, f.follower.id, claimBody.payoutAddress],
    );
    const now = "2027-01-14T22:00:00.000Z";
    await runRedemptions(ctxFor(scope, now));
    const holder = f.follower.id;
    const row = async (h: string) => (await q("select available::text, payable::text, shares::text from holder_ledger where scope = $1 and holder = $2", [scope, h]))[0] ?? {};
    const status = async () => (await q("select exec_status from redemptions where id = $1", [redemptionId]))[0]?.exec_status;
    expect(await status()).toBe("selling");
    // 名下还有整股：不能结算。卖到只剩 0.5 股（卖单与到账归 trading，这里直接改账本）。
    await runRedemptions(ctxFor(scope, now));
    expect(await status()).toBe("selling");
    await q("update holder_ledger set shares = 0.5 where scope = $1 and holder = $2", [scope, holder]);
    await q("insert into holder_ledger (scope, produced_by, holder, available) values ($1, 'fixture', 'owner', 100) on conflict (scope, holder) do update set available = 100", [scope]);
    await runRedemptions(ctxFor(scope, now));
    expect(await status()).toBe("payable");
    const before = { follower: await row(holder), owner: await row("owner") };

    // 2027-06-01 没有收盘价：等下一轮，账本不动。
    const waiting = await runRedemptions(ctxFor(scope, "2027-06-01T22:00:00.000Z"));
    expect(waiting.details?.issues).toEqual({ [`redemption:${redemptionId}`]: "odd-lot-waiting-close" });
    expect(await row(holder)).toEqual(before.follower);

    await runRedemptions(ctxFor(scope, now));
    await runRedemptions(ctxFor(scope, now));
    expect(Number((await row(holder)).shares)).toBe(0);
    const owner = await row("owner");
    expect(Number(owner.shares) - Number(before.owner.shares)).toBe(0.5);
    const moves = await q("select holder, kind, amount::text as amount from holder_ledger_moves where scope = $1 and ref = $2", [scope, `odd-lot:${redemptionId}`]);
    expect(moves).toHaveLength(4);
    expect(moves.every((m) => Number(m.amount) === 0 || Number(m.amount) === 1.5)).toBe(true);
    const settled = await q("select reason from holder_ledger_moves where scope = $1 and ref = $2", [scope, `redemption-settlement:${redemptionId}`]);
    expect(settled).toHaveLength(1);
    expect(String(settled[0]?.reason)).toContain(`proceeds=${(Number(before.follower.payable) + 1.5).toFixed(6)}`);
  });
});
