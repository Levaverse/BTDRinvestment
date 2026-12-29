import type { NextConfig } from "next";
import { contentSecurityPolicy } from "./src/lib/security/csp";

// 外壳只设安全响应头；构建由 Vercel 完成（附录 B.5）。
const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // 不让 next dev 往受保护的 AGENTS.md 里加升级提醒（板块不能改 package.json，也不能自己升级）；文档规则区块照常保留。
  experimental: { agentUpgrade: false },
  // 场景文件在运行时按名字读取：让 Vercel 把它们打进调试入口的函数包。
  outputFileTracingIncludes: {
    "/api/debug/run": ["./e2e/fixtures/scenarios/**/*.json"],
    "/api/debug/real-chain": ["./e2e/fixtures/scenarios/**/*.json"],
    "/debug": ["./e2e/fixtures/scenarios/**/*.json"],
  },
  // 页面的内容安全策略带每个请求的 nonce，由 src/proxy.ts 写（第四次审查 F24）；这里不再给页面设一份静态的，
  // 两份同时生效会取交集，静态那份没有 nonce，会把 Next.js 带 nonce 的脚本也拦下。
  // 接口不经 proxy.ts，这里给它们一份不带 nonce 的严格策略（脚本只认 'self'，不放行内联脚本）。
  async headers() {
    return [
      {
        source: "/api/:path*",
        headers: [{ key: "Content-Security-Policy", value: contentSecurityPolicy({ dev: process.env.NODE_ENV !== "production" }) }],
      },
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default nextConfig;
