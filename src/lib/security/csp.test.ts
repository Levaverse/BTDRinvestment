import { describe, expect, it } from "vitest";
import { cspDirectives, contentSecurityPolicy, InvalidNonceError, newCspNonce } from "./csp";

describe("内容安全策略", () => {
  it("生产只放行自己和 Privy 的来源，不带 unsafe-eval", () => {
    const d = cspDirectives({ dev: false });
    expect(d["frame-src"]).toEqual(["https://auth.privy.io"]);
    expect(d["connect-src"]).toEqual(["'self'", "https://auth.privy.io", "https://*.rpc.privy.systems"]);
    expect(contentSecurityPolicy({ dev: false })).not.toContain("unsafe-eval");
    expect(d["frame-ancestors"]).toEqual(["'none'"]);
  });
  // 第四次审查 F24 的 repro：不带 nonce 的写法（接口的响应头）也不放行任意内联脚本；页面的 nonce 由 src/proxy.ts 给。
  it("不带 nonce 时脚本只认 'self'，没有 'unsafe-inline'", () => {
    expect(cspDirectives({ dev: false })["script-src"]).toEqual(["'self'"]);
    expect(contentSecurityPolicy({ dev: false })).toMatch(/script-src 'self';/);
    expect(cspDirectives({ dev: true })["script-src"]).toEqual(["'self'", "'unsafe-eval'"]);
  });
});

// 第四次审查 F24（PV-10 严格 CSP）：带 nonce 时脚本只认 'self' 和这个 nonce，不放行任意内联脚本。
describe("严格 CSP（nonce）", () => {
  const nonce = newCspNonce();
  it("脚本来源是 'self'、'nonce-…'、'strict-dynamic'；没有 'unsafe-inline'、生产没有 'unsafe-eval'", () => {
    const d = cspDirectives({ dev: false, nonce });
    expect(d["script-src"]).toEqual(["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"]);
    expect(contentSecurityPolicy({ dev: false, nonce })).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic';/);
    expect(cspDirectives({ dev: true, nonce })["script-src"]).toContain("'unsafe-eval'");
  });
  it("Privy 的框架与连接来源不变（PV-10）", () => {
    const d = cspDirectives({ dev: false, nonce });
    expect(d["frame-src"]).toEqual(["https://auth.privy.io"]);
    expect(d["connect-src"]).toEqual(["'self'", "https://auth.privy.io", "https://*.rpc.privy.systems"]);
  });
  it("每次一个新的 nonce；写法不对（引号、空格、分号、太短）直接拒绝，不拼进策略", () => {
    expect(newCspNonce()).not.toBe(newCspNonce());
    expect(newCspNonce()).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    for (const bad of ["abc", "' 'unsafe-inline", "aaaaaaaaaaaaaaaa; script-src *", "a".repeat(200)]) {
      expect(() => cspDirectives({ dev: false, nonce: bad }), bad).toThrow(InvalidNonceError);
    }
  });
});
