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

const { ActionAuthRejected, beginActionAuth, consumeActionAuth, mockPasskeyAssertion, mockStepUp, mockTotpCode, privyStepUp, stepUpAdapterFor, TOTP_REPLAY_WINDOW_SECONDS, verifyActionAuth } = await import("./step-up");
const { effectiveMode } = await import("@/lib/adapters/mode");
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
      expect(calls).toHaveLength(2);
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
});
