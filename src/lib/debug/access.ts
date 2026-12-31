import type { Viewer } from "@/lib/auth/session";

// /debug 的访问判断（plan 3.1、"最小真实链路"）。纯函数，页面传入当前环境与身份。
// - 生产：一律没有（404）。
// - Mock 登录、签名 Cookie 记着"可看调试页"：看这个运行范围的任务和真实链路记录，能跑场景、清理。
// - manual-test（预览、REAL_CHAIN_ENABLED=1）上用 Privy 真实登录的发起人：只读看各 e2e- 范围的真实链路记录（plan 要求"读回走 /debug 页面"，
//   而 manual-test 用 Privy 登录，没有 Mock 会话），不能跑场景。
// - 只带调试令牌请求头：页面可见，但没有会话范围，不显示记录。
export type DebugAccess = { kind: "none" } | { kind: "session"; scope: string } | { kind: "real-chain-owner" } | { kind: "header" };

export function debugAccess(input: { production: boolean; byHeader: boolean; viewer: Viewer | null; owner: boolean; env: { VERCEL_ENV?: string; REAL_CHAIN_ENABLED?: string } }): DebugAccess {
  if (input.production) return { kind: "none" };
  const v = input.viewer;
  if (v?.via === "mock" && v.debug) return { kind: "session", scope: v.scope };
  if (v?.via === "privy" && input.owner && input.env.VERCEL_ENV === "preview" && input.env.REAL_CHAIN_ENABLED === "1") return { kind: "real-chain-owner" };
  if (input.byHeader) return { kind: "header" };
  return { kind: "none" };
}
