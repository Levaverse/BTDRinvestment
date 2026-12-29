import "server-only";
import { withWebTransaction } from "@/lib/db/server";
import { chooseWebConnection, previewSchemaMode, sharedDatabaseVars, slotsActive } from "@/lib/db/slots";
import { DatabaseUnavailableError } from "@/lib/db/types";
import { adapterModes } from "@/lib/adapters/mode";
import { authAdapter } from "@/lib/auth/session";
import { deployEnv, isProduction, revision } from "@/lib/runtime";

/**
 * 网页连接的数据库项目编号（plan 3.1"/api/health 报项目编号，和仓库变量比对"，第四次审查 F28）：按实际的连接选择规则取连接串，
 * 只报主机名第一段（去掉 -pooler），不报主机名其余部分、库名、角色和连接串。生产不报（正式站只跑只读检查，用不到它）。
 */
export function databaseProject(env: Record<string, string | undefined> = process.env): string | null {
  if (isProduction(env)) return null;
  try {
    return new URL(chooseWebConnection(env).url ?? "").hostname.split(".")[0]?.replace(/-pooler$/, "") || null;
  } catch {
    return null;
  }
}

// /api/health 的内容（附录 B.2、B.4）：不返回错误原文、连接串和表名。
export async function shallowHealth(): Promise<Record<string, unknown>> {
  let slot: string | null = null;
  let generation: string | null = null;
  let slotError: string | null = null;
  if (slotsActive()) {
    try {
      const bound = await withWebTransaction(async (_db, ctx) => ctx.slot, { readOnly: true });
      slot = bound?.slot ?? null;
      generation = bound?.generation ?? null;
    } catch {
      slotError = "slot-unavailable";
    }
  }
  return {
    status: "ok",
    environment: deployEnv(),
    revision: revision(),
    previewSchemaMode: previewSchemaMode(),
    slot,
    generation,
    ...(slotError ? { slotError } : {}),
    sharedDatabaseVars: sharedDatabaseVars(),
    databaseProject: databaseProject(),
    auth: authAdapter(),
    adapters: adapterModes(),
  };
}

class ProbeRollback extends Error {}

export function deepAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return env.VERCEL_ENV === "preview" && env.HEALTH_DEEP_ENABLED === "1";
}

/** 在一个事务里读一行、写一行再回滚。 */
export async function deepHealth(): Promise<{ status: "ok" | "db_quota" | "db_unreachable"; code: 200 | 503 }> {
  try {
    await withWebTransaction(async (db) => {
      await db.query("select scope from e2e_runs limit 1");
      await db.query("insert into e2e_runs (scope, produced_by) values ('e2e-health-probe', 'foundation.health')");
      throw new ProbeRollback();
    });
  } catch (error) {
    if (error instanceof ProbeRollback) return { status: "ok", code: 200 };
    if (error instanceof DatabaseUnavailableError && error.kind === "quota") return { status: "db_quota", code: 503 };
    return { status: "db_unreachable", code: 503 };
  }
  return { status: "db_unreachable", code: 503 };
}
