import { createHmac, timingSafeEqual } from "node:crypto";

// 签名 Cookie：base64url(JSON) + "." + base64url(HMAC-SHA256)。只用于 Mock 登录与"可看调试页"标记，不放任何密钥。
const b64 = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

export function signPayload(payload: object, secret: string): string {
  const body = b64(JSON.stringify(payload));
  const mac = createHmac("sha256", secret).update(body).digest();
  return body + "." + b64(mac);
}

export function verifyPayload(token: string | undefined, secret: string | undefined): unknown {
  if (!token || !secret || secret.length < 32) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = createHmac("sha256", secret).update(parts[0]).digest();
  let given: Buffer;
  try {
    given = Buffer.from(parts[1], "base64url");
  } catch {
    return null;
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    return JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/** 比较口令：长度不同直接不等，长度相同时常数时间比较。 */
export function sameSecret(given: string | null | undefined, expected: string | undefined): boolean {
  if (!given || !expected || expected.length < 16) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
