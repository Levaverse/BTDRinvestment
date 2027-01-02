import type { Queryable } from "@/lib/db/types";

// 一次页面读取、一次提交校验、一次核验复核要用到的几张表，必须像在同一个数据库快照里读出来的一样（审查 r3：付款单与在途指令、
// 凭证查重、暂停级别与暂停指令）。地基的事务是 read committed（src/lib/db/core.ts#runTransaction：`begin` / `begin read only`，
// 之后先执行绑定身份等语句），每条语句各取一个快照，事务里也改不成 repeatable read；地基的读取函数（W-29 payoutHistory、
// W-11 openProposal、W-31 openClaims 等）又各是一条语句。所以这里不改它们，而是在这组读取的前后各算一次"这几张表里本范围
// 各行的版本指纹"（行编号 + xmin + ctid：每次 insert、update 都写出新的行版本，xmin 是写它的事务、ctid 是它的位置；delete 让行消失），两次相同就说明这中间没有任何
// 提交改过这几张表的本范围行，中间每条语句读到的都是同一份数据，等同于同一个快照；不同就整组重读，几次都不稳定就报错，不拿拼起来的数据显示或放行。
// 只加 select，不加锁、不写；行级权限照常生效（指纹只数当前身份看得见的行，和读取函数看到的一样）。

/** 可以核对的表（都有 id、scope 两列）。commands 可以只看几种指令，免得别的指令在后台执行时让这一页白白重读。 */
export type Watch =
  | { table: "commands"; kinds?: ReadonlyArray<string> }
  | { table: "payouts" | "system_state" | "sell_proposals" | "followers" | "follow_claims" | "follow_deposits" | "order_intents" | "fills" };

const TABLES = new Set<Watch["table"]>(["commands", "payouts", "system_state", "sell_proposals", "followers", "follow_claims", "follow_deposits", "order_intents", "fills"]);

/** 几次重读都没有读到稳定的一份：调用方按"读不出"处理（页面报错、提交拒绝、核验留待下一轮），不显示、不放行拼起来的数据。 */
export class SnapshotUnstable extends Error {
  constructor() {
    super("snapshot-unstable");
    this.name = "SnapshotUnstable";
  }
}

export const SNAPSHOT_ATTEMPTS = 5;

/** 一条语句算出这几张表的本范围版本指纹。 */
export async function fingerprint(db: Queryable, scope: string, watches: ReadonlyArray<Watch>): Promise<string> {
  const params: unknown[] = [scope];
  const parts = watches.map((w) => {
    if (!TABLES.has(w.table)) throw new Error(`snapshot: 不认识的表 ${String(w.table)}`);
    let filter = "";
    if (w.table === "commands" && w.kinds) {
      params.push([...w.kinds]);
      filter = ` and x.kind = any($${params.length}::text[])`;
    }
    return `(select coalesce(string_agg(x.id::text || '@' || x.xmin::text || '@' || x.ctid::text, ',' order by x.id), '') from ${w.table} x where x.scope = $1${filter})`;
  });
  const r = await db.query<{ f: string }>(`select md5(concat_ws('|', ${parts.join(", ")})) as f`, params);
  return r.rows[0]?.f ?? "";
}

/** 在调用方的事务里读一组数据：前后指纹一致才返回；fn 只能读，可能被重跑。 */
export async function consistentRead<T>(db: Queryable, scope: string, watches: ReadonlyArray<Watch>, fn: () => Promise<T>, attempts = SNAPSHOT_ATTEMPTS): Promise<T> {
  let before = await fingerprint(db, scope, watches);
  for (let i = 0; i < attempts; i++) {
    const out = await fn();
    const after = await fingerprint(db, scope, watches);
    if (after === before) return out;
    before = after;
  }
  throw new SnapshotUnstable();
}
