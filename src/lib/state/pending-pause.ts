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

/**
 * 实际生效的暂停级别：系统状态与未处理的暂停指令合在一起；读不到按全停。
 * 两样在同一条语句里读（同一个快照，第四次审查 F19）：分两次查时，另一个事务恰好在中间把暂停指令落实成全停并标为已处理，
 * 第一次读到旧的 none、第二次又看不到这条指令，合起来就成了 none。
 */
export async function effectivePause(db: Queryable, scope: string): Promise<"none" | "buy" | "all"> {
  try {
    const row = (await db.query<{ pause_level: "none" | "buy" | "all"; pending_pause: boolean }>(
      `select s.pause_level,
              exists (select 1 from commands c where c.scope = s.scope and c.kind = 'pause' and c.exec_status = 'pending') as pending_pause
         from system_state s where s.scope = $1`,
      [scope],
    )).rows[0];
    if (!row) return "all";
    if (row.pending_pause !== false) return "all";
    return row.pause_level === "none" || row.pause_level === "buy" ? row.pause_level : "all";
  } catch {
    return "all";
  }
}
