// Next.js 启动时调用一次：环境变量不合规就拒绝启动（只打印变量名）。
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { assertEnv } = await import("@/lib/env/validate");
  assertEnv();
}
