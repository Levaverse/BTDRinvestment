// 适配器由环境变量选择，默认 Mock（plan 3.1"适配器"）。
//   mock：全部 Mock，任何真实外呼都抛错并计数（CI、PR 预览、本机）。
//   sandbox：manual-test 联调——EDGAR 走真实（只读、免费）、Privy 走测试应用、公链走测试网，其余仍是 Mock。
//   real：只在生产 runner（RUNNER_ENV=production）。
export type AdapterMode = "mock" | "sandbox" | "real";
export const ADAPTERS = ["exchange", "edgar", "inbox", "market", "llm", "mailer", "heartbeat", "clock", "privy", "chain"] as const;
export type AdapterName = (typeof ADAPTERS)[number];

type Env = Record<string, string | undefined>;

export function adapterMode(env: Env = process.env): AdapterMode {
  const value = env.ADAPTER_MODE;
  if (value === "real") return env.RUNNER_ENV === "production" ? "real" : "mock";
  if (value === "sandbox") return "sandbox";
  return "mock";
}

const SANDBOX_REAL = new Set<AdapterName>(["edgar", "privy", "chain"]);

/**
 * 地基修订 8 返修（PR #92 r1 F1，发起人 2027-01-01 决定网页服务端也拿 Privy 应用密钥核验本次操作认证）：
 * 网页服务端的 Privy 适配器按部署走真实，不跟着 ADAPTER_MODE 的默认值落到 Mock（Mock 传输没有响应脚本，真实 Privy 登录的人永远过不了二次认证）：
 *   - Vercel Production（VERCEL_ENV=production）：一律真实。生产里没有 Mock 登录，也就没有 Mock 的 Privy；
 *   - manual-test 预览（VERCEL_ENV=preview、VERCEL_GIT_COMMIT_REF=manual-test）：真实，除非显式设了 ADAPTER_MODE=mock；
 *   - 其余（CI、普通预览、本机、自动测试）：照旧按 ADAPTER_MODE（mock 或不设 → Mock；sandbox → 真实）。
 * 真实 Privy 缺应用编号或 PRIVY_APP_SECRET 时由调用方失败即拒（src/lib/auth/step-up.ts#stepUpAdapterFor），不回落成 Mock。
 * 返修第 2 轮 F2：GitHub CI（CI=true 且 GITHUB_ACTIONS=true）里模拟 Vercel Production 时，显式 ADAPTER_MODE=mock 就按 Mock
 * （CI 只用 Mock，不许真实外呼）；真正的 Vercel 生产没有这两个变量同时为 true，仍一律真实（VERCEL=1 时也不认这条例外）。
 */
export function githubCiMock(env: Env): boolean {
  return env.CI === "true" && env.GITHUB_ACTIONS === "true" && env.VERCEL !== "1" && env.ADAPTER_MODE === "mock";
}

function privyWebReal(env: Env): boolean {
  if (env.VERCEL_ENV === "production") return !githubCiMock(env);
  return env.VERCEL_ENV === "preview" && env.VERCEL_GIT_COMMIT_REF === "manual-test" && env.ADAPTER_MODE !== "mock";
}

export function effectiveMode(name: AdapterName, env: Env = process.env): "mock" | "real" {
  const mode = adapterMode(env);
  if (mode === "real") return "real";
  if (mode === "sandbox" && SANDBOX_REAL.has(name)) return "real";
  if (name === "privy" && privyWebReal(env)) return "real";
  return "mock";
}

export function adapterModes(env: Env = process.env): Record<AdapterName, "mock" | "real"> {
  return Object.fromEntries(ADAPTERS.map((name) => [name, effectiveMode(name, env)])) as Record<AdapterName, "mock" | "real">;
}
