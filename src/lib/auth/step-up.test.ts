import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPrivy } from "@/lib/adapters/privy";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, rejected, type TestDb } from "@/lib/testing/pglite";

// 地基修订 8（follow 审查 r1 F11，plan 1.2、2.9"赎回"）：登记跟投、赎回之前的本次操作认证。要证明：
//   - 只收通行密钥、验证器；sms、email 和没开通强认证的账号都拒；请求里没带认证（只登录了邮箱）拒；
//   - 挑战绑定账号、会话、操作：换会话、换人、换操作都用不了；用过一次不能再用（重放），事务回滚时不算用过；过期不认；
//   - 同一份验证器动态码不认第二次；改一个字节的通行密钥断言不认；
//   - Privy 适配器：断言里的挑战不对不去问 Privy；Privy 拒绝、返回别的账号、缺应用密钥都不认（缺密钥回 step-up-unavailable）；
//   - live 行级权限：网页只能以数据库时间新建本人的挑战，只能把未过期未用的本人挑战记成已用，改不了别的列。
const h = vi.hoisted(() => ({ db: null as null | { as: <T>(role: string, fn: (q: Queryable) => Promise<T>, opts?: { viewer?: string; followerId?: string }) => Promise<T> } }));
vi.mock("@/lib/db/server", () => ({
  withWebTransaction: async <T,>(fn: (db: Queryable, ctx: unknown) => Promise<T>, options: { prepare?: (db: Queryable) => Promise<void> } = {}) => {
    if (!h.db) throw new Error("测试库没准备好");
    return h.db.as("test_web", async (q) => {
      await options.prepare?.(q);
      return fn(q, {});
    });
  },
}));

const { ActionAuthRejected, beginActionAuth, consumeActionAuth, implicitMockActionAuthAllowed, mockPasskeyAssertion, mockStepUp, mockTotpCode, privyStepUp, stepUpAdapterFor, TOTP_REPLAY_WINDOW_SECONDS, verifyActionAuth } = await import("./step-up");
const { adapterModes, effectiveMode, githubCiMock } = await import("@/lib/adapters/mode");
const { withFollowClaimGate, withSessionWrite } = await import("./session");
const { FollowGateClosed } = await import("@/lib/contracts/follow-gate");
type Follower = Parameters<typeof beginActionAuth>[0];

const SECRET = "mock-session-secret-for-step-up-tests-0001";
const USER_A = "did:privy:mockfollowera000000000000";
const USER_B = "did:privy:mockfollowerb000000000000";
const S1 = { via: "mock" as const, ref: "a".repeat(64), accessToken: null };
const S2 = { via: "mock" as const, ref: "b".repeat(64), accessToken: null };

const reason = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (error) {
    return error instanceof ActionAuthRejected ? error.reason : String(error);
  }
};

describe("本次操作认证（地基修订 8 F11，Mock 适配器）", () => {
  let db: TestDb;
  const scope = "e2e-f11-step-up";
  let A: Follower;
  let B: Follower;
  const adapter = mockStepUp(SECRET);
  beforeAll(async () => {
    db = await createTestDb("test");
    h.db = db;
    const ids = await db.as("test_worker", async (q) => {
      const out: string[] = [];
      for (const user of [USER_A, USER_B]) {
        const r = await q.query<{ id: string }>(
          "insert into followers (scope, produced_by, privy_user_id, signer_address, email, approved_at, status) values ($1, 'fixture', $2, '0x00000000000000000000000000000000000000d1', 'a@example.com', now(), 'approved') returning id::text as id",
          [scope, user],
        );
        out.push(r.rows[0]!.id);
      }
      return out;
    });
    const mk = (userId: string, id: string): Follower => ({
      viewer: { userId, scope, via: "mock", debug: false }, role: "follower", follower: { id, privyUserId: userId, signerAddress: "0x00000000000000000000000000000000000000d1", testAccount: false },
    });
    A = mk(USER_A, ids[0]!);
    B = mk(USER_B, ids[1]!);
  }, 120_000);
  afterAll(() => db.close());

  /** 照 follow 的写法：核验在事务外，消费和"写登记"在同一个事务里。 */
  const act = (who: Follower, verified: Awaited<ReturnType<typeof verifyActionAuth>>, action: "follow-claim" | "follow-redeem" = "follow-claim", fail = false) =>
    withSessionWrite(who, async (q) => {
      await consumeActionAuth(q, who, verified, action);
      if (fail) throw new Error("写登记失败");
      return "written";
    });
  // 返修第 2 轮 F5：后台角色读不到 proof_digest，测试里按迁移角色读。
  const row = (id: string) => db.as("test_migrator", async (q) => (await q.query<{ used_at: unknown; proof_digest: string | null }>("select used_at, proof_digest from action_auth_challenges where id = $1", [id])).rows[0]);

  it("通行密钥：发挑战 → Mock 认证器代做 → 核验 → 和写入同一事务里消费；同一挑战再用（重放）拒 challenge-used", async () => {
    const c = await beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S1, adapter });
    expect(c).toMatchObject({ action: "follow-claim", method: "passkey", options: { challenge: c.challenge } });
    expect(c.mockProof?.method).toBe("passkey");
    const body = { challengeId: c.challengeId, ...c.mockProof };
    const verified = await verifyActionAuth(A, "follow-claim", body, { session: S1, adapter });
    expect(await act(A, verified)).toBe("written");
    expect((await row(c.challengeId))?.proof_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await reason(verifyActionAuth(A, "follow-claim", body, { session: S1, adapter }))).toBe("challenge-used");
    expect(await reason(act(A, verified))).toBe("challenge-used");
  });

  it("写入失败整笔回滚时挑战不算用过，同一次认证可以重试一次", async () => {
    const c = await beginActionAuth(A, "follow-redeem", { method: "passkey" }, { session: S1, adapter });
    const verified = await verifyActionAuth(A, "follow-redeem", { challengeId: c.challengeId, ...c.mockProof }, { session: S1, adapter });
    expect(await reason(act(A, verified, "follow-redeem", true))).toContain("写登记失败");
    expect((await row(c.challengeId))?.used_at).toBeNull();
    expect(await act(A, verified, "follow-redeem")).toBe("written");
  });

  it("挑战绑定会话、账号、操作：换会话、换人、换操作都拒 challenge-not-found；拿别的会话的断言来也拒 proof-invalid", async () => {
    const c = await beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S1, adapter });
    const body = { challengeId: c.challengeId, ...c.mockProof };
    expect(await reason(verifyActionAuth(A, "follow-claim", body, { session: S2, adapter }))).toBe("challenge-not-found");
    expect(await reason(verifyActionAuth(B, "follow-claim", body, { session: S1, adapter }))).toBe("challenge-not-found");
    expect(await reason(verifyActionAuth(A, "follow-redeem", body, { session: S1, adapter }))).toBe("challenge-not-found");
    const other = await beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S2, adapter });
    const forged = { challengeId: other.challengeId, method: "passkey", credential: mockPasskeyAssertion(SECRET, USER_A, S1.ref, other.challenge) };
    expect(await reason(verifyActionAuth(A, "follow-claim", forged, { session: S2, adapter }))).toBe("proof-invalid");
    // 消费时也核对：拿 A 的核验结果替 B 写、或换一个操作写，都拒。
    const ok = await verifyActionAuth(A, "follow-claim", body, { session: S1, adapter });
    expect(await reason(act(B, ok))).toBe("challenge-not-found");
    expect(await reason(act(A, ok, "follow-redeem"))).toBe("challenge-not-found");
  });

  it("只登录了邮箱（请求里没带认证）、方式是 sms 或 email、账号只开通了短信：都拒", async () => {
    // 没带认证：这里的环境不放行 Mock 的隐式认证（没有 Mock 登录密钥），照旧拒；放行的条件见下面返修第 2 轮 F1 的几条。
    expect(await reason(verifyActionAuth(A, "follow-claim", undefined, { session: S1, adapter, env: {} }))).toBe("step-up-required");
    expect(await reason(verifyActionAuth(A, "follow-claim", { challengeId: crypto.randomUUID(), method: "passkey" }, { session: S1, adapter }))).toBe("step-up-required");
    for (const method of ["sms", "email", "password"]) {
      expect(await reason(beginActionAuth(A, "follow-claim", { method }, { session: S1, adapter })), method).toBe("method-not-allowed");
      expect(await reason(verifyActionAuth(A, "follow-claim", { challengeId: crypto.randomUUID(), method, code: "123456" }, { session: S1, adapter })), method).toBe("method-not-allowed");
    }
    const smsOnly = mockStepUp(SECRET, { enrolled: { [USER_A]: ["sms"] } });
    expect(await reason(beginActionAuth(A, "follow-claim", { method: "totp" }, { session: S1, adapter: smsOnly }))).toBe("no-strong-mfa");
    const none = mockStepUp(SECRET, { enrolled: {} });
    expect(await reason(beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S1, adapter: none }))).toBe("no-strong-mfa");
    const passkeyOnly = mockStepUp(SECRET, { enrolled: { [USER_A]: ["passkey"] } });
    expect(await reason(beginActionAuth(A, "follow-claim", { method: "totp" }, { session: S1, adapter: passkeyOnly }))).toBe("method-not-enrolled");
    // 服务端这次核验不了（没有会话摘要或没有适配器）：503，不回落成放行。
    const unavailable = await reason(beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: null, adapter }));
    expect(unavailable).toBe("step-up-unavailable");
    expect(new ActionAuthRejected("step-up-unavailable").status).toBe(503);
    expect(new ActionAuthRejected("step-up-required").status).toBe(403);
  });

  // ── 地基修订 8 返修第 2 轮 F1（调度会话 2027-01-02 决定，可撤回）：锁定用例 trading:follow-chain 用 Mock 会话直接调 W-35、W-37、不带 actionAuth ──
  const MOCK_ENV = { ADAPTER_MODE: "mock", AUTH_ADAPTER: "mock", MOCK_SESSION_SECRET: SECRET, VERCEL_ENV: "preview" };
  const challengeCount = (who: Follower) =>
    db.as("test_migrator", async (q) => Number((await q.query<{ n: string }>("select count(*)::text as n from action_auth_challenges where follower_id = $1", [who.follower.id])).rows[0]?.n));

  it("返修第 2 轮 F1：Mock 会话、Privy 适配器是 Mock、不是 Vercel Production：不带 actionAuth 视为已完成认证，挑战照常在写入事务里消费、只能用一次", async () => {
    const verified = await verifyActionAuth(A, "follow-claim", undefined, { session: S1, adapter, env: MOCK_ENV });
    expect(verified).toMatchObject({ action: "follow-claim", method: "passkey", followerId: A.follower.id, sessionRef: S1.ref });
    // 返修第 4 轮 F2：隐式认证的挑战不提前落库，写入事务里才插入并消费。
    expect(await row(verified.challengeId)).toBeUndefined();
    expect(await act(A, verified)).toBe("written");
    expect((await row(verified.challengeId))?.used_at).not.toBeNull();
    expect(await reason(act(A, verified))).toBe("challenge-used");
    const redeem = await verifyActionAuth(A, "follow-redeem", undefined, { session: S1, adapter, env: MOCK_ENV });
    expect(redeem.challengeId).not.toBe(verified.challengeId);
    expect(await act(A, redeem, "follow-redeem")).toBe("written");
    // 只开通了验证器的 Mock 账号走验证器。
    const totpOnly = mockStepUp(SECRET, { enrolled: { [USER_B]: ["totp"] } });
    const viaTotp = await verifyActionAuth(B, "follow-claim", undefined, { session: S1, adapter: totpOnly, env: MOCK_ENV });
    expect(viaTotp.method).toBe("totp");
    expect(await act(B, viaTotp)).toBe("written");
    // 带了 actionAuth 就照常完整核验：伪造、过期、复用仍拒（同一环境）。
    const c = await beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S1, adapter, env: MOCK_ENV });
    const proof = c.mockProof as { method: "passkey"; credential: ReturnType<typeof mockPasskeyAssertion> };
    const sig = proof.credential.response.signature;
    const forged = { ...proof.credential, response: { ...proof.credential.response, signature: (sig[0] === "A" ? "B" : "A") + sig.slice(1) } };
    expect(await reason(verifyActionAuth(A, "follow-claim", { challengeId: c.challengeId, method: "passkey", credential: forged }, { session: S1, adapter, env: MOCK_ENV }))).toBe("proof-invalid");
    const body = { challengeId: c.challengeId, ...c.mockProof };
    expect(await act(A, await verifyActionAuth(A, "follow-claim", body, { session: S1, adapter, env: MOCK_ENV }))).toBe("written");
    expect(await reason(verifyActionAuth(A, "follow-claim", body, { session: S1, adapter, env: MOCK_ENV }))).toBe("challenge-used");
    const late = await beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S1, adapter, env: MOCK_ENV });
    await db.as("test_migrator", (q) => q.query("update action_auth_challenges set issued_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute' where id = $1", [late.challengeId]));
    expect(await reason(verifyActionAuth(A, "follow-claim", { challengeId: late.challengeId, ...late.mockProof }, { session: S1, adapter, env: MOCK_ENV }))).toBe("challenge-expired");
  });

  // 地基修订 8 返修第 4 轮 F2：W-35 的 Mock 隐式认证原来在独立事务里提交挑战，随后门禁回 409 时挑战留在库里；拒绝时必须什么都不写。
  it("返修第 4 轮 F2：不带 actionAuth 的 Mock 隐式认证不提前落库；W-35 门禁 409（开关关闭）、写入失败回滚时都不留挑战；写入成功才留下已用的那一条", async () => {
    const before = await challengeCount(A);
    for (const action of ["follow-claim", "follow-redeem"] as const) {
      const verified = await verifyActionAuth(A, action, undefined, { session: S1, adapter, env: MOCK_ENV });
      expect(await challengeCount(A), action).toBe(before);
      if (action === "follow-claim") {
        // 这个范围没有跟投开关的行（缺行按关闭）：照 W-35 的写法，核验在事务外、消费在门禁回调里；门禁拒绝时回调不跑，事务回滚。
        const gated = await withFollowClaimGate(A, async (q) => {
          await consumeActionAuth(q, A, verified, action);
          return "written";
        }).then(() => null, (e: unknown) => e);
        expect(gated).toBeInstanceOf(FollowGateClosed);
        expect(await challengeCount(A)).toBe(before);
      }
      // 消费之后写入失败：插入与消费一起回滚。
      expect(await reason(act(A, verified, action, true)), action).toContain("写登记失败");
      expect(await challengeCount(A), action).toBe(before);
      expect(await row(verified.challengeId), action).toBeUndefined();
    }
    const ok = await verifyActionAuth(A, "follow-claim", undefined, { session: S1, adapter, env: MOCK_ENV });
    expect(await act(A, ok)).toBe("written");
    expect(await challengeCount(A)).toBe(before + 1);
    expect((await row(ok.challengeId))?.used_at).not.toBeNull();
    // 同一个核验结果再用：不再插入，拒 challenge-used。
    expect(await reason(act(A, ok))).toBe("challenge-used");
    expect(await challengeCount(A)).toBe(before + 1);
    // 自己拼的核验结果（不是 verifyActionAuth 给的）不会替它插入挑战：拒 challenge-not-found，不写。
    expect(await reason(act(A, { ...ok, challengeId: crypto.randomUUID() }))).toBe("challenge-not-found");
    expect(await challengeCount(A)).toBe(before + 1);
  });

  it("返修第 2 轮 F1：没开通通行密钥或验证器的 Mock 账号，不带 actionAuth 照样拒（no-strong-mfa，403），不写挑战", async () => {
    const before = await challengeCount(A);
    const weakSets: Array<Record<string, readonly string[]>> = [{}, { [USER_A]: ["sms"] }];
    for (const enrolled of weakSets) {
      const weak = mockStepUp(SECRET, { enrolled });
      const r = await verifyActionAuth(A, "follow-claim", undefined, { session: S1, adapter: weak, env: MOCK_ENV }).then(() => null, (e: unknown) => e);
      expect(r).toBeInstanceOf(ActionAuthRejected);
      expect(r).toMatchObject({ reason: "no-strong-mfa", status: 403 });
    }
    expect(await challengeCount(A)).toBe(before);
  });

  it("返修第 2 轮 F1：真实适配器（manual-test、sandbox、Vercel Production）或 Privy 会话，不带 actionAuth 一律 403 step-up-required，不写挑战", async () => {
    const before = await challengeCount(A);
    const realEnvs: Record<string, Record<string, string>> = {
      "manual-test": { ...MOCK_ENV, ADAPTER_MODE: "", VERCEL_GIT_COMMIT_REF: "manual-test" },
      sandbox: { ...MOCK_ENV, ADAPTER_MODE: "sandbox" },
      production: { ...MOCK_ENV, VERCEL_ENV: "production" },
    };
    for (const [name, env] of Object.entries(realEnvs)) {
      expect(effectiveMode("privy", env), name).toBe("real");
      expect(implicitMockActionAuthAllowed(S1, adapter, env), name).toBe(false);
      const r = await verifyActionAuth(A, "follow-claim", undefined, { session: S1, adapter, env }).then(() => null, (e: unknown) => e);
      expect(r, name).toMatchObject({ reason: "step-up-required", status: 403 });
      // 缺密钥、没有适配器时也是 403，不变成 503。
      expect(await reason(verifyActionAuth(A, "follow-claim", undefined, { session: S1, adapter: null, env })), name).toBe("step-up-required");
    }
    // Mock 环境里 Privy 登录的会话（认证适配器是 Privy）：也不放行。
    const privySession = { via: "privy" as const, ref: "c".repeat(64), accessToken: "token" };
    const privy = privyStepUp(createPrivy(async () => {
      throw new Error("不该发请求");
    }, { real: false }));
    expect(implicitMockActionAuthAllowed(privySession, privy, MOCK_ENV)).toBe(false);
    expect(await reason(verifyActionAuth(A, "follow-claim", undefined, { session: privySession, adapter: privy, env: MOCK_ENV }))).toBe("step-up-required");
    expect(await challengeCount(A)).toBe(before);
  });

  it("返修第 2 轮 F1：VERCEL_ENV=production 下没有任何放行路径（GitHub CI 里显式 ADAPTER_MODE=mock、注入 Mock 会话与 Mock 适配器也不行）", async () => {
    const before = await challengeCount(A);
    const prod = { ...MOCK_ENV, VERCEL_ENV: "production", CI: "true", GITHUB_ACTIONS: "true" };
    expect(effectiveMode("privy", prod)).toBe("mock");
    expect(implicitMockActionAuthAllowed(S1, adapter, prod)).toBe(false);
    expect(stepUpAdapterFor(S1, prod)).toBeNull();
    expect(await reason(verifyActionAuth(A, "follow-claim", undefined, { session: S1, adapter, env: prod }))).toBe("step-up-required");
    expect(await reason(verifyActionAuth(A, "follow-redeem", undefined, { session: S1, adapter, env: prod }))).toBe("step-up-required");
    expect(await reason(verifyActionAuth(A, "follow-claim", undefined, { env: prod, session: S1 }))).toBe("step-up-required");
    expect(await challengeCount(A)).toBe(before);
  });

  it("改一个字节的通行密钥断言不认；验证器动态码不对不认；同一个动态码第二次用（另一条挑战）拒 proof-reused", async () => {
    const c = await beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S1, adapter });
    const proof = c.mockProof as { method: "passkey"; credential: ReturnType<typeof mockPasskeyAssertion> };
    const sig = proof.credential.response.signature;
    const tampered = { ...proof.credential, response: { ...proof.credential.response, signature: (sig[0] === "A" ? "B" : "A") + sig.slice(1) } };
    expect(await reason(verifyActionAuth(A, "follow-claim", { challengeId: c.challengeId, method: "passkey", credential: tampered }, { session: S1, adapter }))).toBe("proof-invalid");
    const now = Date.UTC(2027, 0, 5, 15, 0, 0);
    const fixed = mockStepUp(SECRET, { now: () => now });
    const code = mockTotpCode(SECRET, USER_A, now);
    const t1 = await beginActionAuth(A, "follow-claim", { method: "totp" }, { session: S1, adapter: fixed });
    expect(t1.mockProof).toEqual({ method: "totp", code });
    const wrong = code === "000000" ? "000001" : "000000";
    expect(await reason(verifyActionAuth(A, "follow-claim", { challengeId: t1.challengeId, method: "totp", code: wrong }, { session: S1, adapter: fixed }))).toBe("proof-invalid");
    expect(await act(A, await verifyActionAuth(A, "follow-claim", { challengeId: t1.challengeId, method: "totp", code }, { session: S1, adapter: fixed }))).toBe("written");
    const t2 = await beginActionAuth(A, "follow-claim", { method: "totp" }, { session: S1, adapter: fixed });
    const again = await verifyActionAuth(A, "follow-claim", { challengeId: t2.challengeId, method: "totp", code }, { session: S1, adapter: fixed });
    expect(await reason(act(A, again))).toBe("proof-reused");
    expect((await row(t2.challengeId))?.used_at).toBeNull();
  });

  // 地基修订 8 返修（PR #92 r1 F4）：验证器动态码只在时间窗口内去重，过了窗口碰巧再生成同样的码照常收下；通行密钥签名照旧永久只认一次。
  it("同一个验证器动态码：窗口内再用拒 proof-reused；上一次用过超过 5 分钟之后（碰巧又是同一个码）照常收下", async () => {
    expect(TOTP_REPLAY_WINDOW_SECONDS).toBe(300);
    const now = Date.UTC(2027, 0, 6, 15, 0, 0);
    const fixed = mockStepUp(SECRET, { now: () => now });
    const code = mockTotpCode(SECRET, USER_B, now);
    const use = async () => {
      const c = await beginActionAuth(B, "follow-redeem", { method: "totp" }, { session: S1, adapter: fixed });
      return { id: c.challengeId, r: await reason(act(B, await verifyActionAuth(B, "follow-redeem", { challengeId: c.challengeId, method: "totp", code }, { session: S1, adapter: fixed }), "follow-redeem")) };
    };
    const first = await use();
    expect(first.r).toBe("ok");
    expect((await use()).r).toBe("proof-reused");
    // 把第一次的使用时刻挪到窗口边上（4 分 50 秒前）：仍在窗口内，照旧拒。
    const backdate = (id: string, ago: string) => db.as("test_migrator", (q) => q.query(
      `update action_auth_challenges set issued_at = clock_timestamp() - interval '${ago}' - interval '1 minute', expires_at = clock_timestamp() - interval '${ago}' + interval '1 minute', used_at = clock_timestamp() - interval '${ago}' where id = $1`,
      [id],
    ));
    await backdate(first.id, "290 seconds");
    expect((await use()).r).toBe("proof-reused");
    await backdate(first.id, "310 seconds");
    expect((await use()).r).toBe("ok");
    // 刚收下的这一次又在窗口内了：再用拒。
    expect((await use()).r).toBe("proof-reused");
  });

  it("通行密钥签名永久只认一次：同一份签名的摘要哪怕是很久以前用过的，也拒 proof-reused（签名绑定了一次性挑战，不会合法地再出现）", async () => {
    const c = await beginActionAuth(B, "follow-claim", { method: "passkey" }, { session: S1, adapter });
    const verified = await verifyActionAuth(B, "follow-claim", { challengeId: c.challengeId, ...c.mockProof }, { session: S1, adapter });
    expect(await act(B, verified)).toBe("written");
    await db.as("test_migrator", (q) => q.query("update action_auth_challenges set issued_at = now() - interval '2 days', expires_at = now() - interval '2 days' + interval '5 minutes', used_at = now() - interval '2 days' + interval '1 minute' where id = $1", [c.challengeId]));
    const next = await beginActionAuth(B, "follow-claim", { method: "passkey" }, { session: S1, adapter });
    expect(await reason(act(B, { ...verified, challengeId: next.challengeId }))).toBe("proof-reused");
    expect((await row(next.challengeId))?.used_at).toBeNull();
  });

  it("过期的挑战（数据库时间）：核验拒 challenge-expired；核验之后才过期的，消费时拒", async () => {
    const c = await beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S1, adapter });
    const body = { challengeId: c.challengeId, ...c.mockProof };
    const verified = await verifyActionAuth(A, "follow-claim", body, { session: S1, adapter });
    await db.as("test_migrator", (q) => q.query("update action_auth_challenges set issued_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute' where id = $1", [c.challengeId]));
    expect(await reason(verifyActionAuth(A, "follow-claim", body, { session: S1, adapter }))).toBe("challenge-expired");
    expect(await reason(act(A, verified))).toBe("challenge-expired");
  });

  // 地基修订 8 返修（PR #92 r1 F3）：过期按语句执行时的数据库时间判断。事务开始时还没过期、等锁（这里用等待代替）期间过了期的，消费时拒。
  it("事务开始时还没过期、事务里等到过了期才消费：拒 challenge-expired，挑战仍是未用（按 now() 判断会收下）", async () => {
    const c = await beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S1, adapter });
    const verified = await verifyActionAuth(A, "follow-claim", { challengeId: c.challengeId, ...c.mockProof }, { session: S1, adapter });
    await db.as("test_migrator", (q) => q.query("update action_auth_challenges set expires_at = clock_timestamp() + interval '800 milliseconds' where id = $1", [c.challengeId]));
    const r = await reason(withSessionWrite(A, async (q) => {
      const started = (await q.query<{ fresh: boolean }>("select expires_at > now() as fresh from action_auth_challenges where id = $1", [c.challengeId])).rows[0];
      expect(started?.fresh).toBe(true);
      await new Promise((done) => setTimeout(done, 1_200));
      await consumeActionAuth(q, A, verified, "follow-claim");
      return "written";
    }));
    expect(r).toBe("challenge-expired");
    expect((await row(c.challengeId))?.used_at).toBeNull();
  });

  // 地基修订 8 返修第 2 轮 F3：消费先锁住挑战那一行，锁到手之后才取时间。单连接上按语句顺序证明（两连接的"先持锁的回滚、等待者拿到锁时已过期"
  // 在 src/lib/db/run-gate-concurrency.test.ts，只在 TEST_POSTGRES_URL 上跑）：第一条碰这张表的语句就是 for update，之前没有任何语句取时间。
  it("返修第 2 轮 F3：consumeActionAuth 的第一条语句锁住这条挑战（for update），取时间的语句都在它之后；通行密钥、验证器都一样", async () => {
    const now = Date.UTC(2027, 0, 8, 15, 0, 0);
    const fixed = mockStepUp(SECRET, { now: () => now });
    for (const method of ["passkey", "totp"] as const) {
      const c = await beginActionAuth(B, "follow-redeem", { method }, { session: S2, adapter: fixed });
      const verified = await verifyActionAuth(B, "follow-redeem", { challengeId: c.challengeId, ...c.mockProof }, { session: S2, adapter: fixed });
      const seen: string[] = [];
      const r = await withSessionWrite(B, async (q) => {
        const spy = { query: (sql: string, params?: unknown[]) => (seen.push(sql), q.query(sql, params)) } as Queryable;
        await consumeActionAuth(spy, B, verified, "follow-redeem");
        return "written";
      });
      expect(r, method).toBe("written");
      const lockAt = seen.findIndex((sql) => /for update/i.test(sql));
      const firstClock = seen.findIndex((sql) => /clock_timestamp|now\(\)/i.test(sql));
      expect(lockAt, method).toBe(0);
      expect(firstClock, method).toBeGreaterThan(lockAt);
    }
  });

  it("返修第 2 轮 F3：锁到手时已经过期（等锁用延时代替）：拒 challenge-expired，挑战仍是未用", async () => {
    const c = await beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S1, adapter });
    const verified = await verifyActionAuth(A, "follow-claim", { challengeId: c.challengeId, ...c.mockProof }, { session: S1, adapter });
    await db.as("test_migrator", (q) => q.query("update action_auth_challenges set expires_at = clock_timestamp() + interval '800 milliseconds' where id = $1", [c.challengeId]));
    const r = await reason(withSessionWrite(A, async (q) => {
      const slow = {
        query: async (sql: string, params?: unknown[]) => {
          const out = await q.query(sql, params);
          if (/for update/i.test(sql)) await new Promise((done) => setTimeout(done, 1_200));
          return out;
        },
      } as Queryable;
      await consumeActionAuth(slow, A, verified, "follow-claim");
      return "written";
    }));
    expect(r).toBe("challenge-expired");
    expect((await row(c.challengeId))?.used_at).toBeNull();
  });

  // 地基修订 8 返修第 2 轮 F5：验证器动态码的去重摘要（只有百万种取值）后台角色读不到，调试读回也不带这一列；网页事务的去重照旧。
  it("返修第 2 轮 F5：后台角色读不到 proof_digest（列授权，不分范围），其余列照常可读", async () => {
    const fixed = mockStepUp(SECRET, { now: () => Date.UTC(2027, 0, 9, 15, 0, 0) });
    const c = await beginActionAuth(A, "follow-claim", { method: "totp" }, { session: S1, adapter: fixed });
    expect(await act(A, await verifyActionAuth(A, "follow-claim", { challengeId: c.challengeId, ...c.mockProof }, { session: S1, adapter: fixed }))).toBe("written");
    expect((await row(c.challengeId))?.proof_digest).toMatch(/^[0-9a-f]{64}$/);
    const denied = await db.as("test_worker", (q) => q.query("select proof_digest from action_auth_challenges where id = $1", [c.challengeId])).then(() => "read", (e: unknown) => String(e));
    expect(denied).toMatch(/permission denied/);
    expect(await db.as("test_worker", (q) => q.query("select * from action_auth_challenges where id = $1", [c.challengeId])).then(() => "read", (e: unknown) => String(e))).toMatch(/permission denied/);
    const visible = await db.as("test_worker", async (q) => (await q.query<{ used: boolean }>("select used_at is not null as used from action_auth_challenges where id = $1", [c.challengeId])).rows[0]);
    expect(visible).toEqual({ used: true });
  });
});

// 地基修订 8 返修（PR #92 r1 F1，发起人 2027-01-01 决定）：网页服务端在 manual-test 与 Vercel Production 用真实 Privy 适配器核验本次操作认证，
// 缺应用密钥失败即拒，绝不落到 Mock（Mock 传输没有响应脚本，真实 Privy 登录的人永远过不了）；Mock 只在 ADAPTER_MODE=mock（CI、自动测试）。
describe("本次操作认证按部署选 Privy 适配器（F1）", () => {
  const USER = "did:privy:" + "e".repeat(25);
  const session = { via: "privy" as const, ref: "e".repeat(64), accessToken: "user-access-token" };
  const APP = { NEXT_PUBLIC_PRIVY_APP_ID: "app_test_0001", PRIVY_APP_SECRET: "app-secret-value" };
  const production = { VERCEL_ENV: "production", AUTH_ADAPTER: "privy", ...APP };
  const manualTest = { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "manual-test", AUTH_ADAPTER: "privy", ...APP };

  it("Vercel Production（ADAPTER_MODE 不设，也不看它）与 manual-test 预览：Privy 是真实的；CI、普通预览、本机、显式 mock 的 manual-test 才是 Mock", () => {
    expect(effectiveMode("privy", production)).toBe("real");
    expect(effectiveMode("privy", { ...production, ADAPTER_MODE: "mock" })).toBe("real");
    expect(effectiveMode("privy", manualTest)).toBe("real");
    expect(effectiveMode("privy", { ...manualTest, ADAPTER_MODE: "sandbox" })).toBe("real");
    expect(effectiveMode("privy", { ...manualTest, ADAPTER_MODE: "mock" })).toBe("mock");
    expect(effectiveMode("privy", { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "feature", ...APP })).toBe("mock");
    expect(effectiveMode("privy", { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "integration", ...APP })).toBe("mock");
    expect(effectiveMode("privy", { CI: "true", ADAPTER_MODE: "mock", ...APP })).toBe("mock");
    expect(effectiveMode("privy", {})).toBe("mock");
    // 只动 Privy：别的适配器在 Vercel Production 照旧是 Mock（网页不调它们）。
    expect(effectiveMode("exchange", production)).toBe("mock");
    expect(effectiveMode("chain", manualTest)).toBe("mock");
  });

  // 地基修订 8 返修第 2 轮 F2：GitHub CI 里模拟 Vercel Production、且显式 ADAPTER_MODE=mock，Privy 按 Mock（共用的外呼闸随之不放行）；
  // 只有 CI=true 与 GITHUB_ACTIONS=true 同时成立才算 GitHub CI，真正的 Vercel 生产（VERCEL=1、没有 GITHUB_ACTIONS）仍一律真实。
  it("返修第 2 轮 F2：GitHub CI 里模拟 Vercel Production 且显式 ADAPTER_MODE=mock 才按 Mock；真正的 Vercel 生产仍一律真实", () => {
    const ci = { ...production, CI: "true", GITHUB_ACTIONS: "true" };
    expect(effectiveMode("privy", { ...ci, ADAPTER_MODE: "mock" })).toBe("mock");
    expect(githubCiMock({ ...ci, ADAPTER_MODE: "mock" })).toBe(true);
    expect(effectiveMode("privy", ci)).toBe("real");
    expect(effectiveMode("privy", { ...ci, ADAPTER_MODE: "sandbox" })).toBe("real");
    expect(effectiveMode("privy", { ...production, CI: "true", ADAPTER_MODE: "mock" })).toBe("real");
    expect(effectiveMode("privy", { ...production, GITHUB_ACTIONS: "true", ADAPTER_MODE: "mock" })).toBe("real");
    expect(effectiveMode("privy", { ...production, CI: "1", GITHUB_ACTIONS: "true", ADAPTER_MODE: "mock" })).toBe("real");
    expect(effectiveMode("privy", { ...ci, VERCEL: "1", ADAPTER_MODE: "mock" })).toBe("real");
    expect(effectiveMode("privy", { ...production, VERCEL: "1", ADAPTER_MODE: "mock" })).toBe("real");
    // GitHub CI 里模拟 Vercel Production：Mock 的 Privy 不发真实外呼，也就不需要应用密钥。
    const adapters = adapterModes({ ...ci, ADAPTER_MODE: "mock" });
    expect(Object.values(adapters).every((m) => m === "mock")).toBe(true);
  });

  it("真实 Privy 缺应用密钥或应用编号：没有适配器，beginActionAuth、verifyActionAuth 都回 step-up-unavailable（503），不发请求、不落到 Mock", async () => {
    for (const env of [production, manualTest]) {
      expect(stepUpAdapterFor(session, env)?.kind).toBe("privy");
      expect(stepUpAdapterFor(session, { ...env, PRIVY_APP_SECRET: "" })).toBeNull();
      expect(stepUpAdapterFor(session, { ...env, PRIVY_APP_SECRET: undefined })).toBeNull();
      expect(stepUpAdapterFor(session, { ...env, NEXT_PUBLIC_PRIVY_APP_ID: undefined })).toBeNull();
    }
    const who = {
      viewer: { userId: USER, scope: "e2e-manual-test", via: "privy" as const, debug: false }, role: "follower" as const,
      follower: { id: "00000000-0000-4000-8000-0000000000e1", privyUserId: USER, signerAddress: "0x00000000000000000000000000000000000000d1", testAccount: false },
    };
    const none = stepUpAdapterFor(session, { ...production, PRIVY_APP_SECRET: undefined });
    const err = await beginActionAuth(who, "follow-claim", { method: "totp" }, { session, adapter: none }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActionAuthRejected);
    expect((err as InstanceType<typeof ActionAuthRejected>).reason).toBe("step-up-unavailable");
    expect((err as InstanceType<typeof ActionAuthRejected>).status).toBe(503);
  });

  it("Vercel Production 上真的经 Privy 接口核验（外呼闸放行、带应用密钥与用户令牌），Privy 通过才认、拒绝就不认", async () => {
    const saved = { VERCEL_ENV: process.env.VERCEL_ENV, ADAPTER_MODE: process.env.ADAPTER_MODE, RUNNER_ENV: process.env.RUNNER_ENV };
    const calls: Array<{ url: string; auth: string | null; token: string | null }> = [];
    let status = 200;
    vi.stubGlobal("fetch", async (url: string, init: { headers?: Record<string, string> }) => {
      calls.push({ url, auth: init.headers?.authorization ?? null, token: init.headers?.["privy-user-token"] ?? null });
      return new Response(JSON.stringify({ token: "mfa-token", expires_at: Math.floor(Date.now() / 1000) + 600, user: { id: USER } }), { status });
    });
    try {
      // 外呼闸（src/lib/adapters/http.ts#assertEgressAllowed）读进程的环境：照 Vercel Production 设，ADAPTER_MODE 不设。
      process.env.VERCEL_ENV = "production";
      delete process.env.ADAPTER_MODE;
      delete process.env.RUNNER_ENV;
      const adapter = stepUpAdapterFor(session, production);
      expect(adapter?.kind).toBe("privy");
      expect(await adapter?.verify({ userId: USER, session, challenge: "c".repeat(32), proof: { method: "totp", code: "123456" } })).toMatchObject({ ok: true });
      status = 401;
      expect(await adapter?.verify({ userId: USER, session, challenge: "c".repeat(32), proof: { method: "totp", code: "123456" } })).toEqual({ ok: false, reason: "proof-invalid" });
      // 返修第 2 轮 F4：Privy 回 5xx 是核验不了（503），不是凭证错误。
      status = 503;
      expect(await adapter?.verify({ userId: USER, session, challenge: "c".repeat(32), proof: { method: "totp", code: "123456" } })).toEqual({ ok: false, reason: "step-up-unavailable" });
      expect(calls).toHaveLength(3);
      expect(calls[0]?.url).toBe(`https://api.privy.io/v1/users/${encodeURIComponent(USER)}/mfa/totp/verification/verify`);
      expect(calls[0]?.auth).toMatch(/^Basic /);
      expect(calls[0]?.token).toBe("user-access-token");
    } finally {
      vi.unstubAllGlobals();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("本次操作认证的 Privy 适配器（脚本化的 Privy 多重验证接口）", () => {
  const USER = "did:privy:" + "c".repeat(25);
  const session = { via: "privy" as const, ref: "c".repeat(64), accessToken: "user-access-token" };
  const challenge = "privy-challenge-0000000000000001";
  const clientData = (c: string, type = "webauthn.get") => Buffer.from(JSON.stringify({ type, challenge: c, origin: "https://app.example.com" })).toString("base64url");
  const credential = (c: string, type?: string) => ({
    id: "cred", raw_id: "cred", type: "public-key" as const, client_extension_results: {},
    response: { authenticator_data: "ad", client_data_json: clientData(c, type), signature: "sig-1" },
  });
  const scripted = (responses: Record<string, { status: number; body: unknown }>) => {
    const calls: Array<{ key: string; headers: Record<string, string> | undefined; body: string | undefined }> = [];
    const privy = createPrivy(async (req) => {
      calls.push({ key: req.key, headers: req.headers, body: req.body });
      const r = responses[req.key];
      return r ? { status: r.status, headers: {}, text: JSON.stringify(r.body) } : { status: 500, headers: {}, text: "" };
    }, { real: true, appId: "app_test_0001", appSecret: "app-secret-value" });
    return { adapter: privyStepUp(privy), calls };
  };
  const ok = { status: 200, body: { token: "mfa-token", expires_at: Math.floor(Date.now() / 1000) + 600, user: { id: USER } } };

  it("通行密钥：init 的挑战原样交给浏览器；断言里的挑战对得上才去问 Privy，带应用密钥和用户令牌；Privy 通过才认", async () => {
    const { adapter, calls } = scripted({
      "POST privy /v1/users/mfa/passkey/verification/init": { status: 200, body: { options: { challenge, rp_id: "app.example.com" } } },
      "POST privy /v1/users/mfa/passkey/verification/verify": ok,
    });
    expect(await adapter.begin({ userId: USER, session, method: "passkey", relyingParty: "https://app.example.com" })).toEqual({ ok: true, challenge, options: { challenge, rp_id: "app.example.com" } });
    expect(calls[0]?.headers).toMatchObject({ "privy-user-token": "user-access-token", "privy-app-id": "app_test_0001" });
    expect(calls[0]?.headers?.authorization).toMatch(/^Basic /);
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ relying_party: "https://app.example.com" });
    expect(await adapter.verify({ userId: USER, session, challenge, proof: { method: "passkey", credential: credential(challenge) } })).toMatchObject({ ok: true });
    expect(calls).toHaveLength(2);
    expect(await adapter.verify({ userId: USER, session, challenge, proof: { method: "passkey", credential: credential("another-challenge-00000001") } })).toEqual({ ok: false, reason: "proof-invalid" });
    expect(await adapter.verify({ userId: USER, session, challenge, proof: { method: "passkey", credential: credential(challenge, "webauthn.create") } })).toEqual({ ok: false, reason: "proof-invalid" });
    expect(calls).toHaveLength(2);
  });

  it("Privy 拒绝、返回别的账号、令牌过期：都不认；缺应用密钥或没有用户令牌：step-up-unavailable，不发请求", async () => {
    const denied = scripted({ "POST privy /v1/users/mfa/totp/verification/verify": { status: 401, body: {} } });
    expect(await denied.adapter.verify({ userId: USER, session, challenge, proof: { method: "totp", code: "123456" } })).toEqual({ ok: false, reason: "proof-invalid" });
    const other = scripted({ "POST privy /v1/users/mfa/totp/verification/verify": { status: 200, body: { ...ok.body, user: { id: "did:privy:" + "d".repeat(25) } } } });
    expect(await other.adapter.verify({ userId: USER, session, challenge, proof: { method: "totp", code: "123456" } })).toEqual({ ok: false, reason: "proof-invalid" });
    const stale = scripted({ "POST privy /v1/users/mfa/totp/verification/verify": { status: 200, body: { ...ok.body, expires_at: 1 } } });
    expect(await stale.adapter.verify({ userId: USER, session, challenge, proof: { method: "totp", code: "123456" } })).toEqual({ ok: false, reason: "proof-invalid" });
    const calls: string[] = [];
    const noSecret = privyStepUp(createPrivy(async (req) => {
      calls.push(req.key);
      return { status: 200, headers: {}, text: JSON.stringify(ok.body) };
    }, { real: true, appId: "app_test_0001" }));
    expect(await noSecret.verify({ userId: USER, session, challenge, proof: { method: "totp", code: "123456" } })).toEqual({ ok: false, reason: "step-up-unavailable" });
    expect(await noSecret.begin({ userId: USER, session, method: "passkey", relyingParty: "https://app.example.com" })).toEqual({ ok: false, reason: "step-up-unavailable" });
    const withToken = scripted({ "POST privy /v1/users/mfa/totp/verification/verify": ok });
    expect(await withToken.adapter.verify({ userId: USER, session: { ...session, accessToken: null }, challenge, proof: { method: "totp", code: "123456" } })).toEqual({ ok: false, reason: "step-up-unavailable" });
    expect(await withToken.adapter.verify({ userId: USER, session: { ...session, via: "mock" }, challenge, proof: { method: "totp", code: "123456" } })).toEqual({ ok: false, reason: "step-up-unavailable" });
    expect(calls).toEqual([]);
    expect(withToken.calls).toEqual([]);
  });

  // 地基修订 8 返修第 2 轮 F4：Privy 超时或 5xx 是服务端这次核验不了，回 step-up-unavailable（503），不报成没开通强认证或凭证错误（403）。
  it("返修第 2 轮 F4：Privy 超时与 5xx：发挑战、核验都回 step-up-unavailable（503）；4xx 照旧 403", async () => {
    const answer = (res: { status: number; timedOut?: boolean }) => privyStepUp(createPrivy(async () => ({ status: res.status, headers: {}, text: res.status === 0 ? "" : "{}", ...(res.timedOut ? { timedOut: true } : {}) }), { real: true, appId: "app_test_0001", appSecret: "app-secret-value" }));
    for (const res of [{ status: 0, timedOut: true }, { status: 500 }, { status: 502 }, { status: 503 }, { status: 504 }]) {
      const a = answer(res);
      const label = JSON.stringify(res);
      expect(await a.begin({ userId: USER, session, method: "passkey", relyingParty: "https://app.example.com" }), label).toEqual({ ok: false, reason: "step-up-unavailable" });
      expect(await a.verify({ userId: USER, session, challenge, proof: { method: "passkey", credential: credential(challenge) } }), label).toEqual({ ok: false, reason: "step-up-unavailable" });
      expect(await a.verify({ userId: USER, session, challenge, proof: { method: "totp", code: "123456" } }), label).toEqual({ ok: false, reason: "step-up-unavailable" });
    }
    expect(new ActionAuthRejected("step-up-unavailable").status).toBe(503);
    for (const status of [400, 401, 403, 404]) {
      const a = answer({ status });
      expect(await a.begin({ userId: USER, session, method: "passkey", relyingParty: "https://app.example.com" }), String(status)).toEqual({ ok: false, reason: "no-strong-mfa" });
      expect(await a.verify({ userId: USER, session, challenge, proof: { method: "totp", code: "123456" } }), String(status)).toEqual({ ok: false, reason: "proof-invalid" });
    }
  });
});

// 地基修订 8 返修第 4 轮 F3：测试与预览网页角色删挑战也只删本人的。不带 where 的 delete 不套读策略（PostgreSQL 只在语句读到列时才套），
// 所以删策略自己要看 follower_id：以别的跟投人、发起人、system 身份或不绑定身份都删不到 A 的行。
describe("action_auth_challenges 的 e2e- 删除权限（test_web，返修第 4 轮 F3）", () => {
  let db: TestDb;
  const scope = "e2e-f3r4-delete";
  const A = "00000000-0000-4000-8000-00000000da01";
  const B = "00000000-0000-4000-8000-00000000db02";
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());
  const seed = (follower: string, challenge: string) => db.as("test_migrator", (q) => q.query(
    "insert into action_auth_challenges (scope, produced_by, follower_id, privy_user_id, session_ref, action, method, challenge, expires_at) values ($1, 'fixture', $2, 'did:privy:x', $3, 'follow-claim', 'passkey', $4, now() + interval '5 minutes')",
    [scope, follower, "s".repeat(64), challenge],
  ));
  const owners = () => db.as("test_migrator", async (q) => (await q.query<{ follower_id: string }>("select follower_id::text as follower_id from action_auth_challenges where scope = $1 order by follower_id", [scope])).rows.map((r) => r.follower_id));

  it("别的跟投人、发起人、system 或不绑定身份：不带 where、按范围、按编号都删不到 A 的挑战；A 只删得到自己的", async () => {
    await seed(A, "challenge-e2e-delete-a-000001");
    await seed(B, "challenge-e2e-delete-b-000001");
    for (const opts of [{ followerId: B }, { viewer: "owner" }, { viewer: "system" }, {}]) {
      for (const sql of ["delete from action_auth_challenges", `delete from action_auth_challenges where scope = '${scope}'`, `delete from action_auth_challenges where follower_id = '${A}'`]) {
        const n = await db.as("test_web", async (q) => (await q.query(sql)).rowCount ?? 0, { ...opts, commit: true });
        if (opts.followerId === B) continue;
        expect(n, `${JSON.stringify(opts)} ${sql}`).toBe(0);
      }
      expect(await owners(), JSON.stringify(opts)).toContain(A);
    }
    await seed(B, "challenge-e2e-delete-b-000002");
    expect(await db.as("test_web", async (q) => (await q.query("delete from action_auth_challenges")).rowCount, { followerId: A, commit: true })).toBe(1);
    expect(await owners()).toEqual([B]);
  });
});

describe("action_auth_challenges 的 live 行级权限（prod_web）", () => {
  let db: TestDb;
  const A = "00000000-0000-4000-8000-00000000fa01";
  const B = "00000000-0000-4000-8000-00000000fb02";
  beforeAll(async () => {
    db = await createTestDb("prod");
  }, 120_000);
  afterAll(() => db.close());
  const insert = (q: Queryable, follower: string, challenge: string, extra = "") =>
    rejected(q, `insert into action_auth_challenges (scope, produced_by, follower_id, privy_user_id, session_ref, action, method, challenge, expires_at${extra ? ", issued_at" : ""})
      values ('live', 'foundation.step-up', $1, 'did:privy:x', $2, 'follow-claim', 'passkey', $3, now() + interval '5 minutes'${extra})`, [follower, "s".repeat(64), challenge]);

  it("只能以数据库时间新建本人的挑战；别人读不到；只能把未用未过期的本人挑战记成已用（used_at 必须是数据库时间），改不了别的列", async () => {
    await db.as("prod_web", async (q) => {
      expect(await insert(q, A, "challenge-live-000000000001")).toBeNull();
      expect(await insert(q, B, "challenge-live-000000000002")).toMatch(/row-level security/);
      expect(await insert(q, A, "challenge-live-000000000003", ", now() - interval '1 minute'")).toMatch(/row-level security/);
      expect(await rejected(q, "update action_auth_challenges set challenge = 'x' where challenge = 'challenge-live-000000000001'")).toMatch(/permission denied/);
      expect(await rejected(q, "update action_auth_challenges set used_at = now() - interval '1 second', proof_digest = 'd' where challenge = 'challenge-live-000000000001'")).toMatch(/row-level security|violates check/);
      expect(await rejected(q, "update action_auth_challenges set used_at = clock_timestamp() + interval '1 minute', proof_digest = 'd' where challenge = 'challenge-live-000000000001'")).toMatch(/row-level security|violates check/);
      expect((await q.query("update action_auth_challenges set used_at = now(), proof_digest = 'd1' where challenge = 'challenge-live-000000000001' and used_at is null")).rowCount).toBe(1);
    }, { followerId: A });
    await db.as("prod_web", async (q) => {
      expect((await q.query("select 1 from action_auth_challenges where scope = 'live'")).rows).toHaveLength(0);
      expect((await q.query("update action_auth_challenges set used_at = now(), proof_digest = 'd2' where scope = 'live'")).rowCount).toBe(0);
    }, { followerId: B });
    await db.as("prod_web", async (q) => {
      // 用过的不能再记一次（重放）；过期的记不上。
      expect((await q.query("update action_auth_challenges set used_at = now(), proof_digest = 'd3' where challenge = 'challenge-live-000000000001'")).rowCount).toBe(0);
    }, { followerId: A });
    await db.as("prod_migrator", (q) => q.query(
      "insert into action_auth_challenges (scope, produced_by, follower_id, privy_user_id, session_ref, action, method, challenge, issued_at, expires_at) values ('live', 'fixture', $1, 'did:privy:x', $2, 'follow-claim', 'totp', 'challenge-live-expired-00001', now() - interval '6 minutes', now() - interval '1 minute')",
      [A, "s".repeat(64)],
    ));
    await db.as("prod_web", async (q) => {
      expect((await q.query("update action_auth_challenges set used_at = now(), proof_digest = 'd4' where challenge = 'challenge-live-expired-00001'")).rowCount).toBe(0);
      expect(await rejected(q, "delete from action_auth_challenges where scope = 'live'")).toBeNull();
      expect((await q.query("select 1 from action_auth_challenges where scope = 'live'")).rows.length).toBe(2);
    }, { followerId: A });
  });

  // 地基修订 8 返修第 3 轮 F3：消费时只按本人查去重（consumeActionAuth），网页角色的读权限也只到本人的行；发起人、system 身份没有"看全部"的分支。
  it("返修第 3 轮 F3：live 上以发起人或 system 身份读不到任何人的挑战与去重摘要，B 也读不到 A 的", async () => {
    await db.as("prod_migrator", (q) => q.query(
      `insert into action_auth_challenges (scope, produced_by, follower_id, privy_user_id, session_ref, action, method, challenge, issued_at, expires_at, used_at, proof_digest)
       values ('live', 'fixture', $1, 'did:privy:x', $2, 'follow-claim', 'totp', 'challenge-live-digest-00001', now(), now() + interval '5 minutes', now(), $3)`,
      [A, "s".repeat(64), "a".repeat(64)],
    ));
    const digests = (opts: { viewer?: string; followerId?: string }) =>
      db.as("prod_web", async (q) => (await q.query<{ proof_digest: string }>("select proof_digest from action_auth_challenges where scope = 'live' and proof_digest is not null")).rows.map((r) => r.proof_digest), opts);
    expect(await digests({ viewer: "owner" })).toEqual([]);
    expect(await digests({ viewer: "system" })).toEqual([]);
    expect(await digests({})).toEqual([]);
    expect(await digests({ followerId: B })).toEqual([]);
    expect(await digests({ viewer: "system", followerId: B })).toEqual([]);
    expect(await digests({ followerId: A })).toContain("a".repeat(64));
  });

  it("地基修订 8 返修 F3：事务开始时还没过期、事务里过了期：live 上记不成已用（策略按语句执行时刻看到期，不按事务开始时间）", async () => {
    await db.as("prod_migrator", (q) => q.query(
      "insert into action_auth_challenges (scope, produced_by, follower_id, privy_user_id, session_ref, action, method, challenge, issued_at, expires_at) values ('live', 'fixture', $1, 'did:privy:x', $2, 'follow-claim', 'totp', 'challenge-live-lapsing-00001', now(), clock_timestamp() + interval '800 milliseconds')",
      [A, "s".repeat(64)],
    ));
    await db.as("prod_web", async (q) => {
      expect((await q.query<{ fresh: boolean }>("select expires_at > now() as fresh from action_auth_challenges where challenge = 'challenge-live-lapsing-00001'")).rows[0]?.fresh).toBe(true);
      await new Promise((done) => setTimeout(done, 1_200));
      expect((await q.query("update action_auth_challenges set used_at = now(), proof_digest = 'd5' where challenge = 'challenge-live-lapsing-00001'")).rowCount).toBe(0);
    }, { followerId: A });
  });

  // 地基修订 8 返修第 2 轮 F3：consumeActionAuth 先 select … for update（要过 live 的读策略和消费策略的 USING），在 prod_web 上照常消费一次；
  // 用过的、过期的被策略滤掉，按原因回 challenge-used、challenge-expired。
  it("返修第 2 轮 F3：live 上 consumeActionAuth（先锁行再取时间）照常消费一次，重放拒 challenge-used，过期拒 challenge-expired", async () => {
    const ref = "s".repeat(64);
    const add = async (challenge: string, expired: boolean) => db.as("prod_migrator", async (q) => (await q.query<{ id: string }>(
      `insert into action_auth_challenges (scope, produced_by, follower_id, privy_user_id, session_ref, action, method, challenge, issued_at, expires_at)
       values ('live', 'fixture', $1, 'did:privy:x', $2, 'follow-claim', 'passkey', $3, now() - interval '${expired ? "6" : "0"} minutes', now() + interval '${expired ? "-1" : "5"} minutes') returning id::text as id`,
      [A, ref, challenge],
    )).rows[0]?.id as string);
    const who = { viewer: { userId: "did:privy:x", scope: "live", via: "privy" as const, debug: false }, role: "follower" as const, follower: { id: A, privyUserId: "did:privy:x", signerAddress: "0x00000000000000000000000000000000000000d1", testAccount: false } };
    const verified = (challengeId: string, digest: string) => Object.freeze({ challengeId, action: "follow-claim" as const, method: "passkey" as const, followerId: A, sessionRef: ref, digest });
    const fresh = await add("challenge-live-consume-00001", false);
    const expired = await add("challenge-live-consume-00002", true);
    const consume = (v: ReturnType<typeof verified>) => db.as("prod_web", (q) => consumeActionAuth(q, who, v, "follow-claim").then(() => "ok", (e: unknown) => (e instanceof ActionAuthRejected ? e.reason : String(e))), { followerId: A });
    expect(await consume(verified(fresh, "e".repeat(64)))).toBe("ok");
    expect(await consume(verified(fresh, "f".repeat(64)))).toBe("challenge-used");
    expect(await consume(verified(expired, "0".repeat(64)))).toBe("challenge-expired");
  });
});
