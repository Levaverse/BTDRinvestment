// 内容安全策略（PV-10）：只放行自己和 Privy 需要的来源。dev 模式多放 'unsafe-eval'（Next 开发服务器要用）。
export const PRIVY_FRAME_SOURCES = ["https://auth.privy.io"] as const;
export const PRIVY_CONNECT_SOURCES = ["https://auth.privy.io", "https://*.rpc.privy.systems"] as const;

export function cspDirectives({ dev }: { dev: boolean }): Record<string, string[]> {
  return {
    "default-src": ["'self'"],
    "script-src": ["'self'", "'unsafe-inline'", ...(dev ? ["'unsafe-eval'"] : [])],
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

export function contentSecurityPolicy(opts: { dev: boolean }): string {
  return Object.entries(cspDirectives(opts))
    .map(([name, values]) => `${name} ${values.join(" ")}`)
    .join("; ");
}
