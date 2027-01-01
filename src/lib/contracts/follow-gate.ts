import type { Queryable } from "@/lib/db/types";

// ── 地基修订 8（follow 审查 r1 F12）：跟投登记与"关开关、截止、撤销批准、结束跟投"的事务协调点 ──
// plan 2.9：跟投开关打开、锁定为开放、这位跟投人仍在批准名单里，才收登记；关开关、截止、撤销批准、结束跟投之后不再收。
// 原来 W-35 在一个只读事务里判断、另一个事务里写登记，中间提交的关闭或撤销挡不住这一条登记。生产网页角色 prod_web 对 live 的
// system_state、follow_locks、followers 没有改行权限，锁不住这些状态行（for share 要改行权限），所以照 admitAccountTx 的写法用事务级咨询锁：
//   - 登记一侧（src/lib/auth/session.ts#withFollowClaimGate）先取共享锁 lockFollowGateShared，再在同一事务里读开关、锁定、批准状态，然后写登记；
//   - 关闭一侧在改状态之前取排他锁 lockFollowGate（两种锁用同一个键：按范围 follow-gate:<scope>）：
//       system-state#transition（follow-switch）、contracts/follow#closeLockOnFirstMet（截止）、contracts/follow#revocationCheck（forUpdate，撤销批准）已在地基里调用；
//       follow 的"结束跟投"（把锁定改为 ended）在改之前自己调用 lockFollowGate。
// 先拿到共享锁的登记提交之前，关闭一侧等着（登记算在关闭之前）；先拿到排他锁的关闭提交之前，登记等着，拿到锁之后读到的已是关闭后的状态，被拒。
// 锁之后的读要取新快照，所以两侧都要求 read committed（repeatable read、serializable 的快照可能早于对方提交），不是就抛 FollowGateIsolationError。
// 两条连接的并发证明见 src/lib/db/run-gate-concurrency.test.ts（CI 的 PostgreSQL 上实跑），单连接的顺序证明见 follow-gate.test.ts。
const KEY_SQL = "hashtextextended('follow-gate:' || $1, 0)";

export type FollowGateReason = "follow-switch-off" | "lock-missing" | "lock-closed" | "lock-frozen" | "lock-ended" | "not-approved";

export class FollowGateClosed extends Error {
  readonly reason: FollowGateReason;
  constructor(reason: FollowGateReason) {
    super(reason);
    this.reason = reason;
    this.name = "FollowGateClosed";
  }
}

export class FollowGateIsolationError extends Error {
  constructor(level: string) {
    super(`follow-gate-needs-read-committed:${level}`);
    this.name = "FollowGateIsolationError";
  }
}

export async function requireReadCommitted(db: Queryable): Promise<void> {
  const level = (await db.query<{ level: string }>("select current_setting('transaction_isolation') as level")).rows[0]?.level ?? "unknown";
  if (level !== "read committed") throw new FollowGateIsolationError(level);
}

/** 关闭一侧：排他锁，持有到调用方事务结束。改开关、截止、撤销批准、结束跟投之前调用。 */
export async function lockFollowGate(db: Queryable, scope: string): Promise<void> {
  await db.query(`select pg_advisory_xact_lock(${KEY_SQL})`, [scope]);
}

/** 登记一侧：共享锁（登记之间不互相等），持有到调用方事务结束。只经 checkFollowGateTx 调用。 */
export async function lockFollowGateShared(db: Queryable, scope: string): Promise<void> {
  await db.query(`select pg_advisory_xact_lock_shared(${KEY_SQL})`, [scope]);
  await requireReadCommitted(db);
}
