// 部署环境只看 VERCEL_ENV（Vercel 预览的 NODE_ENV 也是 production）；生产 runner 由 systemd 设 RUNNER_ENV=production。
export type DeployEnv = "production" | "preview" | "local";

type Env = Record<string, string | undefined>;

export function deployEnv(env: Env = process.env): DeployEnv {
  if (env.VERCEL_ENV === "production" || env.RUNNER_ENV === "production") return "production";
  if (env.VERCEL_ENV === "preview") return "preview";
  return "local";
}

export const isProduction = (env: Env = process.env): boolean => deployEnv(env) === "production";

/** 部署的提交号：Vercel 给 VERCEL_GIT_COMMIT_SHA；runner 由 deploy.sh 写进 RUNNER_REVISION。 */
export function revision(env: Env = process.env): string | null {
  return env.VERCEL_GIT_COMMIT_SHA || env.RUNNER_REVISION || null;
}

/** 生产固定 live；其余环境的范围由 Mock 登录的签名 Cookie 或调试接口给出。 */
export const LIVE_SCOPE = "live";
export const E2E_SCOPE = /^e2e-[a-z0-9][a-z0-9-]{2,90}$/;

export function isE2eScope(scope: unknown): scope is string {
  return typeof scope === "string" && E2E_SCOPE.test(scope);
}

export function isKnownScope(scope: unknown): scope is string {
  return scope === LIVE_SCOPE || isE2eScope(scope);
}
