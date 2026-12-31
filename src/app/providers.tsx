"use client";

import type { ReactNode } from "react";

// 全局 Provider 的位置。Privy 只在登录页按需加载（src/app/login/privy-login.tsx），这里不全局包，免得每页都拉取它的脚本。
export function Providers({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
