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

export function effectiveMode(name: AdapterName, env: Env = process.env): "mock" | "real" {
  const mode = adapterMode(env);
  if (mode === "real") return "real";
  if (mode === "sandbox" && SANDBOX_REAL.has(name)) return "real";
  return "mock";
}

export function adapterModes(env: Env = process.env): Record<AdapterName, "mock" | "real"> {
  return Object.fromEntries(ADAPTERS.map((name) => [name, effectiveMode(name, env)])) as Record<AdapterName, "mock" | "real">;
}
