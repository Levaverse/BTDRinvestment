import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig from "../next.config";
import { config, proxy } from "./proxy";

// 严格 CSP 的接线（第四次审查 F24，PV-10）：页面经 proxy.ts 拿到每个请求自己的 nonce，接口由 next.config.ts 给不带 nonce 的严格策略。
const policyOf = (res: Response) => res.headers.get("content-security-policy") ?? "";
const nonceOf = (policy: string) => /'nonce-([^']+)'/.exec(policy)?.[1];

describe("proxy.ts：每个页面请求一个新的 nonce", () => {
  it("响应头和交给渲染的请求头是同一条策略，x-nonce 就是策略里的 nonce；脚本没有 'unsafe-inline'", () => {
    const res = proxy(new NextRequest("https://btdr.invalid/login"));
    const policy = policyOf(res);
    const nonce = nonceOf(policy);
    expect(nonce).toBeTruthy();
    expect(policy).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
    expect(/script-src[^;]*'unsafe-inline'/.test(policy)).toBe(false);
    // NextResponse.next({ request: { headers } }) 把改过的请求头交给渲染：x-middleware-request-<名字>。
    expect(res.headers.get("x-middleware-request-content-security-policy")).toBe(policy);
    expect(res.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
  });
  it("生产不带 'unsafe-eval'；开发服务器带（React 开发版要用）", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(policyOf(proxy(new NextRequest("https://btdr.invalid/")))).not.toContain("unsafe-eval");
    vi.stubEnv("NODE_ENV", "development");
    expect(policyOf(proxy(new NextRequest("https://btdr.invalid/")))).toContain("'unsafe-eval'");
    vi.unstubAllEnvs();
  });
  it("两次请求的 nonce 不同", () => {
    const a = nonceOf(policyOf(proxy(new NextRequest("https://btdr.invalid/"))));
    const b = nonceOf(policyOf(proxy(new NextRequest("https://btdr.invalid/"))));
    expect(a).not.toBe(b);
  });
  it("页面都经过它；接口、静态文件、图片优化、favicon 不经过；预取请求不经过", () => {
    const [m] = config.matcher;
    const re = new RegExp(`^${m!.source}$`);
    for (const path of ["/", "/login", "/debug", "/invest", "/strategy", "/maintain"]) expect(re.test(path), path).toBe(true);
    for (const path of ["/api/health", "/api/debug/run", "/_next/static/chunks/a.js", "/_next/image", "/favicon.ico"]) expect(re.test(path), path).toBe(false);
    expect(m!.missing).toEqual([
      { type: "header", key: "next-router-prefetch" },
      { type: "header", key: "purpose", value: "prefetch" },
    ]);
  });
});

describe("next.config.ts 的响应头", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("不再给页面一份静态 CSP（会和带 nonce 的那份取交集）；接口有不带 nonce 的严格 CSP；其余安全头照旧", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const rules = await nextConfig.headers!();
    const all = rules.find((r) => r.source === "/:path*");
    expect(all?.headers.map((h) => h.key)).toEqual(["X-Content-Type-Options", "Referrer-Policy", "X-Frame-Options"]);
    const api = rules.find((r) => r.source === "/api/:path*");
    const csp = api?.headers.find((h) => h.key === "Content-Security-Policy")?.value ?? "";
    expect(csp).toMatch(/script-src 'self';/);
    expect(csp).not.toContain("unsafe-eval");
    expect(/script-src[^;]*'unsafe-inline'/.test(csp)).toBe(false);
    expect(csp).toContain("frame-ancestors 'none'");
  });
});
