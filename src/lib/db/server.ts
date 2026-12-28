import "server-only";
import { poolFor, runTransaction, type TxContext, type TxOptions } from "./core";
import { chooseWebConnection } from "./slots";
import type { Queryable } from "./types";

// 网页运行时的数据库连接：读 DATABASE_URL；开启预览槽位时读 PREVIEW_SLOT_DATABASE_URL（附录 B.4 规则 1）。
export async function withWebTransaction<T>(fn: (db: Queryable, ctx: TxContext) => Promise<T>, options: TxOptions = {}): Promise<T> {
  const choice = chooseWebConnection();
  return runTransaction(poolFor(choice.url, "web"), choice.url, "web", fn, options);
}
