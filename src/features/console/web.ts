import "server-only";
import { requireOwner, RunClosedError, withSessionWrite, withViewer, type Resolved } from "@/lib/auth/session";
import type { Queryable } from "@/lib/db/types";
import { insertCommand, type Accepted, type Rejection, type SubmitInput } from "./submit";

// 网页一侧的入口：先认身份（只放行发起人，plan 4.6 console:auth），再在绑定了发起人身份的网页事务里写指令。
// 写入经地基的 withSessionWrite（W-13、W-23）：e2e- 范围已在清理或清理完时拒绝 409 run-not-active，什么都不写。
export type Gate = { ok: true; owner: Resolved } | { ok: false; status: 401 | 403 };

export async function ownerGate(): Promise<Gate> {
  const guard = await requireOwner();
  return guard.ok ? { ok: true, owner: guard.value } : { ok: false, status: guard.status };
}

/**
 * parse 在运行门禁之后、同一个事务里才调用：已关闭的运行不论正文对不对都是 409 run-not-active（docs/wiring.md"网页写入的运行门禁"：
 * 排在身份之后、格式与业务判断之前）。正文要先读好再进来，不在事务里等网络。
 */
export async function submitAsOwner(owner: Resolved, parse: () => SubmitInput | Rejection): Promise<Accepted | Rejection> {
  try {
    return await withSessionWrite(owner, async (db) => {
      const input = parse();
      return "ok" in input ? input : insertCommand(db, owner.viewer.scope, input);
    });
  } catch (error) {
    if (error instanceof RunClosedError) return { ok: false, status: 409, reason: "run-not-active" };
    throw error;
  }
}

/** 只读页面数据：绑定发起人身份（跟投相关表的行级权限只放行 owner、system 或本人）。 */
export async function readAsOwner<T>(owner: Resolved, fn: (db: Queryable, scope: string) => Promise<T>): Promise<T> {
  return withViewer({ kind: "owner" }, (db) => fn(db, owner.viewer.scope), { readOnly: true });
}
