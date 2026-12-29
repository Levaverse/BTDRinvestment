import "server-only";
import { poolFor, runTransaction, type TxContext, type TxOptions } from "./core";
import { chooseWebConnection, slotsActive } from "./slots";
import type { Queryable } from "./types";
import { isProduction } from "@/lib/runtime";

/** plan 第 6 节：这两个共享库部署的后台任务用 test_worker，不能回落到网页连接（test_web）。 */
export const SHARED_WORKER_BRANCHES = new Set(["integration", "manual-test"]);

// 后台任务的数据库连接（附录 B.2"密钥边界"）：读 WORKER_DATABASE_URL，只给服务端。
// 只有 PR 预览（只有 preview_web 一个登录，plan 3.1、第 6 节）与本机没设时回落到网页连接；
// 生产 runner、integration 与 manual-test 部署必须设，缺了就报错，不回落（a4 审计 F13）。
export function workerConnectionUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  if (isProduction(env)) {
    if (!env.WORKER_DATABASE_URL) throw new Error("生产 runner 必须设置 WORKER_DATABASE_URL");
    return env.WORKER_DATABASE_URL;
  }
  if (env.VERCEL_ENV === "preview" && SHARED_WORKER_BRANCHES.has(env.VERCEL_GIT_COMMIT_REF ?? "")) {
    if (!env.WORKER_DATABASE_URL) throw new Error(`${env.VERCEL_GIT_COMMIT_REF} 部署必须设置 WORKER_DATABASE_URL（test_worker），不回落到网页连接`);
    return env.WORKER_DATABASE_URL;
  }
  if (env.WORKER_DATABASE_URL && !slotsActive(env)) return env.WORKER_DATABASE_URL;
  return chooseWebConnection(env).url;
}

export async function withWorkerTransaction<T>(fn: (db: Queryable, ctx: TxContext) => Promise<T>, options: TxOptions = {}): Promise<T> {
  const url = workerConnectionUrl();
  const name = url === process.env.WORKER_DATABASE_URL ? "worker" : "web";
  return runTransaction(poolFor(url, name), url, "worker", fn, options);
}
