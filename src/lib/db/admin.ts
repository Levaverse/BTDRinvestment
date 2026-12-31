import "server-only";
import { poolFor, runTransaction, type TxContext, type TxOptions } from "./core";
import { chooseWebConnection, slotsActive } from "./slots";
import type { Queryable } from "./types";
import { isProduction } from "@/lib/runtime";

/** plan 第 6 节：这两个共享库部署的后台任务用 test_worker，不能回落到网页连接（test_web）。 */
export const SHARED_WORKER_BRANCHES = new Set(["integration", "manual-test"]);

// 后台任务的数据库连接（附录 B.2"密钥边界"）：读 WORKER_DATABASE_URL，只给服务端。
// 只有槽位模式的 PR 预览（只有 preview_web 一个登录，plan 3.1、第 6 节）用槽位连接，本机没设时回落到网页连接（本机复验库靠 LOCAL_DATABASE_ROLE 切到 test_worker）；
// 生产 runner、integration 与 manual-test 部署必须设，缺了就报错，不回落（a4 审计 F13）。
// 第 8 轮审查 F2：连共享测试库的预览（plan 3.1 连接表："stage-0（启用槽位之前）"不设 PREVIEW_SCHEMA_MODE、走共享测试库）同样必须设：
// 共享测试库的网页角色是 test_web，plan 第 6 节规定与它成对的后台角色是 test_worker；回落到 test_web 时写入型验收的预检按角色不符整轮中止。
export function workerConnectionUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  if (isProduction(env)) {
    if (!env.WORKER_DATABASE_URL) throw new Error("生产 runner 必须设置 WORKER_DATABASE_URL");
    return env.WORKER_DATABASE_URL;
  }
  if (env.VERCEL_ENV === "preview" && (SHARED_WORKER_BRANCHES.has(env.VERCEL_GIT_COMMIT_REF ?? "") || !slotsActive(env))) {
    if (!env.WORKER_DATABASE_URL)
      throw new Error(`${env.VERCEL_GIT_COMMIT_REF || "连共享测试库的预览"} 部署必须设置 WORKER_DATABASE_URL（test_worker），不回落到网页连接`);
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
