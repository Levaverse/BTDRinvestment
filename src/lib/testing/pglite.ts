import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Queryable } from "@/lib/db/types";

// 单元测试用的真实 PostgreSQL（PGlite，编译成 WASM 的 PostgreSQL）：照 migrate.yml 的复验库做法建角色，
// 再以 <范围>_migrator 身份执行同一份迁移（角色占位按范围替换），所以 test_web、prod_web 等角色的行级权限与远端一致。
export type Scope = "test" | "prod";

const ROOT = process.cwd();

export function migrationFiles(): string[] {
  return readdirSync(join(ROOT, "db/migrations")).filter((f) => f.endsWith(".sql")).sort();
}

export function migrationSql(file: string, scope: Scope): string {
  const source = readFileSync(join(ROOT, "db/migrations", file), "utf8");
  return source.replaceAll(':"web_role"', `${scope}_web`).replaceAll(':"worker_role"', `${scope}_worker`);
}

export type TestDb = {
  pg: PGlite;
  scope: Scope;
  schema: string;
  /** 以某个角色在一个事务里执行；fn 抛错就回滚。viewer、followerId 写进 app.viewer、app.follower_id。 */
  as<T>(role: string, fn: (db: Queryable) => Promise<T>, opts?: { viewer?: string; followerId?: string; commit?: boolean }): Promise<T>;
  close(): Promise<void>;
};

export async function createTestDb(scope: Scope = "test"): Promise<TestDb> {
  const pg = new PGlite();
  await pg.exec(readFileSync(join(ROOT, ".github/scripts/local-roles.sql"), "utf8"));
  const schema = `business_${scope}`;
  for (const file of migrationFiles()) {
    await pg.exec(`begin; set local role ${scope}_migrator; set local search_path to ${schema}, pg_catalog;\n${migrationSql(file, scope)}\ncommit;`);
  }
  const wrap = (): Queryable => ({
    query: async <R,>(sql: string, params?: unknown[]) => {
      const result = await pg.query<R>(sql, params as unknown[] | undefined);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    },
  });
  return {
    pg,
    scope,
    schema,
    async as(role, fn, opts = {}) {
      await pg.exec(`begin; set local role ${role}; set local search_path to ${schema}, pg_catalog;`);
      try {
        await pg.query("select set_config('app.viewer', $1, true), set_config('app.follower_id', $2, true)", [opts.viewer ?? "", opts.followerId ?? ""]);
        const result = await fn(wrap());
        await pg.exec(opts.commit === false ? "rollback" : "commit");
        return result;
      } catch (error) {
        await pg.exec("rollback");
        throw error;
      }
    },
    close: () => pg.close(),
  };
}

/** 先占一个保存点再执行，失败只撤回这一句（测试"被拒且没有残留"用）。 */
export async function rejected(db: Queryable, sql: string, params: unknown[] = []): Promise<string | null> {
  await db.query("savepoint probe");
  try {
    await db.query(sql, params);
    await db.query("release savepoint probe");
    return null;
  } catch (error) {
    await db.query("rollback to savepoint probe");
    return error instanceof Error ? error.message : String(error);
  }
}
