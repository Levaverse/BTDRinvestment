import { existsSync } from "node:fs";

// 本机跑 Playwright 时读 .env.local 里的测试值（DEBUG_TOKEN 等）；CI 由 e2e 工作流的 env 给。
if (existsSync(".env.local") && typeof process.loadEnvFile === "function") process.loadEnvFile(".env.local");

export const debugToken = (): string => {
  const t = process.env.DEBUG_TOKEN;
  if (!t) throw new Error("e2e 需要 DEBUG_TOKEN（CI 取仓库 secret，本机取 .env.local）");
  return t;
};
