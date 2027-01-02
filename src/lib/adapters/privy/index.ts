import { isAddress } from "viem";
import type { Transport } from "../transport";
import { parseJson } from "../transport";
import { checkClaims, loadVerificationKey, verifyAccessToken, type TokenResult } from "./token";

// Privy 适配器（W-34，CR-002、CR-003、CR-005）：令牌核验、按用户编号查签名专用钱包、多重验证方式与登录邮箱。
// 不做转账和代付；查用户要应用密钥（PRIVY_APP_SECRET，只在 runner）。
export type PrivyUser = { userId: string; signerAddress: string | null; email: string | null; mfa: string[] };
export type LookupResult = { ok: true; user: PrivyUser; approvable: true } | { ok: false; reason: "not-found" | "no-signer-wallet" | "sms-only" | "no-mfa" | "no-email" | "lookup-failed" | "wrong-user"; user: PrivyUser | null };

/** 登录邮箱要能收信：一个 @、两边不含空白，域名里有点（plan 2.9 CR-005 的到账通知发到这里）。 */
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s.]{2,}$/;

/**
 * PV-02、PV-08：签名专用钱包在 linked_accounts 里（type wallet、wallet_client_type privy、chain_type ethereum）；要通行密钥或验证器，不接受短信；没有登录邮箱不批准。
 * 钱包地址必须是合法的 EVM 地址（之后要用它核验赎回签名），邮箱必须是能收信的地址；只是非空字符串不算（第四次审查 F23）。
 */
export function parseUser(body: unknown): PrivyUser | null {
  const b = body as { id?: unknown; linked_accounts?: unknown; mfa_methods?: unknown };
  if (typeof b?.id !== "string") return null;
  const linked = Array.isArray(b.linked_accounts) ? (b.linked_accounts as unknown[]).filter((a): a is Record<string, unknown> => !!a && typeof a === "object") : [];
  const wallet = linked.find((a) => a.type === "wallet" && a.wallet_client_type === "privy" && a.chain_type === "ethereum" && typeof a.address === "string" && isAddress(a.address, { strict: false }));
  const email = linked.find((a) => a.type === "email" && typeof a.address === "string" && EMAIL.test(a.address));
  const mfa = Array.isArray(b.mfa_methods) ? (b.mfa_methods as unknown[]).map((m) => (m && typeof m === "object" && typeof (m as { type?: unknown }).type === "string" ? (m as { type: string }).type : "")).filter(Boolean) : [];
  return { userId: b.id, signerAddress: (wallet?.address as string | undefined) ?? null, email: (email?.address as string | undefined) ?? null, mfa };
}

export function judgeUser(user: PrivyUser | null): LookupResult {
  if (!user) return { ok: false, reason: "not-found", user: null };
  if (!user.signerAddress) return { ok: false, reason: "no-signer-wallet", user };
  const strong = user.mfa.some((m) => m === "passkey" || m === "totp");
  if (!strong) return { ok: false, reason: user.mfa.includes("sms") ? "sms-only" : "no-mfa", user };
  if (!user.email) return { ok: false, reason: "no-email", user };
  return { ok: true, user, approvable: true };
}

/** PV-09 到 PV-13：控制台配置的核对（D1、E3 人工从控制台抄出来跑）。 */
export const validAllowedOrigins = (origins: string[]): boolean => origins.length > 0 && origins.every((o) => /^https:\/\/[a-z0-9.-]+$/.test(o) || /^http:\/\/localhost(:\d+)?$/.test(o));
export const validCookieConfig = (c: { httpOnlyCookies: boolean }): boolean => c.httpOnlyCookies === true;
export const noDelegatedSigners = (c: { sessionSigners: string[]; agentSigners: string[] }): boolean => c.sessionSigners.length === 0 && c.agentSigners.length === 0;
export const antibotOn = (c: { captcha: boolean; blockVoip: boolean; blockPlusEmail: boolean; blockTempEmail: boolean }): boolean => c.captcha && c.blockVoip && c.blockPlusEmail && c.blockTempEmail;

/** PV-14：到 400 个账号就拒绝新账号登录，老账号照常（数据库里的计数见 src/lib/auth/session.ts#admitAccount）。 */
export const admitByCount = (accountsSeen: number, existing: boolean, cap = 400): boolean => existing || accountsSeen < cap;

// ── 地基修订 8（follow 审查 r1 F11）：本次操作认证用到的 Privy 多重验证接口 ──
// 路径、请求头和返回形状取自本仓库锁定的 @privy-io/node 0.43.0 的类型与实现（resources/users/mfa/*）：
//   POST /v1/users/<编号>/mfa/passkey/verification/init   正文 {relying_party}      → {options: WebAuthn 认证选项（含 challenge）}
//   POST /v1/users/<编号>/mfa/passkey/verification/verify 正文 {credential}         → {token, expires_at, user}
//   POST /v1/users/<编号>/mfa/totp/verification/verify    正文 {code}               → {token, expires_at, user}
// 都要应用密钥（Basic 应用编号:应用密钥）与这位用户的访问令牌（privy-user-token 请求头）。没有 sms、email 的入口：本次操作认证不接受它们（plan 1.2）。
// 还没对真实接口核对过（见 docs/decisions/foundation.md"地基修订 8"）；缺应用密钥一律 unavailable，不回落成不核验。
export type PasskeyCredential = {
  id: string; raw_id: string; type: "public-key";
  response: { authenticator_data: string; client_data_json: string; signature: string; user_handle?: string };
  client_extension_results: Record<string, unknown>; authenticator_attachment?: string;
};
export type MfaInitResult = { ok: true; challenge: string; options: Record<string, unknown> } | { ok: false; reason: "unavailable" | "rejected" | "malformed" };
export type MfaVerifyResult = { ok: true; userId: string; expiresAt: number } | { ok: false; reason: "unavailable" | "rejected" | "malformed" | "wrong-user" };

export type PrivyAdapter = {
  readonly real: boolean;
  verifyAccessToken(token: string, nowSeconds?: number): TokenResult;
  lookupUser(userId: string): Promise<LookupResult>;
  mfaPasskeyInit(userId: string, userToken: string, relyingParty: string): Promise<MfaInitResult>;
  mfaPasskeyVerify(userId: string, userToken: string, credential: PasskeyCredential): Promise<MfaVerifyResult>;
  mfaTotpVerify(userId: string, userToken: string, code: string): Promise<MfaVerifyResult>;
};

/** Privy 多重验证完成后的返回：要有 token、还没过期的 expires_at（秒），user.id 正好是这位用户。 */
export function judgeMfaVerification(body: unknown, userId: string, nowSeconds: number): MfaVerifyResult {
  const b = body as { token?: unknown; expires_at?: unknown; user?: { id?: unknown } } | null;
  if (!b || typeof b.token !== "string" || b.token === "" || typeof b.expires_at !== "number" || typeof b.user?.id !== "string") return { ok: false, reason: "malformed" };
  if (b.user.id !== userId) return { ok: false, reason: "wrong-user" };
  if (b.expires_at <= nowSeconds) return { ok: false, reason: "rejected" };
  return { ok: true, userId, expiresAt: b.expires_at };
}

export function createPrivy(transport: Transport, opts: { real: boolean; appId?: string; appSecret?: string; verificationKey?: string }): PrivyAdapter {
  return {
    real: opts.real,
    verifyAccessToken(token, nowSeconds) {
      if (!opts.real) {
        // Mock 令牌：base64url(JSON 声明)，只核声明，不核签名；只在 Mock 模式下可用。
        try {
          const claims = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as Record<string, unknown>;
          return checkClaims(claims, opts.appId ?? "app_test_0001", nowSeconds ?? Math.floor(Date.now() / 1000));
        } catch {
          return { ok: false, reason: "malformed" };
        }
      }
      const key = loadVerificationKey(opts.verificationKey);
      if (!key.ok) return { ok: false, reason: key.reason };
      return verifyAccessToken(token, { key: key.key, appId: opts.appId, nowSeconds });
    },
    async lookupUser(userId) {
      if (opts.real && (!opts.appId || !opts.appSecret)) return { ok: false, reason: "lookup-failed", user: null };
      const auth: Record<string, string> = opts.real ? { authorization: "Basic " + Buffer.from(`${opts.appId}:${opts.appSecret}`).toString("base64"), "privy-app-id": opts.appId as string } : {};
      const res = await transport({ key: "GET privy /v1/users", method: "GET", url: `https://api.privy.io/v1/users/${encodeURIComponent(userId)}`, headers: auth, timeoutMs: 15_000 });
      if (res.status === 404) return { ok: false, reason: "not-found", user: null };
      if (res.status !== 200) return { ok: false, reason: "lookup-failed", user: null };
      const json = parseJson(res.text);
      const user = json.ok ? parseUser(json.value) : null;
      // 返回的账号编号必须正好是查的那一个：身份、签名钱包和邮箱要属于同一位申请人（plan 2.9，第二次审查 F5）。
      if (user && user.userId !== userId) return { ok: false, reason: "wrong-user", user: null };
      return judgeUser(user);
    },
    mfaPasskeyInit: async (userId, userToken, relyingParty) => {
      const res = await mfaPost("passkey/verification/init", userId, userToken, { relying_party: relyingParty });
      if (res === "unavailable") return { ok: false, reason: "unavailable" };
      if (res.status !== 200) return { ok: false, reason: "rejected" };
      const options = (res.body as { options?: unknown } | null)?.options as Record<string, unknown> | undefined;
      if (!options || typeof options !== "object" || typeof options.challenge !== "string" || options.challenge.length < 16) return { ok: false, reason: "malformed" };
      return { ok: true, challenge: options.challenge, options };
    },
    mfaPasskeyVerify: async (userId, userToken, credential) => mfaVerify("passkey/verification/verify", userId, userToken, { credential }),
    mfaTotpVerify: async (userId, userToken, code) => mfaVerify("totp/verification/verify", userId, userToken, { code }),
  };

  async function mfaPost(path: string, userId: string, userToken: string, body: unknown): Promise<"unavailable" | { status: number; body: unknown }> {
    if (!userToken || (opts.real && (!opts.appId || !opts.appSecret))) return "unavailable";
    const headers: Record<string, string> = { "content-type": "application/json", "privy-user-token": userToken };
    if (opts.real) Object.assign(headers, { authorization: "Basic " + Buffer.from(`${opts.appId}:${opts.appSecret}`).toString("base64"), "privy-app-id": opts.appId as string });
    const res = await transport({ key: `POST privy /v1/users/mfa/${path}`, method: "POST", url: `https://api.privy.io/v1/users/${encodeURIComponent(userId)}/mfa/${path}`, headers, body: JSON.stringify(body), timeoutMs: 15_000 });
    // 地基修订 8 返修第 2 轮 F4：超时（http.ts 回 status 0、timedOut）和 5xx 是 Privy 这次核验不了，回 unavailable（调用方报 step-up-unavailable，503），
    // 不当作"没开通强认证"或"凭证错误"（403）。
    if (res.timedOut === true || res.status === 0 || res.status >= 500) return "unavailable";
    const json = parseJson(res.text);
    return { status: res.status, body: json.ok ? json.value : null };
  }

  async function mfaVerify(path: string, userId: string, userToken: string, body: unknown): Promise<MfaVerifyResult> {
    const res = await mfaPost(path, userId, userToken, body);
    if (res === "unavailable") return { ok: false, reason: "unavailable" };
    if (res.status !== 200) return { ok: false, reason: "rejected" };
    return judgeMfaVerification(res.body, userId, Math.floor(Date.now() / 1000));
  }
}
