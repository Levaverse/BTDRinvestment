import type { Queryable } from "@/lib/db/types";
import type { OrderGate } from "./index";

/** 只给测试用：一个可以发单的复核（数据库里暂停级别 level、没有未处理的暂停指令、锁还在）。 */
export function testGate(opts: { mode?: string; level?: "none" | "buy" | "all" | null; pendingPause?: boolean; lock?: boolean; dbDown?: boolean } = {}): OrderGate & { queries: string[] } {
  const queries: string[] = [];
  const db: Queryable = {
    async query<R>(sql: string) {
      queries.push(sql);
      if (opts.dbDown) throw new Error("synthetic connection terminated");
      if (/from system_state/.test(sql)) return { rows: (opts.level === null ? [] : [{ pause_level: opts.level ?? "none" }]) as R[], rowCount: 1 };
      if (/from commands/.test(sql)) return { rows: (opts.pendingPause ? [{ "?column?": 1 }] : []) as R[], rowCount: 0 };
      return { rows: [] as R[], rowCount: 0 };
    },
  };
  return {
    mode: opts.mode ?? "live",
    scope: "e2e-test-gate",
    queries,
    db: (fn) => fn(db),
    ensureRunnerLock: async () => opts.lock ?? true,
  };
}
