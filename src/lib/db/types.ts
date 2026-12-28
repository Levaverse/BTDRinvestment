// 能执行 SQL 的最小接口：pg 的 PoolClient 与测试里的 PGlite 都满足它，契约与账本函数只依赖它。
export type QueryResult<R> = { rows: R[]; rowCount: number | null };

export interface Queryable {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<R>>;
}

export type DbFailure = "quota" | "unreachable";

/** 数据库读不到：额度用完（Neon 53000）或连不上、超时。调用方按"不下单、不发成功心跳"处理。 */
export class DatabaseUnavailableError extends Error {
  readonly kind: DbFailure;
  constructor(kind: DbFailure, message = kind === "quota" ? "database quota exhausted" : "database unreachable") {
    super(message);
    this.kind = kind;
    this.name = "DatabaseUnavailableError";
  }
}

const QUOTA = /exceeded the compute time quota|data transfer quota|quota/i;
const CONNECTION_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "57P01", "57P02", "57P03", "08000", "08003", "08006", "08001", "08004"]);

/** 把驱动错误归成额度、连不上或别的（别的原样抛出）。 */
export function classifyDbError(error: unknown): DbFailure | null {
  if (!error || typeof error !== "object") return null;
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? e.message : "";
  if (code === "53000" || code === "53300" || QUOTA.test(message)) return "quota";
  if (CONNECTION_CODES.has(code) || /timeout|terminat|Connection terminated|connect ECONN/i.test(message)) return "unreachable";
  return null;
}
