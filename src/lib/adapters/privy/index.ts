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

export type PrivyAdapter = {
  readonly real: boolean;
  verifyAccessToken(token: string, nowSeconds?: number): TokenResult;
  lookupUser(userId: string): Promise<LookupResult>;
};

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
  };
}
