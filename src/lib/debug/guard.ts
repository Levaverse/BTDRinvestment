import "server-only";
import { sameSecret } from "@/lib/auth/cookie";
import { isProduction } from "@/lib/runtime";

// 调试入口的门（plan 3.1）：先判断环境，生产一律 404（令牌正确也是）；再看请求头 x-debug-token 是否等于 DEBUG_TOKEN，不对也是 404。
export function debugAllowed(request: Request): boolean {
  if (isProduction()) return false;
  return sameSecret(request.headers.get("x-debug-token"), process.env.DEBUG_TOKEN);
}

export const notFound = (): Response => new Response("Not Found", { status: 404, headers: { "cache-control": "no-store" } });
