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
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: contentSecurityPolicy({ dev: process.env.NODE_ENV !== "production" }) },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default nextConfig;
