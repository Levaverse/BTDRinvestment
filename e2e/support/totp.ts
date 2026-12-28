import { Secret, TOTP } from "otpauth";

// e2e 范围用的合成动态码密钥（只在测试场景里，与 e2e/fixtures/scenarios/console-*.json 的 data.totpSecret 相同；live 用 runner 上的 TOTP_SECRET）。
export const E2E_TOTP_SECRET = "KRUGS4ZANFZSAYJAONUW45DIMV2GSYZAONSWG4TFOQ";

const totp = new TOTP({ secret: Secret.fromBase32(E2E_TOTP_SECRET), digits: 6, period: 30, algorithm: "SHA1" });

/** 某一时刻的动态码（默认现在）；offsetSeconds 为负表示更早的时刻。 */
export function code(offsetSeconds = 0): string {
  return totp.generate({ timestamp: Date.now() + offsetSeconds * 1000 });
}

/** 一个肯定不对的码（与现在前后各两个周期的码都不同）。 */
export function wrongCode(): string {
  const near = new Set([-60, -30, 0, 30, 60].map((s) => code(s)));
  for (let i = 0; i < 1000; i++) {
    const c = String(100000 + ((i * 7919) % 900000));
    if (!near.has(c)) return c;
  }
  return "000000";
}
