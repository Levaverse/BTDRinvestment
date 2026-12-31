import { createPublicKey, verify, type KeyObject } from "node:crypto";

// Privy 访问令牌核验（PV-01）：只认 ES256；签发方 privy.io、应用编号、过期时间任一不对就拒绝；身份只认 sub（用户编号）。
export type TokenClaims = { userId: string; sessionId: string | null; expiresAt: number; issuedAt: number | null };
export type TokenResult = { ok: true; claims: TokenClaims } | { ok: false; reason: string };

export const PRIVY_ISSUER = "privy.io";
export const PRIVY_USER_ID = /^did:privy:[a-z0-9]{25}$/;

/** 公钥必须是 P-256 椭圆曲线（与 ES256 对得上）；类型对不上就拒绝，不回落成不校验（privy-key-ed25519）。 */
export function loadVerificationKey(pem: string | undefined): { ok: true; key: KeyObject } | { ok: false; reason: string } {
  if (!pem) return { ok: false, reason: "no-verification-key" };
  let key: KeyObject;
  try {
    key = createPublicKey(pem.includes("BEGIN") ? pem : `-----BEGIN PUBLIC KEY-----\n${pem}\n-----END PUBLIC KEY-----`);
  } catch {
    return { ok: false, reason: "bad-verification-key" };
  }
  return checkKeyType(key.asymmetricKeyType ?? "unknown", key.asymmetricKeyDetails?.namedCurve) ? { ok: true, key } : { ok: false, reason: "key-alg-mismatch" };
}

export function checkKeyType(type: string, curve: string | undefined): boolean {
  return type === "ec" && (curve === "prime256v1" || curve === "P-256");
}

function decodePart(part: string | undefined): Record<string, unknown> | null {
  if (!part) return null;
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function verifyAccessToken(token: string | undefined, opts: { key: KeyObject; appId: string | undefined; nowSeconds?: number }): TokenResult {
  if (!token) return { ok: false, reason: "no-token" };
  if (!opts.appId) return { ok: false, reason: "no-app-id" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const header = decodePart(parts[0]);
  const claims = decodePart(parts[1]);
  if (!header || !claims) return { ok: false, reason: "malformed" };
  if (header.alg !== "ES256") return { ok: false, reason: "alg-not-es256" };
  const signature = Buffer.from(parts[2] ?? "", "base64url");
  if (signature.length !== 64) return { ok: false, reason: "bad-signature" };
  const valid = verify("sha256", Buffer.from(parts[0] + "." + parts[1]), { key: opts.key, dsaEncoding: "ieee-p1363" }, signature);
  if (!valid) return { ok: false, reason: "bad-signature" };
  return checkClaims(claims, opts.appId, opts.nowSeconds ?? Math.floor(Date.now() / 1000));
}

/** 只看声明（签名已核过）：签发方、应用编号、过期时间、用户编号格式。 */
export function checkClaims(claims: Record<string, unknown>, appId: string, now: number): TokenResult {
  if (claims.iss !== PRIVY_ISSUER) return { ok: false, reason: "wrong-issuer" };
  const aud = claims.aud;
  if (!(aud === appId || (Array.isArray(aud) && aud.length === 1 && aud[0] === appId))) return { ok: false, reason: "wrong-audience" };
  if (typeof claims.exp !== "number" || claims.exp <= now) return { ok: false, reason: "expired" };
  if (typeof claims.sub !== "string" || !PRIVY_USER_ID.test(claims.sub)) return { ok: false, reason: "bad-subject" };
  return {
    ok: true,
    claims: {
      userId: claims.sub,
      sessionId: typeof claims.sid === "string" ? claims.sid : null,
      expiresAt: claims.exp,
      issuedAt: typeof claims.iat === "number" ? claims.iat : null,
    },
  };
}
