import type { Queryable } from "@/lib/db/types";

// 下单入口每次发单前直接查：有暂停，或有一条还没处理的暂停指令，就不发单；读不到数据库也按"有暂停"处理（plan 1.5、W-22）。
export async function hasPendingPause(db: Queryable, scope: string): Promise<boolean> {
  try {
    const found = await db.query("select 1 from commands where scope = $1 and kind = 'pause' and exec_status = 'pending' limit 1", [scope]);
    return found.rows.length > 0;
  } catch {
    return true;
  }
}

/** 实际生效的暂停级别：系统状态与未处理的暂停指令合在一起；读不到按全停。 */
export async function effectivePause(db: Queryable, scope: string): Promise<"none" | "buy" | "all"> {
  try {
    const row = (await db.query<{ pause_level: "none" | "buy" | "all" }>("select pause_level from system_state where scope = $1", [scope])).rows[0];
    if (!row) return "all";
    if (await hasPendingPause(db, scope)) return "all";
    return row.pause_level;
  } catch {
    return "all";
  }
}
