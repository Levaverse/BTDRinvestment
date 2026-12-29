import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loginMode, privyScope, privyViewerFrom, PRIVY_TEST_SCOPE } from "./session";

// a4 审计 F1（第三次审查 F10）、F2：Privy 身份的范围按部署环境选；有效令牌还要是登记过的账号才算登录。
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
const APP = "app_test_0001";
const USER = "did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa";
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
function mint(sub = USER): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "ES256", typ: "JWT" });
  const body = b64({ iss: "privy.io", aud: APP, sub, sid: "s1", iat: now - 10, exp: now + 600 });
  const sig = sign("sha256", Buffer.from(head + "." + body), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${head}.${body}.${sig}`;
}
const manualTest = { VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "manual-test", AUTH_ADAPTER: "privy", PRIVY_VERIFICATION_KEY: pem, NEXT_PUBLIC_PRIVY_APP_ID: APP };
const production = { VERCEL_ENV: "production", PRIVY_VERIFICATION_KEY: pem, NEXT_PUBLIC_PRIVY_APP_ID: APP };

describe("privyScope", () => {
  it("a4-F1 生产固定 live；manual-test 与本机用固定的 e2e- 测试范围", () => {
    expect(privyScope(production)).toBe("live");
    expect(privyScope(manualTest)).toBe(PRIVY_TEST_SCOPE);
    expect(privyScope({})).toBe(PRIVY_TEST_SCOPE);
    expect(PRIVY_TEST_SCOPE).toMatch(/^e2e-/);
  });
});

describe("privyViewerFrom", () => {
  it("a4-F2 有效令牌、账号已登记：按部署环境的范围放行", async () => {
    const asked: string[] = [];
    const admitted = async (scope: string, userId: string) => (asked.push(`${scope}|${userId}`), true);
    expect(await privyViewerFrom(mint(), manualTest, admitted)).toEqual({ userId: USER, scope: PRIVY_TEST_SCOPE, via: "privy", debug: false });
    expect(await privyViewerFrom(mint(), production, admitted)).toEqual({ userId: USER, scope: "live", via: "privy", debug: false });
    expect(asked).toEqual([`${PRIVY_TEST_SCOPE}|${USER}`, `live|${USER}`]);
  });
  it("a4-F2 有效令牌但账号没登记（登录 POST 因 400 人上限拒绝的）：不算登录", async () => {
    expect(await privyViewerFrom(mint(), manualTest, async () => false)).toBeNull();
    expect(await privyViewerFrom(mint(), production, async () => false)).toBeNull();
  });
  it("令牌无效、Mock 模式下：不查登记，直接没有身份", async () => {
    const never = async () => {
      throw new Error("不该查登记");
    };
    expect(await privyViewerFrom(mint().slice(0, -4) + "AAAA", manualTest, never)).toBeNull();
    expect(await privyViewerFrom(undefined, manualTest, never)).toBeNull();
    expect(await privyViewerFrom(mint(), { ...manualTest, AUTH_ADAPTER: "mock" }, never)).toBeNull();
  });
});

describe("loginMode", () => {
  const secret = "m".repeat(32);
  it("a4-F17 预览选了 Mock、缺或太短的 MOCK_SESSION_SECRET：登录暂不可用，不退到 Privy（即使配了应用编号）", () => {
    expect(loginMode({ VERCEL_ENV: "preview", NEXT_PUBLIC_PRIVY_APP_ID: APP })).toBe("unavailable");
    expect(loginMode({ VERCEL_ENV: "preview", AUTH_ADAPTER: "mock", MOCK_SESSION_SECRET: "short", NEXT_PUBLIC_PRIVY_APP_ID: APP })).toBe("unavailable");
  });
  it("Mock 可用时是 Mock；选了 Privy 且有应用编号才是 Privy；生产固定 Privy", () => {
    expect(loginMode({ VERCEL_ENV: "preview", MOCK_SESSION_SECRET: secret, NEXT_PUBLIC_PRIVY_APP_ID: APP })).toBe("mock");
    expect(loginMode({ VERCEL_ENV: "preview", AUTH_ADAPTER: "privy", NEXT_PUBLIC_PRIVY_APP_ID: APP, MOCK_SESSION_SECRET: secret })).toBe("privy");
    expect(loginMode({ VERCEL_ENV: "preview", AUTH_ADAPTER: "privy" })).toBe("unavailable");
    expect(loginMode({ VERCEL_ENV: "production", AUTH_ADAPTER: "mock", MOCK_SESSION_SECRET: secret, NEXT_PUBLIC_PRIVY_APP_ID: APP })).toBe("privy");
  });
});
