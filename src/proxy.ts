import { NextResponse, type NextRequest } from "next/server";
import { contentSecurityPolicy, newCspNonce } from "@/lib/security/csp";

// 严格内容安全策略（PV-10，第四次审查 F24）：每个页面请求生成一个新的 nonce，
// 同时写进请求头（Next.js 渲染时从请求头的 CSP 里取 nonce，给自己的内联脚本和脚本包加上）和响应头。
// 做法见 node_modules/next/dist/docs/app/guides/content-security-policy.md；页面必须动态渲染（根布局里调了 connection()）。
// 接口、静态文件、图片优化和预取不经这里：接口的严格 CSP（不带 nonce、不放行任何内联脚本）由 next.config.ts 的响应头给。
const isDev = () => process.env.NODE_ENV !== "production";

export function proxy(request: NextRequest) {
  const nonce = newCspNonce();
  const policy = contentSecurityPolicy({ dev: isDev(), nonce });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
