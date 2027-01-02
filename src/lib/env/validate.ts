import { deployEnv } from "@/lib/runtime";
import { ENV_VARS } from "./spec";

type Env = Record<string, string | undefined>;

export type EnvProblem = { name: string; fatal: boolean; message: string };

/** 启动时的环境变量校验。只报变量名，不报值。 */
export function checkEnv(env: Env = process.env): EnvProblem[] {
  const problems: EnvProblem[] = [];
  const where = deployEnv(env);
  const onRunner = env.RUNNER_ENV === "production";
  const set = (name: string) => typeof env[name] === "string" && env[name] !== "";
  const manualTest = where === "preview" && env.VERCEL_GIT_COMMIT_REF === "manual-test";
  // 地基修订 8 返修 F1：PRIVY_APP_SECRET 网页服务端也要（本次操作认证），只许 Vercel Production 与 manual-test；别的预览、CI 照旧拒绝。
  const webAllowed = (v: (typeof ENV_VARS)[number]) =>
    (where === "production" && !onRunner && v.alsoOnWeb?.includes("production") === true) || (manualTest && v.alsoOnWeb?.includes("manual-test") === true);
  for (const v of ENV_VARS) {
    if (v.serverOnly && set("NEXT_PUBLIC_" + v.name)) {
      problems.push({ name: "NEXT_PUBLIC_" + v.name, fatal: true, message: "密钥变量不得以 NEXT_PUBLIC_ 开头：删掉这个变量" });
    }
    if (!set(v.name)) continue;
    if (v.neverInTests && !onRunner) {
      problems.push({ name: v.name, fatal: true, message: "这个变量只许在生产 runner 上设置：从本机、预览或 CI 的配置里删掉" });
    } else if (v.runnerOnly && !onRunner && where !== "local" && !webAllowed(v)) {
      problems.push({ name: v.name, fatal: true, message: "这个变量只属于生产 runner：从 Vercel 的配置里删掉" });
    }
  }
  if (set("DEBUG_TOKEN") && (env.DEBUG_TOKEN ?? "").length < 16) {
    problems.push({ name: "DEBUG_TOKEN", fatal: false, message: "调试口令至少 16 个字符，否则调试入口保持 404" });
  }
  if (set("MOCK_SESSION_SECRET") && (env.MOCK_SESSION_SECRET ?? "").length < 32) {
    problems.push({ name: "MOCK_SESSION_SECRET", fatal: false, message: "Mock 登录签名密钥至少 32 个字符，否则 Mock 登录不可用" });
  }
  if (env.ADAPTER_MODE && !["mock", "sandbox", "real"].includes(env.ADAPTER_MODE)) {
    problems.push({ name: "ADAPTER_MODE", fatal: true, message: "只能是 mock、sandbox 或 real" });
  }
  if (env.ADAPTER_MODE === "real" && !onRunner) {
    problems.push({ name: "ADAPTER_MODE", fatal: true, message: "real 只给生产 runner；预览与本机用 mock，manual-test 可用 sandbox" });
  }
  if (env.AUTH_ADAPTER && !["mock", "privy"].includes(env.AUTH_ADAPTER)) {
    problems.push({ name: "AUTH_ADAPTER", fatal: true, message: "只能是 mock 或 privy" });
  }
  // CI 和普通预览只用 Mock；sandbox（会真的调 EDGAR 等外部服务）和真实 Privy 登录只给 manual-test（plan 3.1、3.3、第 9 节，第四次审查 F26）。
  // 本机按计划也是 mock，设了别的只提醒：D1 探针等脚本显式读 .env.local，不经过这里。
  const ci = env.CI === "true" || env.GITHUB_ACTIONS === "true";
  const mockOnly = ci || (where === "preview" && !manualTest);
  if (env.ADAPTER_MODE === "sandbox" && !onRunner) {
    if (mockOnly) problems.push({ name: "ADAPTER_MODE", fatal: true, message: "CI 和普通预览只用 mock；sandbox 只给 manual-test 分支" });
    else if (where === "local") problems.push({ name: "ADAPTER_MODE", fatal: false, message: "本机按计划用 mock；sandbox 会发出真实外呼" });
  }
  if (env.AUTH_ADAPTER === "privy" && !onRunner) {
    if (mockOnly) problems.push({ name: "AUTH_ADAPTER", fatal: true, message: "CI 和普通预览只用 Mock 登录；privy 只给 manual-test 分支和生产" });
    else if (where === "local") problems.push({ name: "AUTH_ADAPTER", fatal: false, message: "本机按计划用 mock 登录" });
  }
  if (env.PREVIEW_SCHEMA_MODE && !["slots", "shared"].includes(env.PREVIEW_SCHEMA_MODE)) {
    problems.push({ name: "PREVIEW_SCHEMA_MODE", fatal: true, message: "只能是 slots、shared 或不设" });
  }
  if (set("LOCAL_DATABASE_ROLE") && where !== "local") {
    problems.push({ name: "LOCAL_DATABASE_ROLE", fatal: true, message: "只给本机复验库用：从部署的配置里删掉" });
  }
  return problems;
}

export function assertEnv(env: Env = process.env): void {
  const problems = checkEnv(env);
  for (const p of problems) console.warn(`[env] ${p.name}: ${p.message}`);
  const fatal = problems.filter((p) => p.fatal);
  if (fatal.length) throw new Error("环境变量校验没通过：" + fatal.map((p) => p.name).join("、"));
}
