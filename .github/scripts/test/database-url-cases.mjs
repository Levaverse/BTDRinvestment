// 数据库连接核对与体检（M7A 1.7b 第一段）：
// - databaseClientConfig：远端数据库的连接串必须和维护者配置的主机、库名、角色完全相等，直连（非池化）、默认端口、只许 sslmode 与 channel_binding 两个参数；
// - connect 的生产分支：缺生产主机或库名、生产主机等于测试主机，都在连库（甚至加载 pg）之前失败；
// - checkup：db-advisors.yml 用的只读体检，假客户端记录每条 SQL；
// - assertIsolation 对另一侧 schema 不存在的处理、服务商预置角色名来自 PROVIDER_PUBLIC_ROLES；
// - 三个工作流的静态形状（读原件文本；带执行器标记的 db-advisors.yml 不在这里解析 YAML）。
// 全部离线：不连数据库，不装 pg。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { PROVIDER_PUBLIC_ROLES, SEED_FILE, checkup, databaseClientConfig, migrate } from "../migrate-schema.mjs";
import { isTemplateRepo } from "./helpers/template-only.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const script = read("../migrate-schema.mjs");
const advisors = read("../../workflows/db-advisors.yml");
const manual = read("../../workflows/migrate.yml");
const integration = read("../../workflows/migrate-integration.yml");

// ───────── databaseClientConfig ─────────

const HOST = "ep-calm-1.us-east-2.aws.neon.tech";
const base = { role: "test_migrator", host: HOST, database: "neondb" };
const GOOD = "postgresql://test_migrator:pw@" + HOST + "/neondb?sslmode=require&channel_binding=require";

describe("databaseClientConfig：连接串必须是维护者配置的那一个", () => {
  test("正例：Neon 默认连接串（sslmode 与 channel_binding=require）→ 去掉查询参数，证书校验开启，channel binding 映射成 enableChannelBinding", () => {
    const config = databaseClientConfig(GOOD, base);
    assert.ok(!config.connectionString.includes("?"), config.connectionString);
    assert.equal(config.connectionString, "postgresql://test_migrator:pw@" + HOST + "/neondb");
    assert.equal(config.enableChannelBinding, true);
    assert.equal(config.ssl.rejectUnauthorized, true);
    assert.equal(config.connectionTimeoutMillis, 15000);
  });
  test("正例：不带参数、显式 5432 端口；channel_binding 是 prefer 或 disable 时不要求绑定；sslmode=verify-full", () => {
    const plain = databaseClientConfig("postgres://test_migrator:pw@db.example.invalid:5432/app", { role: "test_migrator", host: "db.example.invalid", database: "app" });
    assert.equal(plain.enableChannelBinding, false);
    assert.equal(plain.ssl.rejectUnauthorized, true);
    for (const binding of ["prefer", "disable"]) {
      assert.equal(databaseClientConfig("postgresql://test_migrator:pw@" + HOST + "/neondb?channel_binding=" + binding, base).enableChannelBinding, false, binding);
    }
    assert.ok(databaseClientConfig("postgresql://test_migrator:pw@" + HOST + "/neondb?sslmode=verify-full", base));
  });
  test("正例：生产角色与生产库名（角色和库名都是传入的值，不是写死的）", () => {
    const config = databaseClientConfig("postgresql://prod_migrator:pw@prod-1.example.invalid/prod_db?sslmode=require", { role: "prod_migrator", host: "prod-1.example.invalid", database: "prod_db" });
    assert.equal(config.connectionString, "postgresql://prod_migrator:pw@prod-1.example.invalid/prod_db");
  });

  const refuse = (name, raw, options = base) => test("反例：" + name, () => {
    assert.throws(() => databaseClientConfig(raw, options), (error) => {
      assert.match(error.message, /^Check the configured database host, name, role and direct connection$/);
      assert.ok(!error.message.includes("pw"), "报错文字不含连接串");
      return true;
    });
  });
  const POOLER = "ep-calm-1-pooler.us-east-2.aws.neon.tech";
  refuse("池化主机（主机名含 -pooler.，即使 host 也配成它）", "postgresql://test_migrator:pw@" + POOLER + "/neondb?sslmode=require", { ...base, host: POOLER });
  refuse("主机和配置的不相等", "postgresql://test_migrator:pw@ep-other-2.us-east-2.aws.neon.tech/neondb");
  refuse("主机只是配置值的前缀（不是后缀匹配也不是包含）", "postgresql://test_migrator:pw@" + HOST + ".evil.example.invalid/neondb");
  refuse("配置的 host 为空", GOOD, { ...base, host: "" });
  refuse("配置的 host 不是字符串", GOOD, { ...base, host: undefined });
  refuse("用户名是别的角色（test_web）", "postgresql://test_web:pw@" + HOST + "/neondb");
  refuse("用户名带项目标识（Supabase 会话池的 角色.项目标识）", "postgresql://test_migrator.abcd:pw@" + HOST + "/neondb");
  refuse("库名是 /postgres（和配置的不相等）", "postgresql://test_migrator:pw@" + HOST + "/postgres");
  refuse("库名多一层路径", "postgresql://test_migrator:pw@" + HOST + "/neondb/extra");
  refuse("端口 6543（Supabase 事务池）", "postgresql://test_migrator:pw@" + HOST + ":6543/neondb");
  refuse("参数 options=x", "postgresql://test_migrator:pw@" + HOST + "/neondb?options=x");
  refuse("sslmode=disable", "postgresql://test_migrator:pw@" + HOST + "/neondb?sslmode=disable");
  refuse("sslmode 不在 require / verify-full 里（prefer）", "postgresql://test_migrator:pw@" + HOST + "/neondb?sslmode=prefer");
  refuse("两个 sslmode", "postgresql://test_migrator:pw@" + HOST + "/neondb?sslmode=require&sslmode=require");
  refuse("channel_binding=bogus", "postgresql://test_migrator:pw@" + HOST + "/neondb?channel_binding=bogus");
  refuse("两个 channel_binding", "postgresql://test_migrator:pw@" + HOST + "/neondb?channel_binding=require&channel_binding=prefer");
  refuse("没有密码", "postgresql://test_migrator@" + HOST + "/neondb");
  refuse("密码为空", "postgresql://test_migrator:@" + HOST + "/neondb");
  refuse("协议 http:", "http://test_migrator:pw@" + HOST + "/neondb");
  refuse("不是网址的字符串", "not a url");
  refuse("没有配置连接串（undefined）", undefined);
  refuse("连接串为空字符串", "");
  refuse("带片段 #（连接串里没有它的用处，不放行）", "postgresql://test_migrator:pw@" + HOST + "/neondb#frag");
  refuse("库名含空格（database 为 neon db）", "postgresql://test_migrator:pw@" + HOST + "/neon%20db", { ...base, database: "neon db" });
  refuse("库名含斜杠", "postgresql://test_migrator:pw@" + HOST + "/a/b", { ...base, database: "a/b" });
  refuse("库名为空", "postgresql://test_migrator:pw@" + HOST + "/", { ...base, database: "" });
  refuse("角色不是字符串", GOOD, { ...base, role: undefined });
});

// ───────── connect 的生产分支（经 migrate，不连库：核对都在加载 pg 之前） ─────────

const KEYS = ["SCHEMA_DATABASE_URL", "EXPECTED_DATABASE_HOST", "EXPECTED_DATABASE_NAME", "EXPECTED_PRODUCTION_DATABASE_HOST", "EXPECTED_PRODUCTION_DATABASE_NAME"];
async function withEnv(values, action) {
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(values)) if (value !== undefined) process.env[key] = value;
  try {
    return await action();
  } finally {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}
const batches = [{ sha: "a".repeat(40), files: [] }];
const PROD_URL = "postgresql://prod_migrator:pw@prod-1.example.invalid/prod_db?sslmode=require";
const production = { SCHEMA_DATABASE_URL: PROD_URL, EXPECTED_DATABASE_HOST: HOST, EXPECTED_DATABASE_NAME: "neondb", EXPECTED_PRODUCTION_DATABASE_HOST: "prod-1.example.invalid", EXPECTED_PRODUCTION_DATABASE_NAME: "prod_db" };

describe("connect：生产有自己的主机与库名，缺了或和测试相同就在连库之前停下", () => {
  test("生产缺 EXPECTED_PRODUCTION_DATABASE_HOST 或 EXPECTED_PRODUCTION_DATABASE_NAME（含空字符串）→ Configure EXPECTED_PRODUCTION_DATABASE_HOST…", async () => {
    for (const drop of [{ EXPECTED_PRODUCTION_DATABASE_HOST: undefined }, { EXPECTED_PRODUCTION_DATABASE_NAME: undefined }, { EXPECTED_PRODUCTION_DATABASE_HOST: "" }, { EXPECTED_PRODUCTION_DATABASE_NAME: "" }]) {
      const env = Object.fromEntries(Object.entries({ ...production, ...drop }).filter(([, value]) => value !== undefined));
      await withEnv(env, () => assert.rejects(() => migrate({ target: "production", batches }), /^Error: Configure EXPECTED_PRODUCTION_DATABASE_HOST and EXPECTED_PRODUCTION_DATABASE_NAME$/, JSON.stringify(drop)));
    }
  });
  test("生产主机等于测试主机 → Production and test must use separate database projects", async () => {
    await withEnv({ ...production, EXPECTED_PRODUCTION_DATABASE_HOST: HOST, SCHEMA_DATABASE_URL: "postgresql://prod_migrator:pw@" + HOST + "/prod_db" },
      () => assert.rejects(() => migrate({ target: "production", batches }), /Production and test must use separate database projects/));
  });
  test("生产连接串不符合生产的主机、库名或角色（用了测试库的连接串、测试角色）→ 报通用的核对失败，文字不含连接串", async () => {
    for (const url of ["postgresql://test_migrator:pw@prod-1.example.invalid/prod_db", "postgresql://prod_migrator:pw@" + HOST + "/neondb", "postgresql://prod_migrator:pw@prod-1.example.invalid/neondb", "postgresql://prod_migrator:pw@prod-1-pooler.example.invalid/prod_db"]) {
      await withEnv({ ...production, SCHEMA_DATABASE_URL: url }, () => assert.rejects(() => migrate({ target: "production", batches }), (error) => {
        assert.equal(error.message, "Check the configured database host, name, role and direct connection");
        return true;
      }, url));
    }
  });
  test("测试目标用 EXPECTED_DATABASE_HOST 与 EXPECTED_DATABASE_NAME：没配、或连接串对不上 → 核对失败；生产的两个变量对测试目标没有作用", async () => {
    const reject = (env, message) => withEnv(env, () => assert.rejects(() => migrate({ target: "test", batches }), message));
    const test_ = { SCHEMA_DATABASE_URL: GOOD.replace("?sslmode=require&channel_binding=require", ""), EXPECTED_DATABASE_HOST: HOST, EXPECTED_DATABASE_NAME: "neondb" };
    await reject({ ...test_, EXPECTED_DATABASE_HOST: undefined }, /Check the configured database host/);
    await reject({ ...test_, EXPECTED_DATABASE_NAME: undefined }, /Check the configured database host/);
    await reject({ ...test_, EXPECTED_DATABASE_NAME: "other" }, /Check the configured database host/);
    await reject({ SCHEMA_DATABASE_URL: PROD_URL, EXPECTED_PRODUCTION_DATABASE_HOST: "prod-1.example.invalid", EXPECTED_PRODUCTION_DATABASE_NAME: "prod_db" }, /Check the configured database host/);
  });
});

// ───────── 假客户端 ─────────

const SHA = "b".repeat(40);
function fakeClient(options = {}) {
  const { identity = { role: "test_migrator", schema: "business_test" }, free = true, sibling = false, restricted = [], memberships = [], publicGrants = [], tables = [], release = [{ sha: SHA }], fail = {} } = options;
  const log = [];
  const rows = (list) => ({ rows: list, rowCount: list.length });
  const client = {
    log,
    ended: false,
    connected: false,
    async connect() { client.connected = true; },
    async end() { client.ended = true; },
    async query(sql, params) {
      const text = sql.trim();
      log.push({ sql: text, params });
      for (const [pattern, error] of Object.entries(fail)) if (new RegExp(pattern).test(text)) throw error;
      if (/select current_user as role, current_schema\(\) as schema/.test(text)) return rows([identity]);
      if (/pg_try_advisory_xact_lock_shared/.test(text)) return rows([{ free }]);
      if (/^select 1 from pg_namespace where nspname = \$1$/.test(text)) return rows(sibling ? [{ "?column?": 1 }] : []);
      if (/^select rolname from pg_roles where rolname = any\(\$1\) and/.test(text)) return rows(restricted);
      if (/^select r\.rolname from pg_roles r/.test(text)) return rows(memberships);
      if (/aclexplode\(coalesce\(n\.nspacl/.test(text)) return rows(publicGrants);
      if (/^select c\.relname from pg_class c/.test(text)) return rows(tables);
      if (/^select sha from _business_releases order by position desc limit 1$/.test(text)) return rows(release);
      return rows([]);
    },
  };
  return client;
}
async function capture(action) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    return { lines, result: await action() };
  } catch (error) {
    return { lines, error };
  } finally {
    console.log = original;
  }
}
const run = (options = {}, ...rest) => {
  const scope = rest.length ? rest[0] : "test"; // an explicit undefined stays undefined
  const client = fakeClient(options);
  return capture(() => checkup({ scope, client })).then((got) => ({ ...got, client }));
};
const isolationQueries = (client) => client.log.filter(({ sql }) => /pg_roles|pg_namespace|pg_class/.test(sql));

describe("checkup：只读事务里的体检", () => {
  test("正例：成功，打印检查通过与最后一次应用的发布提交号", async () => {
    const got = await run();
    assert.equal(got.error, undefined);
    assert.deepEqual(got.lines, ["Database checkup passed for business_test", "Last applied release: " + SHA]);
  });
  test("正例：账本里还没有发布时打印 none", async () => {
    const got = await run({ release: [] });
    assert.deepEqual(got.lines.at(-1), "Last applied release: none");
  });
  test("第一条 SQL 恰好是可重复读的只读事务，最后一条是 rollback；每条 SQL 的第一个词只能是 begin、set、select、rollback（没有写语句）", async () => {
    const got = await run();
    const sql = got.client.log.map((entry) => entry.sql);
    assert.equal(sql[0], "begin transaction isolation level repeatable read read only");
    assert.equal(sql.at(-1), "rollback");
    for (const statement of sql) assert.match(statement, /^(?:begin|set|select|rollback)\b/i, statement);
    assert.ok(sql.some((statement) => /^set local statement_timeout = '30s'; set local lock_timeout = '5s'$/.test(statement)), "SQL 时限 30 秒、锁等待 5 秒");
    assert.ok(sql.some((statement) => /^set local search_path to business_test, pg_catalog$/.test(statement)));
  });
  test("传入的客户端由调用方管理：checkup 不连接、不关闭它", async () => {
    const got = await run();
    assert.equal(got.client.connected, false);
    assert.equal(got.client.ended, false);
  });
  test("锁查询是对 business_test 试取共享咨询锁（与迁移的排他锁同一个键）", async () => {
    const got = await run();
    const lock = got.client.log.find(({ sql }) => /pg_try_advisory_xact_lock_shared/.test(sql));
    assert.deepEqual(lock.params, ["business-migrate:business_test"]);
  });
  test("反例：越权查询（数据库级权限、跨 schema）返回一行 → Revoke database and cross-schema privileges，最后一条是 rollback，没有写任何东西", async () => {
    const got = await run({ restricted: [{ rolname: "test_web" }] });
    assert.match(got.error?.message ?? "", /^Revoke database and cross-schema privileges$/);
    assert.equal(got.client.log.at(-1).sql, "rollback");
    assert.deepEqual(got.lines, []);
  });
  test("反例：角色成员关系、公开授权、业务表的行级权限各自让体检失败，并回滚", async () => {
    for (const [options, message] of [
      [{ memberships: [{ rolname: "test_web" }] }, /Remove business role memberships/],
      [{ publicGrants: [{}] }, /Revoke public or runtime CREATE schema privileges/],
      [{ tables: [{ relname: "notes" }, { relname: "tags" }] }, /Fix RLS, explicit policies and role grants on notes, tags/],
    ]) {
      const got = await run(options);
      assert.match(got.error?.message ?? "", message);
      assert.equal(got.client.log.at(-1).sql, "rollback");
      assert.deepEqual(got.lines, []);
    }
  });
  test("反例：迁移正在持锁（共享锁取不到）→ 报 schema lock 并回滚；之后没有任何隔离查询", async () => {
    const got = await run({ free: false });
    assert.match(got.error?.message ?? "", /schema lock/);
    assert.equal(got.client.log.at(-1).sql, "rollback");
    assert.deepEqual(isolationQueries(got.client), [], "没有读到跨提交的状态");
    assert.deepEqual(got.lines, []);
  });
  test("反例：锁查询没有返回行 → 同样按持锁处理，不放行", async () => {
    const client = fakeClient();
    const query = client.query.bind(client);
    client.query = async (sql, params) => (/pg_try_advisory_xact_lock_shared/.test(sql) ? { rows: [], rowCount: 0 } : query(sql, params));
    const got = await capture(() => checkup({ scope: "test", client }));
    assert.match(got.error?.message ?? "", /schema lock/);
  });
  test("反例：当前角色或 schema 不对 → 抛错并回滚，之后没有锁查询也没有隔离查询", async () => {
    for (const identity of [{ role: "prod_migrator", schema: "business_test" }, { role: "test_migrator", schema: "public" }, undefined]) {
      const client = fakeClient({ identity });
      const query = client.query.bind(client);
      if (identity === undefined) client.query = async (sql, params) => (/current_user as role/.test(sql) ? { rows: [], rowCount: 0 } : query(sql, params));
      const got = await capture(() => checkup({ scope: "test", client }));
      assert.match(got.error?.message ?? "", /^Check effective schema and migration role$/);
      assert.equal(client.log.at(-1).sql, "rollback");
      assert.ok(!client.log.some(({ sql }) => /advisory|pg_roles|pg_namespace|pg_class/.test(sql)));
    }
  });
  test("反例：scope 不是 test（production、缺省、别的字符串）→ 抛错，零查询", async () => {
    for (const scope of ["production", "prod", undefined, "", "test "]) {
      const got = await run({}, scope);
      assert.match(got.error?.message ?? "", /^The scheduled checkup only reads the test schema$/, String(scope));
      assert.deepEqual(got.client.log, [], String(scope));
    }
    await assert.rejects(() => checkup(), /only reads the test schema/);
  });
  test("反例：锁等待超时一类的数据库错误向上抛（原样，带 SQLSTATE），最后一条是 rollback", async () => {
    const error = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
    const got = await run({ fail: { "pg_try_advisory_xact_lock_shared": error } });
    assert.equal(got.error, error);
    assert.equal(got.client.log.at(-1).sql, "rollback");
  });
  test("回滚本身失败也不吞掉原来的错误", async () => {
    const original = new Error("boom");
    const client = fakeClient({ fail: { "^select current_user": original } });
    const query = client.query.bind(client);
    client.query = async (sql, params) => {
      if (sql.trim() === "rollback") throw new Error("connection lost");
      return query(sql, params);
    };
    const got = await capture(() => checkup({ scope: "test", client }));
    assert.equal(got.error, original);
  });
});

// ───────── 另一侧 schema 与预置角色名 ─────────

describe("assertIsolation（经 checkup）：另一侧 schema 不存在时不查它", () => {
  const restrictedQuery = (client) => client.log.find(({ sql }) => /^select rolname from pg_roles where rolname = any\(\$1\) and/.test(sql));
  test("pg_namespace 查另一侧（business_prod）返回 0 行 → 越权查询不含 has_schema_privilege(rolname, $2，参数只有 [appRoles]，体检通过", async () => {
    const got = await run({ sibling: false });
    assert.equal(got.error, undefined);
    const query = restrictedQuery(got.client);
    assert.ok(!query.sql.includes("has_schema_privilege(rolname, $2"), query.sql);
    assert.ok(!query.sql.includes("$2"));
    assert.equal(query.params.length, 1);
    assert.deepEqual(query.params[0], ["test_migrator", "test_web", "test_worker"]);
    const probe = got.client.log.find(({ sql }) => /^select 1 from pg_namespace where nspname = \$1$/.test(sql));
    assert.deepEqual(probe.params, ["business_prod"]);
  });
  test("返回 1 行 → 越权查询带 has_schema_privilege(rolname, $2, 'USAGE, CREATE')，参数是 [appRoles, 另一侧 schema]；它返回一行就抛错", async () => {
    const ok = await run({ sibling: true });
    assert.equal(ok.error, undefined);
    const query = restrictedQuery(ok.client);
    assert.ok(query.sql.includes("has_schema_privilege(rolname, $2, 'USAGE, CREATE')"), query.sql);
    assert.deepEqual(query.params, [["test_migrator", "test_web", "test_worker"], "business_prod"]);
    const bad = await run({ sibling: true, restricted: [{ rolname: "test_worker" }] });
    assert.match(bad.error?.message ?? "", /^Revoke database and cross-schema privileges$/);
  });
  test("另一侧不存在时，数据库级的越权（建库、建角色、数据库 CREATE）仍在同一条查询里", async () => {
    const got = await run({ sibling: false });
    const { sql } = restrictedQuery(got.client);
    for (const part of ["rolsuper", "rolcreatedb", "rolcreaterole", "rolbypassrls", "rolreplication", "has_database_privilege(rolname, current_database(), 'CREATE')"]) {
      assert.ok(sql.includes(part), part);
    }
  });
});

describe("服务商预置角色名：来自 PROVIDER_PUBLIC_ROLES，SQL 里没有写死", () => {
  test("常量：Supabase 的 anon 与 authenticated，Neon 数据接口的 anonymous；冻结；SEED_FILE 是 db/seed.sql（第二段改名）", () => {
    assert.deepEqual([...PROVIDER_PUBLIC_ROLES], ["anon", "anonymous", "authenticated"]);
    assert.ok(Object.isFrozen(PROVIDER_PUBLIC_ROLES));
    assert.equal(SEED_FILE, "db/seed.sql");
  });
  test("assertIsolation 与 assertTables 的 SQL 都不含 'anon'、'anonymous'、'authenticated' 字面，它们的参数数组里带着 PROVIDER_PUBLIC_ROLES", async () => {
    const got = await run({ sibling: true });
    assert.equal(got.error, undefined);
    for (const { sql } of got.client.log) {
      for (const literal of ["'anon'", "'anonymous'", "'authenticated'"]) assert.ok(!sql.includes(literal), literal + " 写死在 SQL 里：" + sql);
    }
    const publicGrants = got.client.log.find(({ sql }) => /aclexplode\(coalesce\(n\.nspacl/.test(sql));
    const tables = got.client.log.find(({ sql }) => /^select c\.relname from pg_class c/.test(sql));
    for (const query of [publicGrants, tables]) {
      assert.ok(query.params.includes(PROVIDER_PUBLIC_ROLES), query.sql);
      assert.match(query.sql, /rolname = any\(\$3\)/);
      assert.equal(query.params.indexOf(PROVIDER_PUBLIC_ROLES), 2);
    }
    // 业务表那条查询里，策略的角色与表的授权两处都用它。
    assert.equal(tables.sql.split("rolname = any($3)").length - 1, 2);
  });
  test("migrate-schema.mjs 里不再有 Supabase 管理接口、会话池主机或项目标识变量", () => {
    for (const residue of ["api.supabase.com", ".pooler.supabase.com", "SUPABASE_PROJECT_REF", "SUPABASE_DB_CA_CERT_BASE64", "rolname in ('anon'"]) {
      assert.ok(!script.includes(residue), residue);
    }
  });
});

// ───────── 工作流的静态形状 ─────────

describe("db-advisors.yml：只读体检，不再调用服务商接口", () => {
  test("不含 api.supabase.com、不含 SUPABASE_；含 migrate-schema.mjs checkup test；不再有令牌与项目标识", () => {
    assert.ok(!advisors.includes("api.supabase.com"));
    assert.ok(!advisors.includes("SUPABASE_"));
    assert.ok(!/Bearer|fetch\(/.test(advisors));
    assert.ok(advisors.includes("node .github/scripts/migrate-schema.mjs checkup test"));
  });
  test("每个含 ${{ 的行：要么是 env 下的 NAME: ${{ secrets|vars.NAME }}，要么是作业的 if: 行", () => {
    const lines = advisors.split("\n").filter((line) => line.includes("${{"));
    assert.ok(lines.length >= 4);
    for (const line of lines) {
      assert.ok(/^\s+[A-Z0-9_]+: \$\{\{ (?:secrets|vars)\.[A-Z0-9_]+ \}\}$/.test(line) || /^\s+if: .*\bvars\.DB_ADVISORS_ENABLED\b/.test(line), line);
    }
    const env = new Map(lines.filter((line) => !/^\s+if:/.test(line)).map((line) => /^\s+([A-Z0-9_]+): \$\{\{ (?:secrets|vars)\.([A-Z0-9_]+) \}\}$/.exec(line).slice(1, 3)));
    assert.deepEqual([...env], [["SCHEMA_DATABASE_URL", "TEST_MIGRATOR_DATABASE_URL"], ["EXPECTED_DATABASE_HOST", "EXPECTED_DATABASE_HOST"], ["EXPECTED_DATABASE_NAME", "EXPECTED_DATABASE_NAME"], ["DATABASE_CA_CERT_BASE64", "DATABASE_CA_CERT_BASE64"]]);
  });
  test("触发事件、权限、作业名、环境、两块 if 都没变；检出不留凭据；只读权限", () => {
    assert.match(advisors, /^name: test database advisors\non:\n  workflow_call:\n  workflow_dispatch:\n  schedule:\n    - cron: '0 22 \* \* \*'\npermissions:\n  contents: read\njobs:\n  security:\n/);
    const ifCloud = "    if: github.ref == 'refs/heads/main'\n";
    const ifLocal = "    if: github.ref == 'refs/heads/main' && (github.event_name != 'schedule' || vars.DB_ADVISORS_ENABLED == 'true')\n";
    if (isTemplateRepo) assert.ok(advisors.includes("#@cloud\n" + ifCloud + "#@/cloud\n#@local\n" + ifLocal + "#@/local\n"));
    else {
      // 定型后的项目：只留所选执行器那一行，标记行都删掉了
      const executor = readFileSync(new URL("../../../.ai/executor", import.meta.url), "utf8").trim();
      assert.ok(advisors.includes(executor === "local" ? ifLocal : ifCloud) && !/^#@/m.test(advisors), executor);
    }
    assert.ok(advisors.includes("    environment: db-admin\n"));
    assert.ok(advisors.includes("      - uses: actions/checkout@v4\n        with:\n          persist-credentials: false\n"));
    assert.ok(!/permissions:\s*\n\s+(?:contents|statuses|actions|checks|pull-requests): write/.test(advisors));
  });
  test("证书只在配了变量时写文件，写完只设 NODE_EXTRA_CA_CERTS；run 脚本里没有 ${{ }}", () => {
    assert.ok(advisors.includes('if [[ -n "$DATABASE_CA_CERT_BASE64" ]]; then'));
    assert.ok(advisors.includes('export NODE_EXTRA_CA_CERTS="$certificate"\n'));
    const run = advisors.slice(advisors.indexOf("        run: |"));
    assert.ok(!run.includes("${{"));
  });
});

describe("migrate.yml 与 migrate-integration.yml：新变量、证书按需", () => {
  for (const [name, text] of [["migrate.yml", manual], ["migrate-integration.yml", integration]]) {
    test(name + "：不再有 SUPABASE_PROJECT_REF 与 SUPABASE_DB_CA_CERT_BASE64；有 EXPECTED_DATABASE_NAME 与 DATABASE_CA_CERT_BASE64；证书不再是必填", () => {
      assert.ok(!text.includes("SUPABASE_PROJECT_REF"));
      assert.ok(!text.includes("SUPABASE_DB_CA_CERT_BASE64"));
      assert.ok(text.includes("EXPECTED_DATABASE_NAME: ${{ vars.EXPECTED_DATABASE_NAME }}"));
      assert.ok(text.includes("DATABASE_CA_CERT_BASE64: ${{ vars.DATABASE_CA_CERT_BASE64 }}"));
      assert.ok(text.includes('if [[ -n "$DATABASE_CA_CERT_BASE64" ]]; then'));
      assert.ok(!text.includes('test -n "$DATABASE_CA_CERT_BASE64"'));
      assert.ok(!text.includes('"$target" == test ||'));
      assert.ok(text.includes('export NODE_EXTRA_CA_CERTS="$certificate" PGSSLROOTCERT="$certificate"'));
    });
  }
  test("migrate.yml 另有生产的主机与库名，都只在 env 下取自仓库变量；migrate-integration.yml（只迁移测试库）没有它们", () => {
    assert.ok(manual.includes("EXPECTED_PRODUCTION_DATABASE_HOST: ${{ vars.EXPECTED_PRODUCTION_DATABASE_HOST }}"));
    assert.ok(manual.includes("EXPECTED_PRODUCTION_DATABASE_NAME: ${{ vars.EXPECTED_PRODUCTION_DATABASE_NAME }}"));
    assert.ok(!integration.includes("EXPECTED_PRODUCTION_DATABASE"));
  });
  test("类型交叉核对的 Supabase 命令行步骤与遥测开关保留（M7A-D05）；产物文件名已改成 cli，旧名不再出现（第二段）", () => {
    for (const text of [manual, integration]) {
      assert.ok(text.includes("supabase/setup-cli@v1"));
      assert.ok(text.includes('supabase gen types typescript "$@"'), "生成类型经 gen_types 函数（重试、ghcr.io）");
      assert.match(text, /^          gen_types \S+ --db-url /m);
      assert.ok(text.includes("SUPABASE_INTERNAL_IMAGE_REGISTRY: ghcr.io"));
      assert.ok(!/toomanyrequests\|[^']*\bi\/o timeout/.test(text), "连接数据库的超时不算拉镜像被拒");
      assert.ok(text.includes("SUPABASE_TELEMETRY_DISABLED: '1'"));
      assert.ok(!text.includes("supabase.ts"), "旧产物名 expected-supabase.ts / expected/supabase.ts / verified-supabase.ts 不再出现");
      assert.ok(text.includes("verified-cli.ts"));
    }
    assert.ok(manual.includes("expected-cli.ts"));
    assert.ok(integration.includes("expected/cli.ts"));
  });
});
