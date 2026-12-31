import { PGlite } from "@electric-sql/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connectsToLoopback } from "@/lib/db/core";
import type { Queryable } from "@/lib/db/types";

// 单元测试用的真实 PostgreSQL：默认是 PGlite（编译成 WASM 的 PostgreSQL），verify 在任何工作树里都能直接跑；
// 设了 TEST_POSTGRES_URL（只许本机回环地址，CI 里是 PostgreSQL 服务容器，plan 3.3）就连真正的 PostgreSQL 服务端。
// 两种都照 migrate.yml 的复验库做法建角色，再以 <范围>_migrator 身份执行同一份迁移（角色占位按范围替换），
// 所以 test_web、prod_web 等角色的行级权限与远端一致。连服务端时每次 createTestDb 先清掉上一次建的 schema 和角色，
// 所以同一个库里的测试要一个文件一个文件地跑（CI 用 --no-file-parallelism）。
export type Scope = "test" | "prod";

/** 测试里直接用到的那部分数据库接口（PGlite 与 pg 的客户端都按这个形状包一层）。 */
export type TestBackend = {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[]; affectedRows?: number }>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
};

const ROLES = ["test_migrator", "test_web", "test_worker", "prod_migrator", "prod_web", "prod_worker"];
const SCHEMAS = ["business_test", "business_prod", "business_test_backup", "business_prod_backup"];

/**
 * 只许连本机（CI 的服务容器也是 localhost）：这里会删 schema 和角色，绝不能指到共享库。
 * 按 pg 实际会连的主机判断：网址里写 localhost、查询参数 host= 指到别处的，pg 连的是别处（a4 审计 F6），一样拒绝。
 */
export function localPostgresUrl(url: string): boolean {
  return connectsToLoopback(url);
}

/** 清掉上一次建的 schema 与角色（服务端模式）。角色是整个集群共用的，先 drop owned 再 drop role。 */
export const RESET_SQL = [
  `drop schema if exists ${SCHEMAS.join(", ")} cascade;`,
  ...ROLES.map((r) => `do $$ begin if exists (select 1 from pg_roles where rolname = '${r}') then execute 'drop owned by ${r} cascade'; execute 'drop role ${r}'; end if; end $$;`),
].join("\n");

async function openBackend(): Promise<TestBackend> {
  const url = process.env.TEST_POSTGRES_URL;
  if (!url) {
    const pg = new PGlite();
    return { query: (sql, params) => pg.query(sql, params), exec: (sql) => pg.exec(sql), close: () => pg.close() };
  }
  if (!localPostgresUrl(url)) throw new Error("TEST_POSTGRES_URL 只许指向本机的 PostgreSQL（localhost、127.0.0.1）");
  const { Client } = await import("pg");
  const client = new Client({ connectionString: url });
  // 连上之前再核一次驱动手里的主机（与上面同一个判断，防止以后改了解析路径却没改这里）。
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(client.host)) throw new Error("TEST_POSTGRES_URL 只许指向本机的 PostgreSQL（localhost、127.0.0.1）");
  await client.connect();
  await client.query(RESET_SQL);
  return {
    query: async (sql, params) => {
      const r = await client.query(sql, params);
      return { rows: r.rows, affectedRows: r.rowCount ?? undefined };
    },
    exec: (sql) => client.query(sql),
    close: () => client.end(),
  };
}

const ROOT = process.cwd();

export function migrationFiles(): string[] {
  return readdirSync(join(ROOT, "db/migrations")).filter((f) => f.endsWith(".sql")).sort();
}

/**
 * 地基的引导迁移（E1b 第二轮 G2-g6-01、G2-g6-02）：与发布链（.github/scripts/release-preview.mjs、migrate-schema.mjs 的第 0 批）同一个认法，
 * 文件名是 <14 位时间戳>_foundation_schema.sql。各板块以后追加的迁移（例如 prices 交付 price_readings 的 *_prices_*.sql）不在其中。
 */
export const BOOTSTRAP_MIGRATION = /^\d{14}_foundation_schema\.sql$/;

export function bootstrapMigrationFiles(): string[] {
  return migrationFiles().filter((f) => BOOTSTRAP_MIGRATION.test(f));
}

/**
 * 引导迁移之外的文件是否都是合规的板块追加迁移（AGENTS.md 第 1 节：<14 位 UTC 时间戳>_<板块ID>_<说明>.sql）：板块 ID 在 docs/modules.json 里登记过，
 * 时间戳晚于引导迁移，不能再出现第二份 *_foundation_schema.sql。返回不合规的地方（空数组表示都合规）。
 */
export function appendMigrationProblems(files: string[] = migrationFiles(), modules: string[] = moduleIds()): string[] {
  const out: string[] = [];
  const boot = files.filter((f) => BOOTSTRAP_MIGRATION.test(f));
  if (boot.length !== 1) out.push(`引导迁移应正好一份，现在 ${boot.length} 份`);
  const bootStamp = boot[0]?.slice(0, 14) ?? "";
  for (const f of files) {
    if (BOOTSTRAP_MIGRATION.test(f)) continue;
    const m = /^(\d{14})_([a-z][a-z0-9-]*)_([a-z0-9][a-z0-9_-]*)\.sql$/.exec(f);
    if (!m) out.push(`${f}：文件名不是 <14 位时间戳>_<板块ID>_<说明>.sql`);
    else if (!modules.includes(m[2] as string)) out.push(`${f}：板块 ${m[2]} 不在 docs/modules.json`);
    else if ((m[1] as string) <= bootStamp) out.push(`${f}：时间戳不晚于引导迁移`);
  }
  return out;
}

function moduleIds(): string[] {
  const parsed = JSON.parse(readFileSync(join(ROOT, "docs/modules.json"), "utf8")) as { modules?: Array<{ id?: unknown }> };
  return (parsed.modules ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
}

export function migrationSql(file: string, scope: Scope): string {
  const source = readFileSync(join(ROOT, "db/migrations", file), "utf8");
  return source.replaceAll(':"web_role"', `${scope}_web`).replaceAll(':"worker_role"', `${scope}_worker`);
}

export type TestDb = {
  pg: TestBackend;
  scope: Scope;
  schema: string;
  /** 以某个角色在一个事务里执行；fn 抛错就回滚。viewer、followerId 写进 app.viewer、app.follower_id。 */
  as<T>(role: string, fn: (db: Queryable) => Promise<T>, opts?: { viewer?: string; followerId?: string; commit?: boolean }): Promise<T>;
  close(): Promise<void>;
};

/** extraMigrations：在仓库的迁移之后再执行的 SQL（测试"以后的板块追加迁移"时用），同样以迁移角色执行。 */
export async function createTestDb(scope: Scope = "test", opts: { extraMigrations?: string[] } = {}): Promise<TestDb> {
  return openTestDb(migrationFiles(), scope, opts);
}

/**
 * 只装地基引导迁移的测试库（E1b 第二轮 G2-g6-01、G2-g6-02）：给 W-05 兼容表演练、缺表对照和"板块追加迁移"的合成对照用。
 * 这些测试自己建 price_readings（兼容表或合成表），或者要的就是"还没有 price_readings"；prices 按 plan 4.1 把正式表的迁移放进 db/migrations 之后，
 * createTestDb 会先建好正式表，它们就会因同名表已存在而初始化失败、或读到正式表。正式迁移仍由 createTestDb（全部实际迁移）验证。
 */
export async function createBootstrapTestDb(scope: Scope = "test", opts: { extraMigrations?: string[] } = {}): Promise<TestDb> {
  const files = bootstrapMigrationFiles();
  if (files.length !== 1) throw new Error(`db/migrations 里的引导迁移应正好一份（<时间戳>_foundation_schema.sql），现在 ${files.length} 份`);
  return openTestDb(files, scope, opts);
}

async function openTestDb(files: string[], scope: Scope, opts: { extraMigrations?: string[] }): Promise<TestDb> {
  const pg = await openBackend();
  await pg.exec(readFileSync(join(ROOT, ".github/scripts/local-roles.sql"), "utf8"));
  const schema = `business_${scope}`;
  for (const sql of [...files.map((file) => migrationSql(file, scope)), ...(opts.extraMigrations ?? [])]) {
    await pg.exec(`begin; set local role ${scope}_migrator; set local search_path to ${schema}, pg_catalog;\n${sql}\ncommit;`);
  }
  const wrap = (): Queryable => ({
    query: async <R,>(sql: string, params?: unknown[]) => {
      const result = await pg.query<R>(sql, params);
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
