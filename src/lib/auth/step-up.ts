import "server-only";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { createAdapters } from "@/lib/adapters";
import { effectiveMode } from "@/lib/adapters/mode";
import type { PasskeyCredential, PrivyAdapter } from "@/lib/adapters/privy";
import { loadVerificationKey, verifyAccessToken } from "@/lib/adapters/privy/token";
import { requireReadCommitted } from "@/lib/contracts/follow-gate";
import type { Queryable } from "@/lib/db/types";
import { MOCK_USERS, PRIVY_COOKIE, SESSION_COOKIE } from "./identities";
import { bindingFor, mockLoginAvailable, withSessionWrite, withViewer, type FollowerRecord, type Resolved, type Viewer } from "./session";

// ── 地基修订 8（follow 审查 r1 F11）：动钱操作的本次操作认证（plan 1.2"登记跟投、赎回签名还要通行密钥或验证器，不接受短信"） ──
// 登录会话只证明"是这个账号"；W-35 登记、W-37 赎回另要这一次操作的强认证，由服务端核验，绑定账号、会话和操作：
//   1. beginActionAuth(跟投人, 操作, {method, relyingParty?})：在 action_auth_challenges 里记一条 5 分钟有效的一次性挑战
//      （跟投人、Privy 账号、会话摘要、操作、方式）；method 只收 passkey、totp，sms、email 和别的一律 method-not-allowed。
//      通行密钥的挑战由 Privy 的 passkey/verification/init 生成（WebAuthn 认证选项原样交给浏览器）；验证器的挑战由服务端随机生成。
//   2. 浏览器完成通行密钥或验证器之后，随登记或赎回请求带上 {challengeId, method, credential | code}。
//      verifyActionAuth(跟投人, 操作, 这一段)：挑战要是本人、本会话、本操作、同一方式、没用过、没过期（数据库时间）的；
//      通行密钥还要 clientDataJSON 里的 challenge 正好是这条挑战、type 是 webauthn.get；再由适配器核验（Privy 的 verify 接口，或 Mock 认证器）。
//      没带这一段（只登录了邮箱）→ step-up-required；唯一的例外是 Mock 会话且 Privy 适配器是 Mock、不是 Vercel Production（implicitMockActionAuthAllowed，返修第 2 轮 F1；
//      这时挑战不提前落库，由 consumeActionAuth 在写入事务里插入并消费，返修第 4 轮 F2）。网络核验在事务之外做。
//   3. consumeActionAuth(db, 跟投人, 已核验, 操作)：在写登记或赎回的同一个事务里把挑战记成已用（used_at = 这条语句执行时的数据库时间、proof_digest = 凭证摘要）；
//      挑战已用过 → challenge-used；同一个通行密钥签名已被这位跟投人用过、或 5 分钟内用过同一个验证器动态码 → proof-reused。事务回滚时挑战也不算用过。
// 赎回的签名专用钱包签名（W-30、W-37）照旧另行核对，这里不代替它。
// 适配器：Privy 登录用 privyStepUp（经 Privy 的多重验证接口，要应用密钥 PRIVY_APP_SECRET；缺了一律 step-up-unavailable，不回落成不核验）；
// Mock 登录用 mockStepUp（只在 Mock 登录可用时，生产里没有）：按 MOCK_STEP_UP_METHODS 判断开通了哪些方式，认证器由服务端代做（同赎回签名在 Mock 登录下由服务端代签），
// beginActionAuth 的返回里带 mockProof；核验照样要求挑战、会话、账号、操作都对得上，凭证改一个字节就不认。
export const ACTION_KINDS = ["follow-claim", "follow-redeem"] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];
export type StepUpMethod = "passkey" | "totp";
export type ActionAuthReason =
  | "step-up-required" | "method-not-allowed" | "method-not-enrolled" | "no-strong-mfa" | "step-up-unavailable"
  | "challenge-not-found" | "challenge-expired" | "challenge-used" | "proof-invalid" | "proof-reused";

export class ActionAuthRejected extends Error {
  readonly reason: ActionAuthReason;
  /** 接口回的状态码：服务端这次核验不了是 503，其余都是 403（没有通过本次操作认证）。 */
  readonly status: 403 | 503;
  constructor(reason: ActionAuthReason) {
    super(reason);
    this.reason = reason;
    this.status = reason === "step-up-unavailable" ? 503 : 403;
    this.name = "ActionAuthRejected";
  }
}

/** 这一次请求所在的会话：ref 是会话的摘要（Privy 是账号加令牌的 sid，Mock 是签名 Cookie），accessToken 只有 Privy 登录才有。 */
export type ActionSession = { via: "mock" | "privy"; ref: string; accessToken: string | null };
export type StepUpBegin = { ok: true; challenge: string; options: Record<string, unknown> | null } | { ok: false; reason: ActionAuthReason };
export type StepUpProof = { method: "passkey"; credential: PasskeyCredential } | { method: "totp"; code: string };
export type StepUpVerify = { ok: true; digest: string } | { ok: false; reason: ActionAuthReason };
export type StepUpAdapter = {
  readonly kind: "mock" | "privy";
  begin(input: { userId: string; session: ActionSession; method: StepUpMethod; relyingParty: string | null }): Promise<StepUpBegin>;
  verify(input: { userId: string; session: ActionSession; challenge: string; proof: StepUpProof }): Promise<StepUpVerify>;
  /** 只有 Mock：服务端代做认证器，给出这条挑战的凭证。 */
  mockAuthenticate?(input: { userId: string; session: ActionSession; method: StepUpMethod; challenge: string }): StepUpProof;
};

const sha256 = (x: string) => createHash("sha256").update(x).digest("hex");
const b64url = (buf: Buffer) => buf.toString("base64url");
const sameText = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const proofDigest = (proof: StepUpProof) => sha256(proof.method === "passkey" ? `passkey:${proof.credential.response.signature}` : `totp:${proof.code}`);

/** 通行密钥断言的 clientDataJSON：type 要是 webauthn.get、challenge 要正好是这条挑战。 */
export function assertionMatches(credential: PasskeyCredential, challenge: string): boolean {
  try {
    const data = JSON.parse(Buffer.from(credential.response.client_data_json, "base64url").toString("utf8")) as { type?: unknown; challenge?: unknown };
    return data.type === "webauthn.get" && typeof data.challenge === "string" && sameText(data.challenge, challenge);
  } catch {
    return false;
  }
}

// ── Privy ──
export function privyStepUp(privy: PrivyAdapter): StepUpAdapter {
  const guard = async <T,>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  };
  return {
    kind: "privy",
    begin: ({ userId, session, method, relyingParty }) => guard(async (): Promise<StepUpBegin> => {
      if (session.via !== "privy" || !session.accessToken) return { ok: false, reason: "step-up-unavailable" };
      if (method === "totp") return { ok: true, challenge: b64url(randomBytes(32)), options: null };
      if (!relyingParty || !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(relyingParty)) return { ok: false, reason: "step-up-unavailable" };
      const init = await privy.mfaPasskeyInit(userId, session.accessToken, relyingParty);
      return init.ok ? { ok: true, challenge: init.challenge, options: init.options } : { ok: false, reason: init.reason === "rejected" ? "no-strong-mfa" : "step-up-unavailable" };
    }, { ok: false, reason: "step-up-unavailable" }),
    verify: ({ userId, session, challenge, proof }) => guard(async (): Promise<StepUpVerify> => {
      if (session.via !== "privy" || !session.accessToken) return { ok: false, reason: "step-up-unavailable" };
      if (proof.method === "passkey" && !assertionMatches(proof.credential, challenge)) return { ok: false, reason: "proof-invalid" };
      const r = proof.method === "passkey" ? await privy.mfaPasskeyVerify(userId, session.accessToken, proof.credential) : await privy.mfaTotpVerify(userId, session.accessToken, proof.code);
      if (r.ok) return { ok: true, digest: proofDigest(proof) };
      return { ok: false, reason: r.reason === "unavailable" ? "step-up-unavailable" : "proof-invalid" };
    }, { ok: false, reason: "step-up-unavailable" }),
  };
}

// ── Mock ──
/** Mock 登录的各身份开通了哪些多重验证方式（只有 passkey、totp 算强认证；sms 不算）。 */
export const MOCK_STEP_UP_METHODS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [MOCK_USERS.owner]: ["passkey"],
  [MOCK_USERS.follower]: ["passkey", "totp"],
  [MOCK_USERS.followerB]: ["passkey", "totp"],
  [MOCK_USERS.other]: [],
});

const mockCredentialId = (userId: string) => `mock-passkey-${sha256(userId).slice(0, 16)}`;
const mockSignature = (secret: string, userId: string, sessionRef: string, challenge: string) =>
  b64url(createHmac("sha256", secret).update(`mock-passkey|${userId}|${sessionRef}|${challenge}`).digest());

/** Mock 验证器的动态码：按 30 秒一步，由服务端密钥和账号推出 6 位数字（不是真实的 TOTP，只在 Mock 登录里用）。 */
export function mockTotpCode(secret: string, userId: string, atMs: number): string {
  const step = Math.floor(atMs / 30_000);
  const mac = createHmac("sha256", secret).update(`mock-totp|${userId}|${step}`).digest();
  return String(mac.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

/** Mock 通行密钥断言：clientDataJSON 带挑战，签名按服务端密钥绑定账号、会话与挑战。 */
export function mockPasskeyAssertion(secret: string, userId: string, sessionRef: string, challenge: string): PasskeyCredential {
  const id = mockCredentialId(userId);
  return {
    id, raw_id: id, type: "public-key", client_extension_results: {},
    response: {
      authenticator_data: b64url(Buffer.from(`mock-authenticator|${userId}`)),
      client_data_json: b64url(Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: "http://localhost" }))),
      signature: mockSignature(secret, userId, sessionRef, challenge),
    },
  };
}

export function mockStepUp(secret: string, opts: { enrolled?: Readonly<Record<string, readonly string[]>>; now?: () => number } = {}): StepUpAdapter {
  const enrolled = opts.enrolled ?? MOCK_STEP_UP_METHODS;
  const now = opts.now ?? Date.now;
  return {
    kind: "mock",
    begin: async ({ userId, session, method }) => {
      if (session.via !== "mock") return { ok: false, reason: "step-up-unavailable" };
      const methods = enrolled[userId] ?? [];
      if (!methods.some((m) => m === "passkey" || m === "totp")) return { ok: false, reason: "no-strong-mfa" };
      if (!methods.includes(method)) return { ok: false, reason: "method-not-enrolled" };
      const challenge = b64url(randomBytes(32));
      const options = method === "passkey" ? { challenge, rpId: "localhost", userVerification: "required", allowCredentials: [{ id: mockCredentialId(userId), type: "public-key" }] } : null;
      return { ok: true, challenge, options };
    },
    verify: async ({ userId, session, challenge, proof }) => {
      if (session.via !== "mock") return { ok: false, reason: "step-up-unavailable" };
      if (!(enrolled[userId] ?? []).includes(proof.method)) return { ok: false, reason: "method-not-enrolled" };
      if (proof.method === "passkey") {
        const c = proof.credential;
        const ok = assertionMatches(c, challenge) && c.id === mockCredentialId(userId) && sameText(c.response.signature, mockSignature(secret, userId, session.ref, challenge));
        return ok ? { ok: true, digest: proofDigest(proof) } : { ok: false, reason: "proof-invalid" };
      }
      const t = now();
      const ok = [t - 30_000, t, t + 30_000].some((at) => sameText(proof.code, mockTotpCode(secret, userId, at)));
      return ok ? { ok: true, digest: proofDigest(proof) } : { ok: false, reason: "proof-invalid" };
    },
    mockAuthenticate: ({ userId, session, method, challenge }) =>
      method === "passkey" ? { method, credential: mockPasskeyAssertion(secret, userId, session.ref, challenge) } : { method, code: mockTotpCode(secret, userId, now()) },
  };
}

// ── 会话与适配器的选择 ──
/** 从这一次请求的 Cookie 得出会话摘要（和 currentViewer 同一个来源）；Privy 令牌没有 sid、或不是这位用户的，返回 null。 */
export async function currentActionSession(viewer: Viewer, env: Record<string, string | undefined> = process.env): Promise<ActionSession | null> {
  const { cookies } = await import("next/headers");
  const jar = await cookies();
  if (viewer.via === "mock") {
    const value = jar.get(SESSION_COOKIE)?.value;
    return value && mockLoginAvailable(env) ? { via: "mock", ref: sha256(`mock-session:${value}`), accessToken: null } : null;
  }
  const token = jar.get(PRIVY_COOKIE)?.value;
  const key = loadVerificationKey(env.PRIVY_VERIFICATION_KEY);
  if (!token || !key.ok) return null;
  const r = verifyAccessToken(token, { key: key.key, appId: env.NEXT_PUBLIC_PRIVY_APP_ID });
  if (!r.ok || r.claims.userId !== viewer.userId || !r.claims.sessionId) return null;
  return { via: "privy", ref: sha256(`privy-session:${r.claims.userId}:${r.claims.sessionId}`), accessToken: token };
}

/**
 * 这一次会话用哪个本次操作认证适配器（地基修订 8 返修 F1）：
 *   - Mock 登录：mockStepUp（只在 Mock 登录可用时，生产里没有）。
 *   - Privy 登录：Privy 适配器的真假由 src/lib/adapters/mode.ts#effectiveMode("privy") 定——Vercel Production 一律真实，
 *     manual-test 预览除非显式 ADAPTER_MODE=mock 也是真实，其余按 ADAPTER_MODE（CI 与自动测试只用 Mock）。
 *     真实时缺 NEXT_PUBLIC_PRIVY_APP_ID 或 PRIVY_APP_SECRET（只给服务端，发起人 2027-01-01 决定放进 manual-test 与 Vercel Production）
 *     返回 null，调用方拒绝为 step-up-unavailable（503）：失败即拒，不回落成 Mock。
 */
export function stepUpAdapterFor(session: ActionSession, env: Record<string, string | undefined> = process.env): StepUpAdapter | null {
  if (session.via === "mock") return mockLoginAvailable(env) && env.MOCK_SESSION_SECRET ? mockStepUp(env.MOCK_SESSION_SECRET) : null;
  const privy = createAdapters({ env }).privy;
  if (privy.real && (!env.NEXT_PUBLIC_PRIVY_APP_ID || !env.PRIVY_APP_SECRET)) return null;
  return privyStepUp(privy);
}

/**
 * 地基修订 8 返修第 2 轮 F1（调度会话 2027-01-02 决定，可撤回）：锁定用例 trading:follow-chain 用 Mock 会话直接调 W-35、W-37，不带 actionAuth、要求 201。
 * 只有同时满足下面几条，请求没带 actionAuth 才视为这个 Mock 会话已完成本次认证（服务端照常发挑战、由 Mock 认证器代做、完整核验并在写入事务里消费）：
 *   - 不是 Vercel Production（VERCEL_ENV 不是 production；生产上没有任何放行路径）；
 *   - Privy 适配器是 Mock（src/lib/adapters/mode.ts#effectiveMode("privy") 为 mock：manual-test、sandbox、Vercel Production 都是真实，一律不放行）；
 *   - Mock 登录可用，这次会话是 Mock 会话，认证适配器是 Mock（mockStepUp）。
 * 这个 Mock 账号仍要开通通行密钥或验证器（没开通照旧拒 no-strong-mfa）。带了 actionAuth 就照常完整核验（伪造、过期、复用仍拒）。
 */
export function implicitMockActionAuthAllowed(session: ActionSession, adapter: StepUpAdapter, env: Record<string, string | undefined> = process.env): boolean {
  if (env.VERCEL_ENV === "production") return false;
  if (effectiveMode("privy", env) !== "mock") return false;
  return mockLoginAvailable(env) && session.via === "mock" && adapter.kind === "mock" && typeof adapter.mockAuthenticate === "function";
}

// ── 给 follow 的三个入口 ──
type Follower = Resolved & { follower: FollowerRecord };
export type ActionAuthDeps = { session?: ActionSession | null; adapter?: StepUpAdapter | null; env?: Record<string, string | undefined> };
export type ActionAuthChallenge = {
  challengeId: string; action: ActionKind; method: StepUpMethod; challenge: string; expiresAt: string;
  options: Record<string, unknown> | null; mockProof?: StepUpProof;
};
export type VerifiedActionAuth = { readonly challengeId: string; readonly action: ActionKind; readonly method: StepUpMethod; readonly followerId: string; readonly sessionRef: string; readonly digest: string };

const METHOD = z.enum(["passkey", "totp"]);
const BeginBody = z.object({ method: z.string(), relyingParty: z.string().max(200).optional() });
const CredentialBody = z.object({
  id: z.string().min(1).max(1024), raw_id: z.string().min(1).max(1024), type: z.literal("public-key"),
  response: z.object({ authenticator_data: z.string().max(4096), client_data_json: z.string().max(4096), signature: z.string().min(1).max(4096), user_handle: z.string().max(1024).optional() }),
  client_extension_results: z.record(z.string(), z.unknown()), authenticator_attachment: z.string().max(64).optional(),
});
const ProofBody = z.object({ challengeId: z.string().uuid(), method: z.string(), credential: CredentialBody.optional(), code: z.string().regex(/^\d{6}$/).optional() });

async function resolveDeps(resolved: Follower, deps: ActionAuthDeps): Promise<{ session: ActionSession; adapter: StepUpAdapter }> {
  const env = deps.env ?? process.env;
  const session = deps.session === undefined ? await currentActionSession(resolved.viewer, env) : deps.session;
  if (!session) throw new ActionAuthRejected("step-up-unavailable");
  const adapter = deps.adapter === undefined ? stepUpAdapterFor(session, env) : deps.adapter;
  if (!adapter) throw new ActionAuthRejected("step-up-unavailable");
  return { session, adapter };
}

const isoOf = (v: unknown) => new Date(v instanceof Date ? v.getTime() : String(v)).toISOString();

/** 第 1 步：发一条本次操作的挑战。input 是请求正文里的 {method, relyingParty?}（通行密钥要 relyingParty，即页面的源）。 */
export async function beginActionAuth(resolved: Follower, action: ActionKind, input: unknown, deps: ActionAuthDeps = {}): Promise<ActionAuthChallenge> {
  const body = BeginBody.safeParse(input);
  const method = METHOD.safeParse(body.success ? body.data.method : undefined);
  if (!method.success) throw new ActionAuthRejected(body.success ? "method-not-allowed" : "step-up-required");
  const { session, adapter } = await resolveDeps(resolved, deps);
  const started = await adapter.begin({ userId: resolved.viewer.userId, session, method: method.data, relyingParty: body.success ? (body.data.relyingParty ?? null) : null });
  if (!started.ok) throw new ActionAuthRejected(started.reason);
  const row = await withSessionWrite(resolved, async (db) => (await db.query<{ id: string; expires_at: unknown }>(
    `insert into action_auth_challenges (scope, produced_by, follower_id, privy_user_id, session_ref, action, method, challenge, expires_at)
     values ($1, 'foundation.step-up', $2, $3, $4, $5, $6, $7, now() + interval '5 minutes') returning id, expires_at`,
    [resolved.viewer.scope, resolved.follower.id, resolved.viewer.userId, session.ref, action, method.data, started.challenge],
  )).rows[0]);
  if (!row) throw new Error("挑战没写进去");
  const out: ActionAuthChallenge = { challengeId: row.id, action, method: method.data, challenge: started.challenge, expiresAt: isoOf(row.expires_at), options: started.options };
  if (adapter.kind === "mock" && adapter.mockAuthenticate) out.mockProof = adapter.mockAuthenticate({ userId: resolved.viewer.userId, session, method: method.data, challenge: started.challenge });
  return out;
}

/**
 * 没带 actionAuth、且 implicitMockActionAuthAllowed 成立：按这个 Mock 账号开通的方式（先通行密钥，没有再验证器）照常向适配器要一条挑战、
 * 由 Mock 认证器代做，再经适配器完整核验（凭证绑定账号、会话与这条挑战）；账号没开通强认证时拒 no-strong-mfa。
 * 地基修订 8 返修第 4 轮 F2：这里不落库。挑战只记在 PENDING_IMPLICIT 里（键是返回的这个核验结果），
 * 由 consumeActionAuth 在写登记或赎回的同一个事务里先插入、再记成已用：门禁 409、运行已清理、写入失败时事务回滚，挑战也不留（W-35 至 W-37"拒绝时什么都不写"）。
 */
const PENDING_IMPLICIT = new WeakMap<VerifiedActionAuth, string>();

async function implicitMockActionAuth(resolved: Follower, action: ActionKind, deps: ActionAuthDeps): Promise<VerifiedActionAuth> {
  const env = deps.env ?? process.env;
  // 真实适配器（含生产）先判，缺 actionAuth 一律 403，不因会话或密钥缺失变成 503。
  if (env.VERCEL_ENV === "production" || effectiveMode("privy", env) !== "mock") throw new ActionAuthRejected("step-up-required");
  const { session, adapter } = await resolveDeps(resolved, deps).catch(() => {
    throw new ActionAuthRejected("step-up-required");
  });
  if (!implicitMockActionAuthAllowed(session, adapter, env) || !adapter.mockAuthenticate) throw new ActionAuthRejected("step-up-required");
  const userId = resolved.viewer.userId;
  let method: StepUpMethod = "passkey";
  let started = await adapter.begin({ userId, session, method, relyingParty: null });
  if (!started.ok && started.reason === "method-not-enrolled") {
    method = "totp";
    started = await adapter.begin({ userId, session, method, relyingParty: null });
  }
  if (!started.ok) throw new ActionAuthRejected(started.reason);
  const proof = adapter.mockAuthenticate({ userId, session, method, challenge: started.challenge });
  const checked = await adapter.verify({ userId, session, challenge: started.challenge, proof });
  if (!checked.ok) throw new ActionAuthRejected(checked.reason);
  const verified: VerifiedActionAuth = Object.freeze({ challengeId: randomUUID(), action, method, followerId: resolved.follower.id, sessionRef: session.ref, digest: checked.digest });
  PENDING_IMPLICIT.set(verified, started.challenge);
  return verified;
}

/**
 * 第 2 步：核验请求里带来的本次操作认证（input 是正文里的那一段；没带就是 undefined）。成功返回给 consumeActionAuth 的凭据。
 * 没带时：只有 implicitMockActionAuthAllowed（Mock 会话、Privy 适配器是 Mock、不是 Vercel Production）才按已完成认证处理，其余一律 step-up-required（403）。
 */
export async function verifyActionAuth(resolved: Follower, action: ActionKind, input: unknown, deps: ActionAuthDeps = {}): Promise<VerifiedActionAuth> {
  if (input === undefined || input === null) return implicitMockActionAuth(resolved, action, deps);
  const parsed = ProofBody.safeParse(input);
  if (!parsed.success) throw new ActionAuthRejected("step-up-required");
  const method = METHOD.safeParse(parsed.data.method);
  if (!method.success) throw new ActionAuthRejected("method-not-allowed");
  const proof: StepUpProof | null = method.data === "passkey"
    ? (parsed.data.credential ? { method: "passkey", credential: parsed.data.credential } : null)
    : (parsed.data.code ? { method: "totp", code: parsed.data.code } : null);
  if (!proof) throw new ActionAuthRejected("step-up-required");
  const { session, adapter } = await resolveDeps(resolved, deps);
  const row = await withViewer(bindingFor(resolved), async (db) => (await db.query<{ privy_user_id: string; session_ref: string; action: string; method: string; challenge: string; used: boolean; expired: boolean }>(
    `select privy_user_id, session_ref, action, method, challenge, used_at is not null as used, expires_at <= clock_timestamp() as expired
       from action_auth_challenges where scope = $1 and id::text = $2 and follower_id::text = $3`,
    [resolved.viewer.scope, parsed.data.challengeId, resolved.follower.id],
  )).rows[0], { readOnly: true });
  if (!row || row.privy_user_id !== resolved.viewer.userId || !sameText(row.session_ref, session.ref) || row.action !== action || row.method !== method.data) {
    throw new ActionAuthRejected("challenge-not-found");
  }
  if (row.used) throw new ActionAuthRejected("challenge-used");
  if (row.expired) throw new ActionAuthRejected("challenge-expired");
  const checked = await adapter.verify({ userId: resolved.viewer.userId, session, challenge: row.challenge, proof });
  if (!checked.ok) throw new ActionAuthRejected(checked.reason);
  return Object.freeze({ challengeId: parsed.data.challengeId, action, method: method.data, followerId: resolved.follower.id, sessionRef: session.ref, digest: checked.digest });
}

/**
 * 验证器动态码的重放只在这段时间里去重（地基修订 8 返修 F4）：动态码按 30 秒一步，各家核验时最多容忍前后几步（Privy 没公开，常见是前后 1 步），
 * 一份码能被接受的时长远短于 5 分钟；过了这段时间，同一位跟投人碰巧又生成同样的 6 位码是新的一份，照常收下。
 * 通行密钥的签名绑定了一次性挑战，不会合法地再出现，照旧永久只认一次（唯一索引 action_auth_passkey_once）。
 */
export const TOTP_REPLAY_WINDOW_SECONDS = 300;

/**
 * 第 3 步：在写登记或赎回的同一个事务里（跟投人身份）把挑战记成已用。用过、过期、换了人或操作都抛 ActionAuthRejected，调用方事务随之回滚。
 * 过期按这条语句执行时的数据库时间（clock_timestamp()）判断，不按事务开始时间（now()）：调用方可能先等跟投门禁的锁（withFollowClaimGate），
 * 等的时候挑战过了期，就不能再收（地基修订 8 返修 F3）。used_at 记的就是判断用的那一刻。
 * 先 select … for update 锁住这条挑战，锁到手之后的下一条语句才取时间（返修第 2 轮 F3）：先持锁的同一挑战的消费回滚、等待者拿到锁时已过期，照样拒 challenge-expired。
 * 验证器动态码：先取这位跟投人、这份码的事务级咨询锁，再查 TOTP_REPLAY_WINDOW_SECONDS 之内有没有用过同一份码（要 read committed，
 * 先提交的那一笔在锁之后的语句里看得见），用过拒绝 proof-reused；通行密钥由唯一索引挡住，撞上同样回 proof-reused。
 */
export async function consumeActionAuth(db: Queryable, resolved: Follower, verified: VerifiedActionAuth, action: ActionKind): Promise<void> {
  if (verified.action !== action || verified.followerId !== resolved.follower.id) throw new ActionAuthRejected("challenge-not-found");
  const scope = resolved.viewer.scope;
  // 返修第 4 轮 F2：Mock 隐式认证的挑战没有提前落库，在这个事务里先插入（和发挑战同一口径：本人、数据库时间、5 分钟有效），
  // 再照常锁行、消费；事务回滚时一起撤掉。重试同一个核验结果时已有这一行（上一次已提交）就不再插，下面按已用拒 challenge-used。
  const pending = PENDING_IMPLICIT.get(verified);
  if (pending !== undefined) {
    await db.query(
      `insert into action_auth_challenges (id, scope, produced_by, follower_id, privy_user_id, session_ref, action, method, challenge, expires_at)
       values ($1::uuid, $2, 'foundation.step-up', $3, $4, $5, $6, $7, $8, now() + interval '5 minutes') on conflict do nothing`,
      [verified.challengeId, scope, verified.followerId, resolved.viewer.userId, verified.sessionRef, action, verified.method, pending],
    );
  }
  // 地基修订 8 返修第 2 轮 F3：最先锁住这一行，锁到手之后才取时间（下面每条语句的 clock_timestamp() 都在这之后）。
  // 同一条挑战的另一笔消费先持锁时这里等着；它回滚后这里拿到的是未用的那一版，过期按拿到锁之后的时间重新判断，不能用等锁之前取的时刻。
  // live 上 FOR UPDATE 还要过消费策略的 USING（未用、未过期），过不了就没有这一行，最后按原因分辨。
  const locked = (await db.query<{ used: boolean }>(
    `select used_at is not null as used from action_auth_challenges
      where scope = $1 and id::text = $2 and follower_id::text = $3 and session_ref = $4 and action = $5 and method = $6
      for update`,
    [scope, verified.challengeId, verified.followerId, verified.sessionRef, action, verified.method],
  )).rows[0];
  if (locked?.used) throw new ActionAuthRejected("challenge-used");
  if (locked && verified.method === "totp") {
    await db.query("select pg_advisory_xact_lock(hashtextextended('action-auth-totp:' || $1 || ':' || $2 || ':' || $3, 0))", [scope, verified.followerId, verified.digest]);
    await requireReadCommitted(db);
    const reused = (await db.query(
      `select 1 from action_auth_challenges
        where scope = $1 and follower_id::text = $2 and method = 'totp' and proof_digest = $3 and used_at > clock_timestamp() - make_interval(secs => $4)
        limit 1`,
      [scope, verified.followerId, verified.digest, TOTP_REPLAY_WINDOW_SECONDS],
    )).rows[0];
    if (reused) throw new ActionAuthRejected("proof-reused");
  }
  let updated = 0;
  if (locked) {
    try {
      // 锁已在手：判断过期和记 used_at 用同一刻（clock_timestamp() 在 from 子查询里只算一次，取在拿到锁之后）。
      updated = (await db.query(
        `update action_auth_challenges c set used_at = t.at, proof_digest = $5
           from (select clock_timestamp() as at) t
          where c.scope = $1 and c.id::text = $2 and c.follower_id::text = $3 and c.session_ref = $4 and c.action = $6 and c.method = $7
            and c.used_at is null and c.expires_at > t.at`,
        [scope, verified.challengeId, verified.followerId, verified.sessionRef, verified.digest, action, verified.method],
      )).rowCount ?? 0;
    } catch (error) {
      if (error && typeof error === "object" && (error as { code?: string }).code === "23505") throw new ActionAuthRejected("proof-reused");
      throw error;
    }
  }
  if (updated === 1) return;
  const r = (await db.query<{ used: boolean }>("select used_at is not null as used from action_auth_challenges where scope = $1 and id::text = $2 and follower_id::text = $3", [scope, verified.challengeId, verified.followerId])).rows[0];
  throw new ActionAuthRejected(!r ? "challenge-not-found" : r.used ? "challenge-used" : "challenge-expired");
}
