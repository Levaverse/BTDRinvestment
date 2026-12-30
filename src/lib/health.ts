import "server-only";
import { workerConnectionUrl } from "@/lib/db/admin";
import { connectionProject } from "@/lib/db/core";
import { withWebTransaction } from "@/lib/db/server";
import { chooseWebConnection, previewSchemaMode, sharedDatabaseVars, slotsActive } from "@/lib/db/slots";
import { DatabaseUnavailableError } from "@/lib/db/types";
import { adapterModes } from "@/lib/adapters/mode";
import { authAdapter, mockLoginAvailable } from "@/lib/auth/session";
import { deployEnv, isProduction, revision } from "@/lib/runtime";

/**
 * 数据库项目编号（plan 3.1"/api/health 报项目编号，和仓库变量比对"，第四次审查 F28、a4 F7）：按实际的连接选择规则取连接串，
 * 再按 pg 实际连接的主机取编号（src/lib/db/core.ts#connectionProject，查询参数里的 host= 也算），只报编号，
 * 不报主机名其余部分、库名、角色和连接串。生产不报（正式站只跑只读检查，用不到它）。
 */
export function databaseProject(env: Record<string, string | undefined> = process.env): string | null {
  if (isProduction(env)) return null;
  try {
    return connectionProject(chooseWebConnection(env).url);
  } catch {
    return null;
  }
}

/** 后台连接（场景真正写入用的那条）的项目编号：取法同上；这个部署取不出后台连接（例如 integration 缺 WORKER_DATABASE_URL）时为 null。生产不报。 */
export function workerProject(env: Record<string, string | undefined> = process.env): string | null {
  if (isProduction(env)) return null;
  try {
    return connectionProject(workerConnectionUrl(env));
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
    workerProject: workerProject(),
    auth: authAdapter(),
    // E1b 第二轮（l3）G2-g1-07：Mock 登录（S-02）能不能签发会话，只报布尔值：非生产、AUTH_ADAPTER 是 mock、MOCK_SESSION_SECRET 至少 32 字符。
    // 开跑预检按它中止，免得登记了运行才在 S-02 拿到 404。不回密钥、长度或变量名以外的任何东西。
    mockLogin: mockLoginAvailable(),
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
