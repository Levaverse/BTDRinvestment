import { Client, Pool, type PoolClient } from "pg";
import { bindSlot, slotsActive } from "./slots";
import { classifyDbError, DatabaseUnavailableError, type Queryable } from "./types";

// 连接超时 15 秒（Neon 休眠后冷启动），断开后只读事务重连一次；写账本的事务失败不自动重做，先查再定（plan 3.1）。
const CONNECT_TIMEOUT_MS = 15_000;
const pools = new Map<string, Pool>();

export function poolFor(url: string | undefined, name: string): Pool {
  if (!url) throw new DatabaseUnavailableError("unreachable", `${name} 没有配置`);
  // 本机 PGlite 复验库只有一个会话：网页与后台共用一条连接，事务一个接一个跑。
  const local = process.env.LOCAL_DATABASE_ROLE === "on" && !process.env.VERCEL_ENV && !process.env.RUNNER_ENV;
  const key = local ? "local|" + url : name + "|" + url;
  const existing = pools.get(key);
  if (existing) return existing;
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: CONNECT_TIMEOUT_MS, max: local ? 1 : 5, idleTimeoutMillis: 10_000 });
  pool.on("error", () => undefined);
  pools.set(key, pool);
  return pool;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
export type Purpose = "web" | "worker";

/**
 * 这条连接串实际会连到的主机：按 pg 驱动自己的解析取（查询参数里的 host 会覆盖网址里的主机名，没写主机时取 PGHOST 或 localhost），
 * 不用 URL.hostname（a4 审计 F6、F7）。不是 postgres:// 或 postgresql:// 的、解析不了的返回 null。
 */
export function connectionHost(url: string | undefined): string | null {
  if (!url || !/^postgres(ql)?:\/\//i.test(url)) return null;
  try {
    const host = new Client({ connectionString: url }).host;
    return typeof host === "string" && host !== "" ? host : null;
  } catch {
    return null;
  }
}

/**
 * 这条连接串连到的数据库项目编号：实际主机（connectionHost）的第一段，去掉 -pooler（直连与池化是同一个项目）。
 * /api/health 和调试接口的身份读回共用这一个取法（地基返修收尾：a1 F28 与 a4 F7 统一）；只报编号，不报连接串的其余部分。
 */
export function connectionProject(url: string | undefined): string | null {
  return connectionHost(url)?.split(".")[0]?.replace(/-pooler$/, "") || null;
}

/** 实际主机是不是本机回环地址（Unix 套接字路径不算：只认三种回环写法）。 */
export function connectsToLoopback(url: string | undefined): boolean {
  const host = connectionHost(url);
  return host !== null && LOOPBACK.has(host);
}

/**
 * 本机 PGlite 复验库只有一个超级用户登录：LOCAL_DATABASE_ROLE=on 时，只在回环地址、非部署环境里，
 * 网页事务切到 test_web、后台事务切到 test_worker，让行级权限照常生效。
 */
export function localRoleFor(url: string | undefined, purpose: Purpose, env: Record<string, string | undefined> = process.env): string | null {
  if (env.LOCAL_DATABASE_ROLE !== "on" || !url || env.VERCEL_ENV || env.RUNNER_ENV) return null;
  const role = purpose === "worker" ? "test_worker" : "test_web";
  return connectsToLoopback(url) ? role : null;
}

export type TxOptions = {
  readOnly?: boolean;
  /** 在 begin 之后、业务语句之前执行（session.ts 用它绑定当前身份）。 */
  prepare?: (client: Queryable) => Promise<void>;
  statementTimeout?: string;
};

export type TxContext = { slot: { slot: string; generation: string } | null };

export async function runTransaction<T>(
  pool: Pool,
  url: string | undefined,
  purpose: Purpose,
  fn: (client: Queryable, ctx: TxContext) => Promise<T>,
  options: TxOptions = {},
): Promise<T> {
  const attempts = options.readOnly ? 2 : 1;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let client: PoolClient | null = null;
    let began = false;
    try {
      client = await pool.connect();
      await client.query(options.readOnly ? "begin read only" : "begin");
      began = true;
      await client.query(`set local statement_timeout = '${options.statementTimeout ?? "30s"}'`);
      const role = localRoleFor(url, purpose);
      if (role) await client.query(`set local role ${role}`);
      const slot = slotsActive() ? await bindSlot(client, process.env.VERCEL_GIT_COMMIT_SHA) : null;
      if (options.prepare) await options.prepare(client);
      const result = await fn(client, { slot });
      await client.query("commit");
      return result;
    } catch (error) {
      if (client && began) await client.query("rollback").catch(() => undefined);
      lastError = error;
      const kind = classifyDbError(error);
      if (kind === "quota") throw new DatabaseUnavailableError("quota");
      if (kind === "unreachable" && attempt < attempts) continue;
      if (kind === "unreachable") throw new DatabaseUnavailableError("unreachable");
      throw error;
    } finally {
      client?.release();
    }
  }
  throw lastError;
}
