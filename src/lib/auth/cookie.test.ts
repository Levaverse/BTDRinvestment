import { describe, expect, it } from "vitest";
import { sameSecret, signPayload, verifyPayload } from "./cookie";

const SECRET = "s".repeat(40);

describe("签名 Cookie", () => {
  it("签名对得上才读得出来", () => {
    const token = signPayload({ a: 1 }, SECRET);
    expect(verifyPayload(token, SECRET)).toEqual({ a: 1 });
    expect(verifyPayload(token, "t".repeat(40))).toBeNull();
  });
  it("改了内容就作废", () => {
    const token = signPayload({ userId: "x", debug: false }, SECRET);
    const [body, mac] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ userId: "x", debug: true })).toString("base64url");
    expect(verifyPayload(`${forged}.${mac}`, SECRET)).toBeNull();
    expect(verifyPayload(`${body}.`, SECRET)).toBeNull();
  });
  it("密钥太短一律不认", () => {
    expect(verifyPayload(signPayload({ a: 1 }, "short"), "short")).toBeNull();
  });
  it("调试口令按常数时间比较，留空或填错都不等", () => {
    expect(sameSecret("abcdefghijklmnop", "abcdefghijklmnop")).toBe(true);
    expect(sameSecret("", "abcdefghijklmnop")).toBe(false);
    expect(sameSecret("abcdefghijklmnoq", "abcdefghijklmnop")).toBe(false);
    expect(sameSecret("abc", undefined)).toBe(false);
  });
});
