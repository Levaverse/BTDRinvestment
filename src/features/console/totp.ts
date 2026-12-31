import { timingSafeEqual } from "node:crypto";
import { Secret, TOTP } from "otpauth";

// 动态码核验（plan 4.6）：按数据库生成的提交时间核验，前后各容许一个 30 秒周期。
// 只在 runner 里用（console.commands）；网页只把码存进 command_secrets，不核验。
export const TOTP_PERIOD_SECONDS = 30;
const PERIOD_MS = TOTP_PERIOD_SECONDS * 1000;
/** 早于容许范围、但在这么多个周期以内的码按"过期"记（提交时就过期）；更早的、或根本对不上的按"不对"记。 */
export const EXPIRED_LOOKBACK_PERIODS = 20;

export type CodeCheck = { kind: "match"; period: number } | { kind: "expired" } | { kind: "wrong" };

export const periodOf = (ms: number): number => Math.floor(ms / PERIOD_MS);

function sameCode(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function checkCode(secretBase32: string, code: string, submittedAtMs: number): CodeCheck {
  if (!/^\d{6}$/.test(code)) return { kind: "wrong" };
  const totp = new TOTP({ secret: Secret.fromBase32(secretBase32), digits: 6, period: TOTP_PERIOD_SECONDS, algorithm: "SHA1" });
  const at = (period: number) => totp.generate({ timestamp: period * PERIOD_MS });
  const p0 = periodOf(submittedAtMs);
  for (const p of [p0 - 1, p0, p0 + 1]) if (sameCode(at(p), code)) return { kind: "match", period: p };
  for (let d = 2; d <= EXPIRED_LOOKBACK_PERIODS; d++) if (sameCode(at(p0 - d), code)) return { kind: "expired" };
  return { kind: "wrong" };
}
