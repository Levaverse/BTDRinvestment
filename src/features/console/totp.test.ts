import { Secret, TOTP } from "otpauth";
import { describe, expect, it } from "vitest";
import { checkCode, periodOf, TOTP_PERIOD_SECONDS } from "./totp";

// 合成密钥，只在单元测试里用。
const SECRET = "JBSWY3DPEHPK3PXP";
const totp = new TOTP({ secret: Secret.fromBase32(SECRET), digits: 6, period: TOTP_PERIOD_SECONDS, algorithm: "SHA1" });
const codeAt = (ms: number) => totp.generate({ timestamp: ms });
const T = Date.parse("2027-01-11T15:00:10Z");
const P = TOTP_PERIOD_SECONDS * 1000;

describe("checkCode（plan 4.6：按提交时间核验，前后各容许一个周期）", () => {
  it("同一周期、前一周期、后一周期的码都算对，并给出占用的周期", () => {
    expect(checkCode(SECRET, codeAt(T), T)).toEqual({ kind: "match", period: periodOf(T) });
    expect(checkCode(SECRET, codeAt(T - P), T)).toEqual({ kind: "match", period: periodOf(T) - 1 });
    expect(checkCode(SECRET, codeAt(T + P), T)).toEqual({ kind: "match", period: periodOf(T) + 1 });
  });
  it("早两个周期以上的码按提交时就过期记", () => {
    expect(checkCode(SECRET, codeAt(T - 2 * P), T)).toEqual({ kind: "expired" });
    expect(checkCode(SECRET, codeAt(T - 10 * P), T)).toEqual({ kind: "expired" });
  });
  it("格式不对或对不上的码按不对记", () => {
    expect(checkCode(SECRET, "12345", T)).toEqual({ kind: "wrong" });
    expect(checkCode(SECRET, "abcdef", T)).toEqual({ kind: "wrong" });
    const good = codeAt(T);
    const other = String((Number(good) + 1) % 1_000_000).padStart(6, "0");
    expect(checkCode(SECRET, other, T).kind).not.toBe("match");
  });
});
