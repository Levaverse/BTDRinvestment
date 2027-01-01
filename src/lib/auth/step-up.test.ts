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

const { ActionAuthRejected, beginActionAuth, consumeActionAuth, mockPasskeyAssertion, mockStepUp, mockTotpCode, privyStepUp, verifyActionAuth } = await import("./step-up");
const { withSessionWrite } = await import("./session");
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
  const row = (id: string) => db.as("test_worker", async (q) => (await q.query<{ used_at: unknown; proof_digest: string | null }>("select used_at, proof_digest from action_auth_challenges where id = $1", [id])).rows[0]);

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
    expect(await reason(verifyActionAuth(A, "follow-claim", undefined, { session: S1, adapter }))).toBe("step-up-required");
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

  it("过期的挑战（数据库时间）：核验拒 challenge-expired；核验之后才过期的，消费时拒", async () => {
    const c = await beginActionAuth(A, "follow-claim", { method: "passkey" }, { session: S1, adapter });
    const body = { challengeId: c.challengeId, ...c.mockProof };
    const verified = await verifyActionAuth(A, "follow-claim", body, { session: S1, adapter });
    await db.as("test_migrator", (q) => q.query("update action_auth_challenges set issued_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute' where id = $1", [c.challengeId]));
    expect(await reason(verifyActionAuth(A, "follow-claim", body, { session: S1, adapter }))).toBe("challenge-expired");
    expect(await reason(act(A, verified))).toBe("challenge-expired");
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
});
