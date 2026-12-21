import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { MIGRATIONS_DIR } from "./change-classes.mjs";
import { migrationName, validTimestamp } from "./guard.mjs";
import { PROVIDER_PUBLIC_ROLES, destructiveObjectKey, normalizeSql, parseDestructiveDeclaration, safeMigration } from "./migration-sql.mjs";
import { schemaTypes } from "./schema-types.mjs";

// 词法规范化、破坏性迁移的声明与追加式白名单在 migration-sql.mjs（类别表要调用它们，放这里会与 change-classes.mjs 成环）；这里原样重新导出，旧的导入方不用改。
// 只写 `export … from` 不会在本文件建本地绑定，下面的 checkSeed、migrate 要用，所以先显式导入再导出。
// PROVIDER_PUBLIC_ROLES（数据库服务商给公开数据接口建的角色）同理：定义在 migration-sql.mjs，禁用词由它拼出；assertIsolation 与 assertTables 拒绝授权与策略触到它们。
export { PROVIDER_PUBLIC_ROLES, normalizeSql, parseDestructiveDeclaration, safeMigration };

const foundation = /^\d{14}_foundation_schema\.sql$/;
const shaPattern = /^[0-9a-f]{40}$/;
export const SEED_FILE = "db/seed.sql";
const prefix = MIGRATIONS_DIR;

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 8 * 1024 ** 2 });
}

export function checkSeed(source) {
  if (source.includes("\\")) throw new Error("Use standard literals in the reviewed test seed");
  if (/\/\*/.test(source)) throw new Error("Use plain SQL in the reviewed test seed");
  const syntax = normalizeSql(source, "the reviewed test seed");
  const name = "[a-z_][a-z0-9_]*";
  const cols = `\\(\\s*${name}(?:\\s*,\\s*${name})*\\s*\\)`;
  const literal = "(?:''|true|false|null|[+-]?\\d+(?:\\.\\d+)?)";
  const row = `\\(\\s*${literal}(?:\\s*,\\s*${literal})*\\s*\\)`;
  const insert = new RegExp(`^insert\\s+into\\s+${name}\\s*${cols}\\s+values\\s*${row}(?:\\s*,\\s*${row})*\\s+on\\s+conflict(?:\\s*${cols})?\\s+do\\s+nothing$`, "i");
  const statements = syntax.split(";").map(part => part.trim()).filter(Boolean);
  if (statements.some(statement => !insert.test(statement))) {
    throw new Error("Use idempotent INSERT statements with literal values in the reviewed test seed");
  }
  return statements.length > 0;
}

export function collectBatches(releases) {
  const seen = new Map();
  let previous;
  // `owner: null` marks a release that owns no migration files (report, skin, type sync, mirror, ...); a board that is itself called "none" is still a valid owner.
  return releases.map(({ sha, owner, join }, index) => {
    if (join !== undefined) {
      // A legacy two-layer release merge inside a one-layer chain (2.3a stage 4, item 27): its second parent is the entry before it (the integration head it released)
      // and the migrations directory is the same as that entry's, so it records no migrations. It still takes its place in the ledger, one batch like any other.
      if (!shaPattern.test(sha) || !shaPattern.test(join) || index === 0 || join !== previous ||
          git("rev-parse", sha + "^2").trim() !== previous || git("diff", "--name-only", previous, sha, "--", prefix).trim() !== "") {
        throw new Error("Use the verified first-parent release sequence");
      }
      previous = sha;
      return { sha, files: [] };
    }
    if (!shaPattern.test(sha) || (previous && git("rev-parse", sha + "^1").trim() !== previous)) {
      throw new Error("Use the verified first-parent release sequence");
    }
    const paths = index === 0
      ? git("ls-tree", "-rz", "--name-only", sha, "--", prefix).split("\0").filter(Boolean).map((file) => ["A", file])
      : git("diff", "--no-renames", "--name-status", "-z", previous, sha, "--", prefix)
        .split("\0").filter(Boolean).reduce((entries, token, offset) => {
          if (offset % 2 === 0) entries.push([token]);
          else entries.at(-1).push(token);
          return entries;
        }, []);
    const files = paths.map(([status, path]) => {
      const name = path.slice(prefix.length);
      const match = migrationName.exec(name);
      const mode = git("ls-tree", sha, "--", path);
      if (status !== "A" || !mode.startsWith("100644 blob ") || !match || !validTimestamp(match[1]) ||
          seen.has(match[1]) || owner === null || match[2] !== owner || (index === 0 && !foundation.test(name)) ||
          (index > 0 && foundation.test(name))) {
        throw new Error("Unexpected migration file in " + sha + ": " + name);
      }
      seen.set(match[1], name);
      const source = git("show", sha + ":" + path);
      // Only the first batch holds the one bootstrap migration (checked below); safeMigration skips its allow-list for it alone.
      return { name, source, digest: createHash("sha256").update(source).digest("hex"), bootstrap: index === 0 };
    }).sort((a, b) => a.name.localeCompare(b.name));
    if (index === 0 && files.length !== 1) throw new Error("Expected the initial foundation migration");
    previous = sha;
    return { sha, files };
  });
}

async function assertIsolation(client, scope, schema, migrator) {
  const sibling = scope === "test" ? "prod" : "test";
  const forbiddenSchema = "business_" + sibling;
  const runtimeRoles = [scope + "_web", scope + "_worker"];
  const appRoles = [migrator, ...runtimeRoles];
  // The other side's schema may not exist yet (a test project has no business_prod); has_schema_privilege() on a missing schema is an error, and nobody can hold rights on it.
  const siblingExists = (await client.query("select 1 from pg_namespace where nspname = $1", [forbiddenSchema])).rowCount > 0;
  const restricted = await client.query(`
    select rolname from pg_roles where rolname = any($1) and
      (rolsuper or rolcreatedb or rolcreaterole or rolbypassrls or rolreplication
      or has_database_privilege(rolname, current_database(), 'CREATE')` + (siblingExists ? `
      or has_schema_privilege(rolname, $2, 'USAGE, CREATE')` : "") + `)
  `, siblingExists ? [appRoles, forbiddenSchema] : [appRoles]);
  if (restricted.rowCount) throw new Error("Revoke database and cross-schema privileges");
  const memberships = await client.query(`
    select r.rolname from pg_roles r
    where r.rolname=any($1) and exists(
      select 1 from pg_roles other where other.oid<>r.oid and pg_has_role(r.oid, other.oid, 'MEMBER')
    )
  `, [appRoles]);
  if (memberships.rowCount) throw new Error("Remove business role memberships");
  const publicGrants = await client.query(`
    select 1 from pg_namespace n, lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
    where n.nspname=$1 and (a.grantee=0 or a.grantee in (select oid from pg_roles where rolname = any($3)))
    union all
    select 1 from pg_roles r where r.rolname = any($2) and has_schema_privilege(r.rolname, $1, 'CREATE')
  `, [schema, runtimeRoles, PROVIDER_PUBLIC_ROLES]);
  if (publicGrants.rowCount) throw new Error("Revoke public or runtime CREATE schema privileges");
}

// Exported for the preview slots (preview-slots-db.mjs rebuildSlot runs the same table checks on a slot schema with scope "preview").
export async function assertTables(client, schema, scope) {
  const { rows } = await client.query(`
    select c.relname from pg_class c
    join pg_namespace n on n.oid=c.relnamespace
    where n.nspname=$1 and c.relkind in ('r','p')
      and c.relname not in ('_business_migrations','_business_releases')
      and (not c.relrowsecurity
        or pg_get_userbyid(c.relowner) = any($2)
        or not exists (select 1 from pg_policy p where p.polrelid=c.oid)
        or exists(select 1 from pg_policy p where p.polrelid=c.oid and (
          0=any(p.polroles) or p.polroles && array(select oid from pg_roles where rolname = any($3))
          or (p.polqual is null and p.polwithcheck is null)
          or btrim(lower(coalesce(pg_get_expr(p.polqual,c.oid), '')), '() ') = 'true'
          or btrim(lower(coalesce(pg_get_expr(p.polwithcheck,c.oid), '')), '() ') = 'true'
        ))
        or exists(select 1 from aclexplode(coalesce(c.relacl, acldefault('r',c.relowner))) a
          where a.grantee=0 or a.grantee in (select oid from pg_roles where rolname = any($3))))
  `, [schema, [scope + "_web", scope + "_worker"], PROVIDER_PUBLIC_ROLES]);
  if (rows.length) throw new Error("Fix RLS, explicit policies and role grants on " + rows.map((row) => row.relname).join(", "));
}

// The connection to the remote database must be exactly the one the maintainer configured: the host, database name and role all equal the configured values,
// the host is a direct one (a pooled host name carries "-pooler."; migrations hold a transaction and an advisory lock, so they must not go through a pooler),
// the port is the default, the password is present, and the only query parameters are sslmode (require or verify-full) and channel_binding (each at most once).
// Certificate checking stays on; channel_binding=require becomes the pg client's enableChannelBinding (a pg that does not know the option fails to connect, it never silently downgrades).
// The error text never contains the connection string.
const URL_KEYS = new Set(["sslmode", "channel_binding"]);
export function databaseClientConfig(raw, { role, host, database }) {
  let url = null;
  try { url = new URL(raw ?? ""); } catch { url = null; }
  const sslmodes = url ? url.searchParams.getAll("sslmode") : [];
  const bindings = url ? url.searchParams.getAll("channel_binding") : [];
  const ok = url !== null && ["postgres:", "postgresql:"].includes(url.protocol) &&
    typeof host === "string" && host.length > 0 && url.hostname === host && !url.hostname.includes("-pooler.") &&
    typeof database === "string" && /^[A-Za-z0-9_]+$/.test(database) && url.pathname === "/" + database &&
    typeof role === "string" && url.username === role && url.password.length > 0 &&
    (url.port === "" || url.port === "5432") && url.hash === "" &&
    [...url.searchParams.keys()].every((key) => URL_KEYS.has(key)) &&
    sslmodes.length <= 1 && ["require", "verify-full"].includes(sslmodes[0] ?? "require") &&
    bindings.length <= 1 && ["disable", "prefer", "require"].includes(bindings[0] ?? "prefer");
  if (!ok) throw new Error("Check the configured database host, name, role and direct connection");
  url.search = "";
  return {
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: true },
    enableChannelBinding: bindings[0] === "require",
    // A suspended database (Neon scale-to-zero) needs a cold start.
    connectionTimeoutMillis: 15000,
  };
}

async function connect(target, scope) {
  const expected = scope + "_migrator";
  if (target === "local") {
    // Loaded on first use so the pure helpers above can be imported (and tested) without the pg package installed.
    const { Client } = await import("pg");
    const url = new URL(process.env.LOCAL_DATABASE_URL ?? "");
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Local rehearsal requires a loopback database");
    return new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
  }
  // Every check on the configured values runs before pg is loaded, so a wrong configuration is reported without a database driver.
  const production = target === "production";
  const host = production ? process.env.EXPECTED_PRODUCTION_DATABASE_HOST : process.env.EXPECTED_DATABASE_HOST;
  const database = production ? process.env.EXPECTED_PRODUCTION_DATABASE_NAME : process.env.EXPECTED_DATABASE_NAME;
  if (production && (!host || !database)) throw new Error("Configure EXPECTED_PRODUCTION_DATABASE_HOST and EXPECTED_PRODUCTION_DATABASE_NAME");
  if (production && host === process.env.EXPECTED_DATABASE_HOST) throw new Error("Production and test must use separate database projects");
  const config = databaseClientConfig(process.env.SCHEMA_DATABASE_URL, { role: expected, host, database });
  const { Client } = await import("pg");
  return new Client(config);
}

// The scheduled and post-migration checkup (db-advisors.yml): the same isolation and row-level-security checks the migration runs, in one read-only transaction against the test schema.
// It uses the migration role's credential but cannot write: every statement is a begin, set, select or rollback. A migration holds the schema's exclusive advisory lock for its whole transaction,
// so a checkup that cannot take the shared lock reports "run it again later" instead of reading across a commit. `client` is injectable for tests.
export async function checkup({ scope, client: injected } = {}) {
  if (scope !== "test") throw new Error("The scheduled checkup only reads the test schema");
  const schema = "business_test";
  const role = "test_migrator";
  const client = injected ?? await connect("test", "test");
  if (!injected) await client.connect();
  try {
    await client.query("begin transaction isolation level repeatable read read only");
    await client.query("set local statement_timeout = '30s'; set local lock_timeout = '5s'");
    await client.query("set local search_path to " + schema + ", pg_catalog");
    const identity = (await client.query("select current_user as role, current_schema() as schema")).rows[0];
    if (identity?.role !== role || identity?.schema !== schema) throw new Error("Check effective schema and migration role");
    const free = (await client.query("select pg_try_advisory_xact_lock_shared(hashtextextended($1,0)) as free", ["business-migrate:" + schema])).rows[0];
    if (!free?.free) throw new Error("A migration holds the schema lock; run the checkup again after it finishes");
    await assertIsolation(client, "test", schema, role);
    await assertTables(client, schema, "test");
    const last = (await client.query("select sha from _business_releases order by position desc limit 1")).rows[0];
    await client.query("rollback");
    console.log("Database checkup passed for " + schema);
    console.log("Last applied release: " + (last?.sha ?? "none"));
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    if (!injected) await client.end();
  }
}

// ───────── 破坏性迁移：先备份再执行（2.3a 阶段 5 第 31 项） ─────────
//
// 带声明的破坏性迁移（migration-sql.mjs 的 parseDestructiveDeclaration）在执行之前、同一个事务里，先把声明涉及的整张表复制进同一数据库里的备份 schema
// business_<scope>_backup（business_test_backup、business_prod_backup），读回核对行数与内容摘要；核对不过就抛错，整笔回滚，业务表一行不删。
// 备份 schema 由维护者用管理角色建（属主是管理角色），只授 <scope>_migrator 的 USAGE、CREATE，运行时角色与公开角色一概不授；工具不删备份表。
// 复验库（local）、测试库、生产库都备份；3.2 的预览槽位每次从空 schema 重放、只有合成数据，不备份（backupApplies）。
// 迁移文件里的语句不许带 schema 前缀（safeMigration 的禁用词），碰不到备份 schema。
export const BACKUP_FAILURES = Object.freeze(["backup-schema-missing", "backup-schema-exposed", "declared-object-missing", "backup-mismatch", "declared-table-forced-rls"]);
// 提示只给人看：迁移的错误信息仍是 `Migration failed: <SHA> <文件名> <代码>`，提示由命令行另起一行打印。
const BACKUP_HINTS = Object.freeze({
  "backup-schema-missing": "Create the backup schema first (manual, appendix B.5): business_test_backup or business_prod_backup, owned by the admin role, USAGE and CREATE for the migration role only. Nothing was changed.",
  "backup-schema-exposed": "Revoke the web, worker, public and provider roles' USAGE on the backup schema, and the migration role's rights on the other side's backup schema. Nothing was changed.",
  "declared-object-missing": "A declared table or column does not exist in the business schema; fix the declaration. Nothing was changed.",
  "backup-mismatch": "The copy of a declared table does not match its source (rows or digest differ); nothing was changed. Run it again when nothing writes to the table.",
  "declared-table-forced-rls": "A declared table has FORCE ROW LEVEL SECURITY, so the migration role would copy only the rows its policies allow and the backup could be incomplete; nothing was changed. The maintainer turns the forced setting off with the admin role (or backs the table up by hand) first.",
});
const backupFailure = (code) => Object.assign(new Error(code), { backupCode: code, hint: BACKUP_HINTS[code] });
const DECLARED_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const quoted = (name) => '"' + name + '"';

export const backupApplies = (target) => ["local", "test", "production"].includes(target);

// 文件的声明；声明本身写错的文件在这里按"没有声明"处理（语句时限用），错误留给 safeMigration 在逐个文件时报。
function declarationOf(file) {
  try {
    return parseDestructiveDeclaration(file.source, file.name);
  } catch {
    return null;
  }
}

// 这笔事务的语句时限：pendingFiles 是这次要执行的文件（账本里还没有的）。带声明的破坏性文件且要备份的库（不是预览槽位）每条语句最多 600 秒，否则 120 秒；等锁一律 20 秒。
// 600 秒是每条语句的上限，不是整笔事务的上限；作业自己的 timeout-minutes 照样有效。
export function migrationTimeouts(pendingFiles, target) {
  const destructive = backupApplies(target) && pendingFiles.some((file) => declarationOf(file) !== null);
  return { lockTimeout: "20s", statementTimeout: destructive ? "600s" : "120s" };
}

// 备份一个破坏性文件涉及的全部表。client 已在迁移事务里（begin、search_path、隔离核对、咨询锁之后）。返回 [{ object, backupTable, rows, digest }]，每个声明对象一项。
// 失败抛带 backupCode 的错（BACKUP_FAILURES 之一），由调用方的 catch 整笔回滚。
export async function backupDeclared(client, { schema, scope, file, releaseSha, declaration }) {
  if (scope !== "test" && scope !== "prod") throw new Error("Back up only the test and production schemas");
  if (schema !== "business_" + scope) throw new Error("Back up from the business schema of this scope");
  const stamp = /^(\d{14})_/.exec(file.name)?.[1];
  if (!stamp || declaration?.version !== 1 || !declaration.objects.length) throw new Error("Back up a declared destructive migration file");
  for (const { table, column } of declaration.objects) {
    if (!DECLARED_NAME.test(table) || (column !== null && !DECLARED_NAME.test(column))) throw new Error("Use declared object names without schema prefixes");
  }
  const backup = "business_" + scope + "_backup";
  const sibling = "business_" + (scope === "test" ? "prod" : "test") + "_backup";
  // ① 备份 schema 在、本迁移角色对它有 USAGE 与 CREATE 两项。（has_schema_privilege 的 'USAGE, CREATE' 是"任一项"，所以分开问。schema 不存在时它直接报错，所以先查存在。）
  const present = (await client.query("select to_regnamespace($1) is not null as present", [backup])).rows[0]?.present === true;
  const usable = present && (await client.query(
    "select has_schema_privilege(current_user, $1, 'USAGE') and has_schema_privilege(current_user, $1, 'CREATE') as ok", [backup])).rows[0]?.ok === true;
  if (!usable) throw backupFailure("backup-schema-missing");
  // ② 隔离核对：运行时角色、public 与数据库提供方的公开角色对备份 schema 不得有 USAGE；另一侧的备份 schema 存在时，本迁移角色对它不得有任何权限。
  const readers = ["test_web", "test_worker", "prod_web", "prod_worker", ...PROVIDER_PUBLIC_ROLES];
  const exposed = await client.query(`
    select 1 from pg_roles r where r.rolname = any($2) and has_schema_privilege(r.rolname, $1, 'USAGE')
    union all
    select 1 from pg_namespace n, lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
    where n.nspname = $1 and a.grantee = 0 and a.privilege_type = 'USAGE'
  `, [backup, readers]);
  if (exposed.rowCount) throw backupFailure("backup-schema-exposed");
  const crossing = await client.query(`
    select 1 from pg_namespace n
    where n.nspname = $1 and (has_schema_privilege(current_user, n.nspname, 'USAGE') or has_schema_privilege(current_user, n.nspname, 'CREATE'))
  `, [sibling]);
  if (crossing.rowCount) throw backupFailure("backup-schema-exposed");
  // ③ 账本。
  await client.query(`
    create table if not exists ${backup}._backups(
      migration text not null, object text not null, kind text not null, source_table text not null, backup_table text not null,
      row_count bigint not null, digest text not null, release_sha text not null, created_at timestamptz not null default now(),
      primary key (migration, object))
  `);
  // ④ 声明的表与列必须真的存在（没有声明过的表、已经没有的列都不算）。
  const tables = [...new Set(declaration.objects.map(({ table }) => table))];
  // 同一次查询带出强制行级安全：迁移角色是这些表的属主，本来不受行级安全约束，但 FORCE ROW LEVEL SECURITY 的表连属主也要过策略，整表复制与源表摘要就只看到策略放行的那部分行，
  // 两次读到的是同一个子集（甚至都是空）、读回核对照样相等，随后的 truncate / drop 却作用于整表。这样的表不备份、不迁移（只认布尔 false：读不出来按强制处理）。
  const found = new Map((await client.query(
    "select c.relname, c.relforcerowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind = 'r' and c.relname = any($2)", [schema, tables])).rows.map((row) => [row.relname, row.relforcerowsecurity]));
  if (tables.some((table) => !found.has(table))) throw backupFailure("declared-object-missing");
  if (tables.some((table) => found.get(table) !== false)) throw backupFailure("declared-table-forced-rls");
  if (declaration.objects.some(({ column }) => column !== null)) {
    const columns = new Set((await client.query(`
      select c.relname, a.attname from pg_attribute a
      join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relkind = 'r' and c.relname = any($2) and a.attnum > 0 and not a.attisdropped
    `, [schema, tables])).rows.map((row) => row.relname + "." + row.attname));
    if (declaration.objects.some(({ column, table }) => column !== null && !columns.has(table + "." + column))) throw backupFailure("declared-object-missing");
  }
  // 备份读取阶段（整表复制与两次摘要）关掉行级安全：这时任何会被策略过滤的读取（迁移角色不是属主、属主被强制、被改过的权限）都报错（SQLSTATE 42501）并整笔回滚，
  // 而不是悄悄只读到一部分行。只在读取阶段关；事务里别的语句（含随后的破坏性语句）不受影响。`set local` 到事务结束为止。
  await client.query("set local row_security = off");
  const copies = new Map();
  const digest = async (relation) => (await client.query(
    `select count(*)::bigint as n, coalesce(md5(string_agg(md5(x::text), '' order by md5(x::text))), '') as d from ${relation} x`)).rows[0];
  for (const [index, table] of tables.entries()) {
    const copy = "b" + stamp + "_" + (index + 1) + "_" + table.slice(0, 40);
    const from = schema + "." + quoted(table);
    const to = backup + "." + quoted(copy);
    // 复制与读回之间不许别的会话写源表：共享锁挡写不挡读（后面的删除要独占锁，本来就会等它们）。
    await client.query("lock table " + from + " in share mode");
    await client.query("create table " + to + " as table " + from);
    // ⑤ 读回：行数与按行摘要排序后的总摘要，源与备份都相等才算数。
    const [source, saved] = [await digest(from), await digest(to)];
    if (String(source?.n) !== String(saved?.n) || typeof source?.d !== "string" || source.d !== saved?.d) throw backupFailure("backup-mismatch");
    copies.set(table, { copy, rows: Number(source.n), digest: source.d });
  }
  await client.query("set local row_security = on");
  // ⑥ 每个声明对象一行账本（同一张表的多个对象共用一张备份表）。
  const made = [];
  for (const object of declaration.objects) {
    const { copy, rows, digest: hash } = copies.get(object.table);
    const label = destructiveObjectKey(object);
    await client.query(
      `insert into ${backup}._backups(migration, object, kind, source_table, backup_table, row_count, digest, release_sha) values($1,$2,$3,$4,$5,$6,$7,$8)`,
      [file.name, label, object.kind, object.table, copy, rows, hash, releaseSha]);
    made.push({ object: label, backupTable: copy, rows, digest: hash });
  }
  return made;
}

// 作业摘要（$GITHUB_STEP_SUMMARY）里的备份清单：与 _backups 账本、清单文件里的 backups 字段同一内容；每个单元格先去掉控制字符与竖线。
export function backupSummary(backups) {
  const cell = (value) => String(value).replace(/[\u0000-\u001f\u007f-\u009f|]/g, "");
  return ["## 破坏性迁移的备份", "", "| 迁移文件 | 对象 | 备份表 | 行数 | 摘要 |", "| --- | --- | --- | --- | --- |",
    ...backups.map(({ file, object, backupTable, rows, digest }) => "| " + [file, object, backupTable, rows, digest].map(cell).join(" | ") + " |"), ""].join("\n");
}

// maxNewFiles (optional, a non-negative safe integer): the pre-authorized number of migration files this run may APPLY. It is judged inside the transaction, under the advisory lock,
// against the files of the verified list that the database's own ledger has not applied yet. That is the number the run really executes, whatever the pull request added:
// a backlog of several earlier batches that were never applied counts in full, a retry whose files are already in the ledger counts zero.
export async function migrate({ target, batches, expected, output, seed, expectedDir, snapshots, maxNewFiles }) {
  if (!["local", "test", "production"].includes(target) || !batches.length) throw new Error("Select a fixed migration target and verified SHA list");
  if (maxNewFiles !== undefined && !(Number.isSafeInteger(maxNewFiles) && maxNewFiles >= 0)) throw new Error("Use a non-negative integer for the pre-authorized file count");
  const scope = target === "production" ? "prod" : "test";
  const schema = "business_" + scope;
  const role = scope + "_migrator";
  const client = await connect(target, scope);
  await client.connect();
  try {
    await client.query("begin");
    await client.query("set local lock_timeout = '20s'; set local statement_timeout = '120s'");
    if (target === "local") await client.query("set local role test_migrator");
    await client.query("set local search_path to " + schema + ", pg_catalog");
    const identity = (await client.query("select current_user as role, current_schema() as schema")).rows[0];
    if (identity.role !== role || identity.schema !== schema) throw new Error("Check effective schema and migration role");
    await assertIsolation(client, scope, schema, role);
    await client.query("select pg_advisory_xact_lock(hashtextextended($1,0))", ["business-migrate:" + schema]);
    await client.query(`
      create table if not exists _business_migrations(name text primary key, digest text not null, release_sha text not null);
      create table if not exists _business_releases(position integer primary key, sha text not null unique, types text not null);
      alter table _business_migrations enable row level security;
      alter table _business_releases enable row level security;
      revoke all on _business_migrations, _business_releases from public;
    `);
    const ledger = new Map((await client.query("select name, digest from _business_migrations")).rows.map((row) => [row.name, row.digest]));
    const releases = (await client.query("select sha, types from _business_releases order by position")).rows;
    const evidence = new Map();
    // The manual bootstrap recorded the reviewed PR head before the baseline merge exists.
    const bootstrap = batches[0].sha;
    if (target === "test" && batches[0].reviewedSha && !releases.length) {
      throw new Error("The maintainer must bootstrap the test schema from the reviewed PR first");
    }
    if (releases.length && releases[0].sha !== bootstrap) {
      const original = releases[0];
      const unchangedBootstrap = target === "test" && batches[0].reviewedBootstrap === true &&
        batches.length === 1 && releases.length === 1 && shaPattern.test(original.sha) && original.types === expected &&
        ledger.size === batches[0].files.length && batches[0].files.every((file) => ledger.get(file.name) === file.digest);
      if (unchangedBootstrap) {
        // A reviewed descendant may replace the PR-head marker before the first integration merge.
        git("merge-base", "--is-ancestor", original.sha, bootstrap);
      } else if (!batches[0].reviewedSha || original.sha !== batches[0].reviewedSha) {
        throw new Error("Bootstrap SHA and baseline disagree");
      }
      await client.query("update _business_releases set sha = $1 where position = 0", [bootstrap]);
      original.sha = bootstrap;
    }
    if (releases.length > batches.length) throw new Error("Requested target precedes the migration ledger");
    if (maxNewFiles !== undefined) {
      const pending = batches.reduce((sum, batch) => sum + batch.files.filter((file) => !ledger.has(file.name)).length, 0);
      if (pending > maxNewFiles) throw new Error("Production migrations exceed the pre-authorized file count (" + pending + " > " + maxNewFiles + ")");
    }
    // The transaction that carries a declared destructive migration lets each statement run up to 600 seconds (copying and reading back a whole table is slow); every other transaction keeps the 120 seconds set above.
    // `set local` lasts only for this transaction. The wait for a lock stays 20 seconds.
    const timeouts = migrationTimeouts(batches.flatMap((batch) => batch.files).filter((file) => !ledger.has(file.name)), target);
    if (timeouts.statementTimeout !== "120s") await client.query("set local statement_timeout = '" + timeouts.statementTimeout + "'");
    const backups = [];
    for (const [index, batch] of batches.entries()) {
      if (releases[index] && releases[index].sha !== batch.sha) throw new Error("Release ledger differs from the verified first-parent history");
      for (const file of batch.files) {
        if (ledger.has(file.name) && ledger.get(file.name) !== file.digest) throw new Error("Restore the applied migration checksum: " + file.name);
        if (!ledger.has(file.name)) {
          try {
            const sql = safeMigration(file.source, file.name, scope, { bootstrap: file.bootstrap === true });
            // A declared destructive file is backed up first, in this same transaction; any failure rolls everything back before a single statement of the file runs.
            const declaration = backupApplies(target) ? parseDestructiveDeclaration(file.source, file.name) : null;
            if (declaration !== null) {
              const made = await backupDeclared(client, { schema, scope, file, releaseSha: batch.sha, declaration });
              backups.push(...made.map((entry) => ({ file: file.name, ...entry })));
            }
            await client.query(sql);
            await client.query("insert into _business_migrations(name,digest,release_sha) values($1,$2,$3)", [file.name, file.digest, batch.sha]);
          } catch (error) {
            throw Object.assign(new Error("Migration failed: " + batch.sha + " " + file.name + " " + (error.backupCode ?? "SQLSTATE " + (error.code ?? "validation"))),
              error.backupCode ? { hint: error.hint } : {});
          }
        }
        ledger.delete(file.name);
      }
      const types = releases[index]?.types ?? await schemaTypes(client, schema);
      if (expectedDir && readFileSync(expectedDir + "/" + batch.sha + ".ts", "utf8") !== types) {
        throw new Error("Database types differ from the trusted rehearsal for " + batch.sha);
      }
      if (batch.frozenTypes !== undefined && batch.frozenTypes !== types) {
        throw new Error("Type synchronization does not match the reviewed schema for " + batch.sha);
      }
      if (!releases[index]) {
        await assertTables(client, schema, scope);
        await client.query("insert into _business_releases(position,sha,types) values($1,$2,$3)", [index, batch.sha, types]);
      }
      evidence.set(batch.sha, types);
    }
    if (ledger.size) throw new Error("Verified migration list omitted applied files");
    if (seed && scope === "test") {
      if (checkSeed(seed)) await client.query(seed);
    }
    await assertTables(client, schema, scope);
    const types = await schemaTypes(client, schema);
    if (types !== evidence.get(batches.at(-1).sha)) throw new Error("Current schema differs from the release ledger");
    if (expected !== undefined && types !== expected) throw new Error("Database types differ from the reviewed expected types");
    await client.query("commit");
    if (snapshots) {
      mkdirSync(snapshots, { recursive: true });
      for (const [sha, file] of evidence) writeFileSync(snapshots + "/" + sha + ".ts", file);
    }
    if (output) {
      writeFileSync(output, types);
      // A file backed up in this run lists what was saved (the _backups ledger in the backup schema is the authoritative record).
      writeFileSync(output + ".manifest.json", JSON.stringify(batches.map(({ sha, files }) => ({
        sha, files: files.map(({ name, digest }) => {
          const saved = backups.filter((entry) => entry.file === name).map(({ object, backupTable, rows, digest: hash }) => ({ object, backupTable, rows, digest: hash }));
          return { name, sha256: digest, ...(saved.length ? { backups: saved } : {}) };
        }),
      })), null, 2) + "\n");
    }
    return { backups };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

// The pre-authorized file count for a production run, from the last check before the write (trusted-release.mjs production-recheck, run by migrate.yml right before this script):
// PRODUCTION_ACTOR says who is starting the run; a machine account carries PRODUCTION_FILE_CAP (the authorization file's count on the current main), the maintainer is not capped.
// A production run with no recheck result (no PRODUCTION_ACTOR, an unknown one, a machine account without a valid count) is refused. Other targets are never capped.
export function productionCap(target, env) {
  if (target !== "production") return undefined;
  const actor = env.PRODUCTION_ACTOR;
  if (actor === "maintainer") return undefined;
  if (actor !== "machine" || !/^(0|[1-9][0-9]*)$/.test(env.PRODUCTION_FILE_CAP ?? "") || !Number.isSafeInteger(Number(env.PRODUCTION_FILE_CAP))) {
    throw new Error("Run production migrations after the last authorization check (PRODUCTION_ACTOR and, for the machine account, PRODUCTION_FILE_CAP)");
  }
  return Number(env.PRODUCTION_FILE_CAP);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "checkup") {
      await checkup({ scope: process.argv[3] });
    } else {
      const [target, releasePath, output, expectation, snapshots] = process.argv.slice(2);
      const releases = JSON.parse(readFileSync(releasePath, "utf8"));
      const batches = collectBatches(releases);
      batches[0].reviewedSha = releases[0].reviewedSha;
      batches[0].reviewedBootstrap = releases[0].reviewedBootstrap;
      const head = batches.at(-1).sha;
      const expected = expectation === "committed" || target === "production" ? git("show", head + ":src/lib/database.types.ts") :
        expectation && !expectation.startsWith("dir:") ? readFileSync(expectation, "utf8") : undefined;
      const expectedDir = expectation?.startsWith("dir:") ? expectation.slice(4) : undefined;
      for (const [index, release] of releases.entries()) {
        if (release.typeSync) batches[index].frozenTypes = git("show", release.sha + ":src/lib/database.types.ts");
      }
      const seed = target === "production" ? undefined : git("show", batches[0].sha + ":" + SEED_FILE);
      const { backups } = await migrate({ target, batches, expected, output, seed, expectedDir, snapshots, maxNewFiles: productionCap(target, process.env) });
      // The job summary lists the backups made by this run (the same content as the manifest's backups field); a summary that cannot be written does not undo the committed migration.
      if (backups.length && process.env.GITHUB_STEP_SUMMARY) {
        try {
          appendFileSync(process.env.GITHUB_STEP_SUMMARY, backupSummary(backups));
        } catch {
          console.error("Could not write the job summary; the backups are recorded in the backup schema's _backups table.");
        }
      }
    }
  } catch (error) {
    console.error(error.code ? "Migration database rejected the request. SQLSTATE " + error.code : error.message + (error.hint ? "\n" + error.hint : ""));
    process.exitCode = 1;
  }
}
