import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import type { Queryable } from "@/lib/db/types";
import { MOCK_USERS } from "@/lib/auth/identities";
import { redeemTypedData } from "@/lib/follow/eip712";
import { MOCK_PRIVY_APP_ID, MOCK_SIGNERS } from "@/lib/follow/mock-wallet";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// 跟投页与 W-35、W-37 两个入口的服务端逻辑，在 PGlite 里以网页角色（test_web，行级权限照旧）按锁定场景实跑。
// 页面上的点击由 e2e 跑；这里核对接口的判定与写入（follow:redeem-sign、follow:redeem-once、follow:claim、follow:approved-view 的数）。
let tdb: TestDb;
type Prepare = { prepare?: (db: Queryable) => Promise<void>; readOnly?: boolean };
const tx = (role: string) => async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: Prepare = {}) =>
  tdb.as(role, async (q) => {
    if (opts.prepare) await opts.prepare(q);
    return fn(q, { slot: null });
  });
vi.mock("@/lib/db/admin", () => ({ withWorkerTransaction: tx("test_worker"), workerConnectionUrl: () => undefined }));
vi.mock("@/lib/db/server", () => ({ withWebTransaction: tx("test_web") }));

// 本次操作认证：没带 actionAuth 的 Mock 会话按服务端代做认证器处理（地基修订 8），会话摘要取自这个签名 Cookie。
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (name === "btdr_session" ? { value: "unit-test-session" } : undefined) }) }));
vi.stubEnv("MOCK_SESSION_SECRET", "unit-test-mock-session-secret-0123456789");

const { readBack, registerRun, runScenario } = await import("@/lib/debug/run");
const { findFollower, withViewer } = await import("@/lib/auth/session");
const { submitClaim, submitRedemption, investView, redeemChainFor, WebRejected } = await import("./web");
const { followerProjectionTx } = await import("@/lib/contracts/follow");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

let seq = 0;
async function play(scenario: string, opts: { variant?: string; step?: string; scope?: string; data?: Record<string, unknown> } = {}) {
  const scope = opts.scope ?? `e2e-followweb-${++seq}-${scenario.replace(/^follow-/, "")}`.slice(0, 60);
  await registerRun(scope);
  await runScenario({ scope, scenario, variant: opts.variant, step: opts.step, data: opts.data });
  return scope;
}

async function asFollower(scope: string, userId: string = MOCK_USERS.follower) {
  const follower = await withViewer({ kind: "system" }, (db) => findFollower(db, scope, userId), { readOnly: true });
  if (!follower) throw new Error("场景里没有这位跟投人");
  return { viewer: { userId, scope, via: "mock" as const, debug: false }, role: "follower" as const, follower };
}

async function signed(nonce: string, signedAt = new Date()) {
  const key = MOCK_SIGNERS[MOCK_USERS.follower];
  if (!key) throw new Error("no key");
  const account = privateKeyToAccount(key.privateKey);
  const message = { appId: MOCK_PRIVY_APP_ID, signer: account.address as string, nonce, signedAt: signedAt.toISOString().replace(/\.\d{3}Z$/, "Z") };
  return { chainId: 8453, message, signature: await account.signTypedData(redeemTypedData(8453, message)) };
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

describe("follow 网页入口", () => {
  it("follow:redeem-sign 与 redeem-once", async () => {
    const scope = await play("follow-redeem");
    const f = await asFollower(scope);
    const page = await investView(f, await withViewer({ kind: "system" }, (db) => followerProjectionTx(db, scope, f.follower.id), { readOnly: true }));
    expect(page.canRedeem).toBe(true);
    expect(await redeemChainFor(f)).toBe(8453);
    expect(await outcome(submitRedemption(f, await signed("nonce-original-0001")))).toEqual({ status: 201, reason: "" });
    const chain = await signed("nonce-tamper-chain-0001");
    const address = await signed("nonce-tamper-addr-0001");
    const nonce = await signed("nonce-swapped-base-0001");
    const bad = [
      { ...chain, chainId: 1 },
      { ...address, message: { ...address.message, signer: "0x00000000000000000000000000000000000000f9" } },
      { ...nonce, message: { ...nonce.message, nonce: "nonce-swapped-0001" } },
      await signed("nonce-stale-0001", new Date(Date.now() - 6 * 60_000)),
    ];
    for (const body of bad) {
      const r = await outcome(submitRedemption(f, body));
      expect(r.status).toBe(400);
      expect(r.reason).not.toBe("");
    }
    const control = await outcome(submitRedemption(f, await signed("nonce-fresh-control-0001")));
    expect(control.status).toBe(409);
    const replay = await outcome(submitRedemption(f, await signed("nonce-original-0001")));
    expect(replay.status).toBe(400);
    expect(replay.reason).not.toBe(control.reason);
    const back = await readBack(scope);
    expect(back.tables.redemptions ?? []).toHaveLength(1);
    expect(back.tables.redemptions?.[0]).toMatchObject({ trigger_kind: "self", produced_by: "follow.web", verify_status: "pending" });
    expect((back.tables.redeem_nonces ?? []).map((x) => x.nonce)).toEqual(["nonce-original-0001"]);
    // runner 再核一遍签名后转为已核验（follow.redemptions）。
    await play("follow-redeem", { scope, step: "verify" });
    expect((await readBack(scope)).tables.redemptions?.[0]).toMatchObject({ verify_status: "verified" });
  });

  it("follow:claim 登记与确认（任务部分）", async () => {
    const scope = await play("follow-claim", { step: "seed" });
    const f = await asFollower(scope);
    const made = await submitClaim(f, { chainId: 8453, amount: "500.00", payoutAddress: "0x00000000000000000000000000000000000000c3" });
    expect(made).toMatchObject({ status: "searching", registeredAt: "2027-02-03T15:00:00.000Z" });
    const view = await investView(f, await withViewer({ kind: "system" }, (db) => followerProjectionTx(db, scope, f.follower.id), { readOnly: true }));
    expect(view.claims[0]?.eta).toBe("预计约 5 分钟内看到你的转账，再约 30 分钟确认到账");
    const claim = (await readBack(scope)).tables.follow_claims?.[0];
    expect(claim).toMatchObject({ status: "searching", amount: "500.000000", produced_by: "follow.web" });
    await play("follow-claim", { scope, step: "seen" });
    expect((await readBack(scope)).tables.follow_claims?.[0]).toMatchObject({ status: "seen" });
    await play("follow-claim", { scope, step: "final" });
    const back = await readBack(scope);
    expect(back.tables.follow_claims?.[0]).toMatchObject({ status: "confirmed", tx_hash: "0x" + "e1ff".padStart(64, "0") });
    const notes = back.tables.notifications ?? [];
    expect(notes.filter((n) => n.template === "follow-deposit-confirmed" && n.recipient === "follower_a@example.com")).toHaveLength(1);
    expect(notes.filter((n) => n.recipient === "owner" && n.produced_by === "follow.claims").length).toBeGreaterThan(0);

    for (const variant of ["none", "two"] as const) {
      const s = await play("follow-claim", { step: "seed", variant });
      const g = await asFollower(s);
      const c = await submitClaim(g, { chainId: 8453, amount: "500.00", payoutAddress: "0x00000000000000000000000000000000000000c3" });
      await play("follow-claim", { scope: s, variant, step: "after-window" });
      if (variant === "none") await play("follow-claim", { scope: s, variant, step: "after-window-2" });
      const b = await readBack(s);
      expect(b.tables.follow_claims?.[0], variant).toMatchObject({ status: "pending_review" });
      if (variant === "none") {
        expect((b.tables.notifications ?? []).filter((n) => n.template === "deposit-pending-review")).toHaveLength(1);
        await play("follow-claim", { scope: s, variant, step: "assigned", data: { claimId: c.claimId } });
        await play("follow-claim", { scope: s, variant, step: "assigned-again", data: { claimId: c.claimId } });
        const after = await readBack(s);
        expect(after.tables.follow_claims?.[0]).toMatchObject({ status: "confirmed" });
        expect((after.tables.notifications ?? []).filter((n) => n.template === "follow-deposit-confirmed")).toHaveLength(1);
      }
    }
  });

  it("follow:approved-view 的数", async () => {
    const scope = await play("follow-view");
    const f = await asFollower(scope);
    const view = await investView(f, await withViewer({ kind: "system" }, (db) => followerProjectionTx(db, scope, f.follower.id), { readOnly: true }));
    expect(view).toMatchObject({ principal: "500.00", share: "500.00 / 1800.00（27.77%）", shares: "33", estimate: "99.00", canRedeem: true });
  });

  it("follow:receive-page 与 switch-off（test）的收款地址", async () => {
    const chainsOf = async (scope: string, userId: string = MOCK_USERS.follower) => {
      const f = await asFollower(scope, userId);
      const v = await investView(f, await withViewer({ kind: "system" }, (db) => followerProjectionTx(db, scope, f.follower.id), { readOnly: true }));
      return v.receive ? v.receive.chains.map((c) => c.chainId) : null;
    };
    expect(await chainsOf(await play("follow-receive", { variant: "open" }))).toEqual([8453, 42161]);
    expect(await chainsOf(await play("follow-receive", { variant: "arb-unavailable" }))).toEqual([8453]);
    for (const variant of ["closed", "frozen"]) expect(await chainsOf(await play("follow-receive", { variant })), variant).toBeNull();
    const testScope = await play("follow-switch-test");
    expect(await chainsOf(testScope, MOCK_USERS.followerB)).not.toBeNull();
    expect(await chainsOf(testScope, MOCK_USERS.follower)).toBeNull();
  });

  it("开关关闭时登记被拒（409），不写入", async () => {
    const scope = await play("follow-switch", { variant: "off" });
    const f = await asFollower(scope);
    expect(await outcome(submitClaim(f, { chainId: 8453, amount: "500.00", payoutAddress: "0x00000000000000000000000000000000000000c3" }))).toMatchObject({ status: 409 });
    expect(await outcome(submitClaim(f, { chainId: 8453, amount: "5.001", payoutAddress: "0x00" }))).toMatchObject({ status: 400 });
    const view = await investView(f, await withViewer({ kind: "system" }, (db) => followerProjectionTx(db, scope, f.follower.id), { readOnly: true }));
    expect(view.receive).toBeNull();
    expect(view.canRedeem).toBe(true);
  });
});
