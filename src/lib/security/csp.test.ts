import { describe, expect, it } from "vitest";
import { cspDirectives, contentSecurityPolicy } from "./csp";

describe("内容安全策略", () => {
  it("生产只放行自己和 Privy 的来源，不带 unsafe-eval", () => {
    const d = cspDirectives({ dev: false });
    expect(d["frame-src"]).toEqual(["https://auth.privy.io"]);
    expect(d["connect-src"]).toEqual(["'self'", "https://auth.privy.io", "https://*.rpc.privy.systems"]);
    expect(contentSecurityPolicy({ dev: false })).not.toContain("unsafe-eval");
    expect(d["frame-ancestors"]).toEqual(["'none'"]);
  });
});
