// 内容安全策略（PV-10）：只放行自己和 Privy 需要的来源。dev 模式多放 'unsafe-eval'（Next 开发服务器要用）。
//
// 严格版（第四次审查 F24）：传入每个请求新生成的 nonce 时，脚本只认 'self' 加这个 nonce（'strict-dynamic' 让带 nonce 的脚本再加载的脚本可用），
// 不再放行任意内联脚本 'unsafe-inline'。Next.js 按请求头里的 CSP 给自己的内联脚本加 nonce，所以 nonce 要由 proxy.ts 每个请求生成，
// 同时写进请求头和响应头（node_modules/next/dist/docs/app/guides/content-security-policy.md）；页面要动态渲染。
// 页面的 nonce 由 src/proxy.ts 生成。不传 nonce 时（接口等不经 proxy.ts 的响应，由 next.config.ts 设响应头）脚本只认 'self'，
// 同样不放行任何内联脚本：这些响应不是页面，不需要内联脚本。
export const PRIVY_FRAME_SOURCES = ["https://auth.privy.io"] as const;
export const PRIVY_CONNECT_SOURCES = ["https://auth.privy.io", "https://*.rpc.privy.systems"] as const;

/** nonce 只认 base64 或 base64url，长度 16 到 128；别的写法（含引号、空格、分号）会拆坏整条策略，直接拒绝。 */
const NONCE = /^[A-Za-z0-9+/_-]{16,128}={0,2}$/;

export class InvalidNonceError extends Error {
  constructor() {
    super("CSP nonce 写法不对");
    this.name = "InvalidNonceError";
  }
}

export function cspDirectives({ dev, nonce }: { dev: boolean; nonce?: string }): Record<string, string[]> {
  if (nonce !== undefined && !NONCE.test(nonce)) throw new InvalidNonceError();
  const scripts = nonce !== undefined ? ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"] : ["'self'"];
  return {
    "default-src": ["'self'"],
    "script-src": [...scripts, ...(dev ? ["'unsafe-eval'"] : [])],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:"],
    "font-src": ["'self'"],
    "frame-src": [...PRIVY_FRAME_SOURCES],
    "connect-src": ["'self'", ...PRIVY_CONNECT_SOURCES, ...(dev ? ["ws:"] : [])],
    "frame-ancestors": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "object-src": ["'none'"],
  };
}

export function contentSecurityPolicy(opts: { dev: boolean; nonce?: string }): string {
  return Object.entries(cspDirectives(opts))
    .map(([name, values]) => `${name} ${values.join(" ")}`)
    .join("; ");
}

/** 给 proxy.ts 用：每个请求一个新的 nonce（16 字节随机数的 base64）。 */
export function newCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}
