import "server-only";
import { poolFor, runTransaction, type TxContext, type TxOptions } from "./core";
import { chooseWebConnection, slotsActive } from "./slots";
import type { Queryable } from "./types";
import { isProduction } from "@/lib/runtime";

// 后台任务的数据库连接（附录 B.2"密钥边界"）：读 WORKER_DATABASE_URL，只给服务端。
// 本机与预览没设时回落到网页连接（PR 预览只有 preview_web 一个登录，plan 3.1）；生产 runner 必须设。
export function workerConnectionUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.WORKER_DATABASE_URL && !slotsActive(env)) return env.WORKER_DATABASE_URL;
  if (isProduction(env)) {
    if (!env.WORKER_DATABASE_URL) throw new Error("生产 runner 必须设置 WORKER_DATABASE_URL");
    return env.WORKER_DATABASE_URL;
  }
  return chooseWebConnection(env).url;
}

export async function withWorkerTransaction<T>(fn: (db: Queryable, ctx: TxContext) => Promise<T>, options: TxOptions = {}): Promise<T> {
  const url = workerConnectionUrl();
  const name = url === process.env.WORKER_DATABASE_URL ? "worker" : "web";
  return runTransaction(poolFor(url, name), url, "worker", fn, options);
}
