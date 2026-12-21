// 破坏性迁移先备份再执行（2.3a 阶段 5）：声明的解析与 safeMigration 对四种精确语句的放行（X-1 到 X-11 及补充）、
// 备份与读回核对（B-1 到 B-11 及补充：顺序、失败代码、回滚、重跑、语句时限、强制行级安全与 row_security、清单与作业摘要）。
// 只导入 migrate-schema.mjs 与 change-classes.mjs，不连库、不装 pg：migrate() 在子进程里跑（用解析钩子把 import("pg") 换成 helpers/fake-pg.mjs，
// 假客户端按 SQL 文本应答并记录每条语句；备份 schema 与表的状态由 backup 字段给出）；backupDeclared 直接在进程里用同一个假客户端调用。
// 真实的 create table … as table …、摘要查询与事务回滚在 migrate-integration.yml 的 rehearse 作业里跑（留给项目三）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CLASS_TABLE, STRICT_CLASSES, STRICT_REVIEW_PATHS, classify, requiredChecklistFor } from "../change-classes.mjs";
import {
  BACKUP_FAILURES, backupApplies, backupDeclared, backupSummary, migrate, migrationTimeouts, normalizeSql, parseDestructiveDeclaration, safeMigration,
} from "../migrate-schema.mjs";
import { rebuildSlot } from "../preview-slots-db.mjs";
import { Client, log, state } from "./helpers/fake-pg.mjs";
import { slotClient } from "./helpers/fake-slot-client.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const register = pathToFileURL(fileURLToPath(new URL("./helpers/fake-pg-register.mjs", import.meta.url))).href;
const driver = fileURLToPath(new URL("./helpers/migrate-driver.mjs", import.meta.url));

const NAME = "20260102000000_storefront_destructive_drop_a.sql";
const SCOPE = "test";
// 声明块：每个对象一行。
const decl = (...objects) => ["-- destructive: v1", ...objects.map((object) => "-- destructive-object: " + object)].join("\n") + "\n";
const safe = (source, name = NAME, options) => safeMigration(source, name, SCOPE, options);
const refused = (source, name, options) => assert.throws(() => safe(source, name, options));

describe("声明的解析：parseDestructiveDeclaration", () => {
  test("四种对象，名字不带 schema 前缀；column、type 写 <表>.<列>", () => {
    const parsed = parseDestructiveDeclaration(decl("table orders_legacy", "column orders.note", "type orders.amount", "rows audit_log") + "select 1;\n", NAME);
    assert.deepEqual(parsed, {
      version: 1, objects: [
        { kind: "table", table: "orders_legacy", column: null }, { kind: "column", table: "orders", column: "note" },
        { kind: "type", table: "orders", column: "amount" }, { kind: "rows", table: "audit_log", column: null },
      ],
    });
  });
  test("没有声明、文件名也不含 _destructive_：返回 null；声明前只许空行；换行用 \\n、\\r\\n、\\r 都行", () => {
    assert.equal(parseDestructiveDeclaration("create table t (id int);\n", "20260102000000_storefront_add.sql"), null);
    assert.notEqual(parseDestructiveDeclaration("\n  \n" + decl("table a"), NAME), null);
    assert.notEqual(parseDestructiveDeclaration(decl("table a").replaceAll("\n", "\r\n") + "drop table a;\r\n", NAME), null);
    assert.notEqual(parseDestructiveDeclaration(decl("table a").replaceAll("\n", "\r") + "drop table a;\r", NAME), null);
  });
  const bad = [
    ["声明前有别的内容", "-- note\n" + decl("table a")],
    ["第一行写错版本", "-- destructive: v2\n-- destructive-object: table a\n"],
    ["第一行行尾多一个空格", "-- destructive: v1 \n-- destructive-object: table a\n"],
    ["没有对象行", "-- destructive: v1\ndrop table a;\n"],
    ["对象种类不认识", decl("index a_idx")],
    ["table 带了列", decl("table a.b")],
    ["column 没有列", decl("column a")],
    ["名字带大写", decl("table Orders")],
    ["名字超过 63 个字符", decl("table a" + "b".repeat(63))],
    ["表名带 schema 前缀（X-10）", decl("table business_test.a")],
    ["列名带两层前缀", decl("column a.b.c")],
    ["同一对象写两次", decl("table a", "table a")],
    ["多于 10 个对象", decl(...Array.from({ length: 11 }, (_, index) => "table t" + index))],
    ["对象行行尾多空格", "-- destructive: v1\n-- destructive-object: table a \n"],
    ["对象行少一个空格", "-- destructive: v1\n-- destructive-object:table a\n"],
  ];
  for (const [name, source] of bad) {
    test("格式不对抛错：" + name, () => assert.throws(() => parseDestructiveDeclaration(source + "drop table a;\n", NAME), /^Error: Fix the destructive declaration in 20260102000000_storefront_destructive_drop_a\.sql$/));
  }
  test("有声明 ⇔ 文件名含 _destructive_：两者不一致都抛错", () => {
    assert.throws(() => parseDestructiveDeclaration(decl("table a") + "drop table a;\n", "20260102000000_storefront_add.sql"), /Fix the destructive declaration/);
    assert.throws(() => parseDestructiveDeclaration("drop table a;\n", NAME), /Fix the destructive declaration/);
    assert.throws(() => parseDestructiveDeclaration("", NAME), /Fix the destructive declaration/);
  });
  test("声明之外的任何一行出现 destructive: 或 destructive-object: 就抛错（不论大小写、在不在注释里）", () => {
    for (const extra of [
      "-- destructive-object: table b", "-- destructive: v1", "-- DESTRUCTIVE-OBJECT: table b", "create table t (note text default 'destructive: x');", "-- why destructive : x",
    ]) {
      assert.throws(() => parseDestructiveDeclaration(decl("table a") + "drop table a;\n" + extra + "\n", NAME), /Fix the destructive declaration/, extra);
    }
    assert.throws(() => parseDestructiveDeclaration("create table t (id int);\n-- destructive-object: table b\n", "20260102000000_storefront_add.sql"), /Fix the destructive declaration/);
  });
});

describe("safeMigration：声明过的破坏性语句（X-1 到 X-12）", () => {
  test("X-1 声明 table a、语句 drop table a;", () => {
    const source = decl("table a") + "drop table a;\n";
    assert.equal(safe(source), source);
  });
  test("X-2 column、type、rows 各一条语句，外加一条 create index", () => {
    assert.doesNotThrow(() => safe(decl("column t.c", "type t.d", "rows u") + [
      "alter table t drop column c;", "alter table t alter column d type bigint;", "truncate table u;", "create index t_e_idx on t (e);",
    ].join("\n") + "\n"));
    assert.doesNotThrow(() => safe(decl("rows u") + "truncate u;\n"));
  });
  test("X-3 没有声明、文件名不含 _destructive_，含 drop table a;：拒（原禁用词）", () => {
    assert.throws(() => safe("drop table a;\n", "20260102000000_storefront_add.sql"), /Use schema-relative additive SQL/);
    assert.throws(() => safe("truncate a;\n", "20260102000000_storefront_add.sql"), /Use schema-relative additive SQL/);
    assert.throws(() => safe("alter table t drop column c;\n", "20260102000000_storefront_add.sql"), /Use schema-relative additive SQL/);
  });
  test("X-4 有声明，另有一条未声明的 drop table b;", () => {
    refused(decl("table a") + "drop table a;\ndrop table b;\n");
    refused(decl("table a") + "drop table a;\ntruncate b;\n");
    refused(decl("table a") + "drop table a;\nalter table b drop column c;\n");
  });
  test("X-5 声明了 table b 但没有对应语句；声明了两个只写一条", () => {
    refused(decl("table b") + "create table t (id int);\n");
    refused(decl("table a", "table b") + "drop table a;\n");
    refused(decl("table a"));
  });
  test("X-6 drop table a cascade;、drop table if exists a;、truncate a, b;、一条语句多张表", () => {
    refused(decl("table a") + "drop table a cascade;\n");
    refused(decl("table a") + "drop table if exists a;\n");
    refused(decl("table a") + "drop table a, b;\n");
    refused(decl("rows a", "rows b") + "truncate a, b;\n");
    refused(decl("rows a") + "truncate a restart identity;\n");
    refused(decl("rows a") + "truncate only a;\n");
    refused(decl("column a.c") + "alter table a drop column if exists c;\n");
    refused(decl("column a.c") + "alter table a drop column c cascade;\n");
  });
  test("X-7 有声明但文件名不含 _destructive_；或反过来", () => {
    refused(decl("table a") + "drop table a;\n", "20260102000000_storefront_add.sql");
    refused("drop table a;\n", NAME);
    refused("create table t (id int);\n", NAME);
  });
  test("X-8 声明行写在文件中间；注释里另有 destructive-object:", () => {
    refused("create table t (id int);\n" + decl("table a") + "drop table a;\n");
    refused(decl("table a") + "drop table a;\n-- destructive-object: table b\n");
    refused(decl("table a") + "-- destructive: v1\ndrop table a;\n");
  });
  test("X-9 bootstrap: true 的文件带声明：拒（引导迁移不许破坏）", () => {
    assert.throws(() => safe(decl("table a") + "drop table a;\n", NAME, { bootstrap: true }), /bootstrap migration may not be destructive/);
    // 没有声明的引导文件照旧（豁免只看 bootstrap 参数）。
    assert.doesNotThrow(() => safe("create type mood as enum ('sad');\n", "20260101000000_foundation_schema.sql", { bootstrap: true }));
  });
  test("X-10 声明里的表名带 schema 前缀、语句里带 schema 前缀：拒", () => {
    refused(decl("table business_test.a") + "drop table business_test.a;\n");
    refused(decl("table a") + "drop table business_test.a;\n");
    refused(decl("table a") + 'drop table "a";\n');
    refused(decl("table a") + "drop table business_test_backup._backups;\n");
  });
  test("X-11 声明过的语句之外，用注释里的单引号藏一条 drop table b：拒（阶段 0 复现样例的改写）", () => {
    refused(decl("table a") + "drop table a; -- don't\ndrop table b; -- '\n");
    refused(decl("table a") + "drop table a; -- note\rdrop table b;\n");
    refused("create table a (id int); -- don't\ndrop table b; -- '", "20260102000000_storefront_add.sql");
  });
  // 阶段 5 审查高①：JavaScript 的 \s 与 trim() 把 U+00A0、U+2003、U+3000 等当空白，PostgreSQL 把它们当未加引号标识符的一部分：
  // `drop table orders<NBSP>` 在这里读成已声明、已备份的 orders，库里却删名叫 "orders<NBSP>" 的另一张表。
  test("X-12 声明过的破坏性语句里混进 PostgreSQL 不认的空白（U+00A0、U+2003、U+3000 等）：拒；换成普通空格的同一条语句通过（对照）；声明里写非 ASCII 的名字也拒", () => {
    const BLANKS = ["\u00a0", "\u2003", "\u3000", "\u2000", "\u200a", "\u202f", "\u205f", "\u1680", "\ufeff", "\u2028", "\u2029"];
    const CASES = (blank) => [
      ["table orders", "drop table orders" + blank + ";"], ["table orders", "drop table" + blank + "orders;"], ["table orders", "drop" + blank + "table orders;"],
      ["table orders", blank + "drop table orders;"],
      ["column orders.note", "alter table orders drop column note" + blank + ";"], ["column orders.note", "alter table orders drop" + blank + "column note;"],
      ["column orders.note", "alter table orders" + blank + "drop column note;"],
      ["type orders.amount", "alter table orders alter column amount type bigint" + blank + ";"], ["type orders.amount", "alter table orders alter column amount type" + blank + "bigint;"],
      ["type orders.amount", "alter table orders alter column amount type bigint using" + blank + "amount::bigint;"],
      ["type orders.amount", "alter table orders alter column amount type bigint" + blank + "using amount::bigint;"],
      ["rows orders", "truncate orders" + blank + ";"], ["rows orders", "truncate" + blank + "orders;"], ["rows orders", "truncate table" + blank + "orders;"],
    ];
    for (const blank of BLANKS) {
      // 前提：旧口径（折叠空白再 trim）会把带这个字符的语句读成已声明的那一条。
      assert.equal(("drop table orders" + blank).replace(/\s+/g, " ").trim(), "drop table orders", JSON.stringify(blank));
      for (const [declared, statement] of CASES(blank)) {
        assert.throws(() => safe(decl(declared) + statement + "\n"), /ASCII characters outside comments and string literals/, JSON.stringify(statement));
        // 对照：同一条语句里的这个字符换成空格，就是一条合法的、与声明相符的语句。
        assert.doesNotThrow(() => safe(decl(declared) + statement.replaceAll(blank, " ") + "\n"), JSON.stringify(statement));
      }
    }
    // 声明里的名字与文件头也只认 ASCII（OBJECT_NAME 与整行精确匹配）。
    for (const bad of [decl("table orders\u00a0"), decl("table orders\u3000"), decl("table ordérs"), "-- destructive: v1\u00a0\n-- destructive-object: table orders\n", "\u00a0-- destructive: v1\n-- destructive-object: table orders\n"]) {
      assert.throws(() => parseDestructiveDeclaration(bad + "drop table orders;\n", NAME), /Fix the destructive declaration/, JSON.stringify(bad));
    }
    // 引号与注释里的非 ASCII 不受影响：声明块之外的注释、其余语句的字符串默认值。
    assert.doesNotThrow(() => safe(decl("table orders") + "drop table orders; -- 删掉旧表\u3000（已备份）\ncreate table notes (c text default '备注\u00a0x');\n"));
  });

  test("补充：台账表与保留名一概不能被删或清", () => {
    refused(decl("table _business_migrations") + "drop table _business_migrations;\n");
    refused(decl("table _business_releases") + "drop table _business_releases;\n");
    refused(decl("rows _business_migrations") + "truncate _business_migrations;\n");
    refused(decl("column _business_releases.sha") + "alter table _business_releases drop column sha;\n");
  });
  test("补充：声明里的同一对象只能被一条语句用到；种类对不上不算", () => {
    refused(decl("table a") + "drop table a;\ndrop table a;\n");
    refused(decl("column a.b") + "alter table a drop column c;\n");
    refused(decl("table a") + "truncate a;\n");
    refused(decl("column a.b") + "alter table a alter column b type text;\n");
  });
  test("补充：改列类型——类型写法、可带 using <同一列>::<类型>；using 别的列、using 不带转换、collate 一概拒", () => {
    assert.doesNotThrow(() => safe(decl("type t.c") + "alter table t alter column c type numeric(12, 2);\n"));
    assert.doesNotThrow(() => safe(decl("type t.c") + "alter table t alter column c type double precision;\n"));
    assert.doesNotThrow(() => safe(decl("type t.c") + "alter table t alter column c type text[];\n"));
    assert.doesNotThrow(() => safe(decl("type t.c") + "ALTER TABLE T ALTER COLUMN C TYPE INTEGER USING C::INTEGER;\n"));
    assert.doesNotThrow(() => safe(decl("type t.c") + "alter table t\n  alter column c type character varying(40)\n  using c::character varying(40);\n"));
    refused(decl("type t.c") + "alter table t alter column c type integer using d::integer;\n");
    refused(decl("type t.c") + "alter table t alter column c type integer using c;\n");
    refused(decl("type t.c") + "alter table t alter column c type text collate c;\n");
    refused(decl("type t.c") + "alter table t alter column c type text, drop column d;\n");
    refused(decl("type t.c") + "alter table t alter column c type (select 1);\n");
  });
  test("补充：大小写不敏感（名字按小写比对）；空白折叠", () => {
    assert.doesNotThrow(() => safe(decl("table orders_legacy", "column orders.note") + "DROP   TABLE Orders_Legacy;\nAlter Table ORDERS\n  Drop Column NOTE;\n"));
  });
  test("补充：有声明的文件里，其余语句仍走追加式白名单，且不得含 drop、truncate、保留名", () => {
    refused(decl("table a") + "drop table a;\ninsert into t values (1);\n");
    refused(decl("table a") + "drop table a;\ncreate table t (drop int);\n");
    refused(decl("table a") + "drop table a;\ngrant select on t to public;\n");
    refused(decl("table a") + "drop table a;\ncreate function f() returns int as 'select 1' language sql;\n");
    refused(decl("table a") + "drop table a;\ncreate schema x;\n");
    assert.doesNotThrow(() => safe(decl("table a") + "drop table a;\ncreate table b (id int);\ngrant select on b to :\"web_role\";\n"));
  });
  test("补充：返回换了角色占位符的原文；块注释、反斜线、美元引号仍拒", () => {
    assert.equal(safe(decl("table a") + 'drop table a;\ngrant select on b to :"web_role";\n'), decl("table a") + "drop table a;\ngrant select on b to test_web;\n");
    refused(decl("table a") + "drop table a; /* x */\n");
    refused(decl("table a") + "drop table a;\ncreate table t (c text default 'a\\b');\n");
    refused(decl("table a") + "drop table a;\ndo $$ begin drop table b; end $$;\n");
    assert.throws(() => normalizeSql("drop table a; -- '\nselect 'x", NAME), /Close every string literal/);
  });
});

describe("类别 2b 与声明、更严审查连着", () => {
  test("类别表里的第 2b 行已开放，破坏性迁移属 STRICT_CLASSES，文件名模式在 STRICT_REVIEW_PATHS 里", () => {
    const row = CLASS_TABLE.find(({ id }) => id === "destructive-migration");
    assert.equal(row.enabled, true);
    assert.equal(row.disabledAt, null);
    assert.ok(STRICT_CLASSES.includes("destructive-migration"));
    assert.ok(STRICT_REVIEW_PATHS.includes("db/migrations/*_destructive_*.sql"));
    assert.equal(requiredChecklistFor("destructive-migration", [], {}), "strict");
  });
  test("同一份内容：声明过的文件按 destructive-migration 认；少声明一行就认不出", () => {
    const dir = "db/migrations/";
    const facts = (source) => ({
      phase: "release", baseBranch: "integration", headBranch: "fix/storefront-4", sameRepo: true, parents: ["a".repeat(40)], modules: [], delivered: true,
      mergedBy: "maintainer", mergedByAuthorized: true, prNumber: 7, headSha: "b".repeat(40), existingTimestamps: new Set(),
      changes: [{ path: dir + NAME, status: "A", oldMode: "000000", newMode: "100644" }], migrationSources: { [dir + NAME]: source },
    });
    assert.equal(classify(facts(decl("table a") + "drop table a;\n")).classId, "destructive-migration");
    assert.equal(classify(facts(decl("table a", "table b") + "drop table a;\n")).ok, false);
  });
});

// ───────── 备份与读回核对 ─────────

const FOUNDATION = "20260101000000_foundation_schema.sql";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const ADDITIVE = "create table orders (id int, note text, amount int);\n";
const ORDERS_NOTE = decl("column orders.note") + "alter table orders drop column note;\n";
const GOOD = { present: true, usable: true, exposed: false, crossing: false, tables: ["orders"], columns: ["orders.note", "orders.amount"], source: { n: "3", d: "abc" }, saved: { n: "3", d: "abc" } };

// 一个批次序列：第 0 批是已应用的引导迁移，第 1 批带 files（每个 { name, source }）。
const batchesWith = (files) => [
  { sha: SHA_A, files: [{ name: FOUNDATION, source: ADDITIVE, digest: "d".repeat(64), bootstrap: true }] },
  { sha: SHA_B, files: files.map(({ name, source }, index) => ({ name, source, digest: String(index + 1).repeat(64).slice(0, 64) })) },
];

const cleanup = [];
after(() => cleanup.forEach(removeFixtureDir));

function runMigrate(input, cwd = process.cwd()) {
  const output = execFileSync(process.execPath, ["--import", register, driver], {
    cwd, input: JSON.stringify(input), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  return JSON.parse(output.trim().split("\n").at(-1));
}
const migrateWith = (files, backup = GOOD, extra = {}, cwd) => runMigrate({ mode: "batches", batches: batchesWith(files), applied: 1, backup, ...extra }, cwd);

const sqls = (result) => result.log.filter((entry) => entry.kind === "query").map((entry) => entry.sql);
// 备份路径上的每条语句归成一个名字，便于核对顺序。
const STEPS = [
  [/to_regnamespace/, "schema-exists"], [/has_schema_privilege\(current_user, \$1, 'USAGE'\) and/, "schema-privilege"], [/^select 1 from pg_roles r where r\.rolname = any\(\$2\) and has_schema_privilege\(r\.rolname, \$1, 'USAGE'\)/, "exposed"],
  [/where n\.nspname = \$1 and \(has_schema_privilege\(current_user/, "other-side"], [/create table if not exists business_test_backup\._backups/, "ledger"],
  [/^select c\.relname, c\.relforcerowsecurity from pg_class c join pg_namespace n on/, "tables"], [/select c\.relname, a\.attname/, "columns"],
  [/^set local row_security = off$/, "row-security-off"], [/^set local row_security = on$/, "row-security-on"], [/^lock table /, "lock"], [/^create table business_test_backup\./, "copy"],
  [/count\(\*\)::bigint as n.* from business_test\./s, "digest-source"], [/count\(\*\)::bigint as n.* from business_test_backup\./s, "digest-backup"],
  [/^insert into business_test_backup\._backups/, "record"],
];
const stepsOf = (result) => sqls(result).flatMap((sql) => {
  const step = STEPS.find(([pattern]) => pattern.test(sql.trim()));
  return step ? [step[1]] : [];
});
const FULL_BACKUP = ["schema-exists", "schema-privilege", "exposed", "other-side", "ledger", "tables", "columns", "row-security-off", "lock", "copy", "digest-source", "digest-backup", "row-security-on", "record"];
const executed = (result, text) => sqls(result).some((sql) => sql.trim() === text.trim());
const failure = (name, code, sha = SHA_B) => "Migration failed: " + sha + " " + name + " " + code;

describe("备份与读回核对（B-1 到 B-11）", () => {
  test("B-1 正常：权限 → 隔离 → 建 _backups → 表与列存在 → 关 row_security → 整表复制 → 源与备份两次摘要 → 恢复 row_security → 插 _backups → 迁移语句 → 记账本 → 提交", () => {
    const result = migrateWith([{ name: NAME, source: ORDERS_NOTE }]);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(stepsOf(result), FULL_BACKUP);
    const all = sqls(result).map((sql) => sql.trim());
    assert.ok(all.indexOf(ORDERS_NOTE.trim()) > all.findIndex((sql) => /^insert into business_test_backup\._backups/.test(sql)), "迁移语句在备份记账之后");
    assert.ok(all.findIndex((sql) => /^insert into _business_migrations/.test(sql)) > all.indexOf(ORDERS_NOTE.trim()), "账本在迁移语句之后");
    assert.equal(all.at(-1), "commit");
    assert.ok(all.includes('create table business_test_backup."b20260102000000_1_orders" as table business_test."orders"'));
    assert.deepEqual(result.returned.backups, [{ file: NAME, object: "column orders.note", backupTable: "b20260102000000_1_orders", rows: 3, digest: "abc" }]);
    const record = result.log.find((entry) => /^insert into business_test_backup\._backups/.test(String(entry.sql).trim()));
    assert.deepEqual(record.params, [NAME, "column orders.note", "column", "orders", "b20260102000000_1_orders", 3, "abc", SHA_B]);
  });
  test("B-2 源与备份的摘要不等：backup-mismatch，迁移语句没有发出，最后一条是 rollback", () => {
    for (const saved of [{ n: "3", d: "different" }, { n: "2", d: "abc" }]) {
      const result = migrateWith([{ name: NAME, source: ORDERS_NOTE }], { ...GOOD, saved });
      assert.equal(result.ok, false);
      assert.equal(result.message, failure(NAME, "backup-mismatch"));
      assert.ok(!executed(result, ORDERS_NOTE), "迁移语句不得发出");
      assert.equal(sqls(result).at(-1), "rollback");
      assert.ok(!sqls(result).includes("commit"));
      assert.ok(!sqls(result).some((sql) => /^insert into (?:business_test_backup\._backups|_business_migrations)/.test(sql.trim())));
    }
  });
  test("B-3 没有备份 schema 或没有权限：backup-schema-missing，零次 create table，回滚", () => {
    for (const backup of [{ ...GOOD, present: false }, { ...GOOD, usable: false }, undefined]) {
      const result = migrateWith([{ name: NAME, source: ORDERS_NOTE }], backup ?? {});
      assert.equal(result.ok, false);
      assert.equal(result.message, failure(NAME, "backup-schema-missing"));
      assert.ok(!sqls(result).some((sql) => /^create table (?:if not exists )?business_test_backup/.test(sql.trim())), "零次 create table（备份 schema 里）");
      assert.ok(!executed(result, ORDERS_NOTE));
      assert.equal(sqls(result).at(-1), "rollback");
    }
    // schema 不存在时不再问权限（has_schema_privilege 对不存在的 schema 直接报错）。
    const missing = migrateWith([{ name: NAME, source: ORDERS_NOTE }], { ...GOOD, present: false });
    assert.deepEqual(stepsOf(missing), ["schema-exists"]);
  });
  test("B-4 声明的表或列不存在：declared-object-missing，没有复制、没有迁移语句，回滚", () => {
    for (const backup of [{ ...GOOD, tables: [] }, { ...GOOD, columns: ["orders.amount"] }]) {
      const result = migrateWith([{ name: NAME, source: ORDERS_NOTE }], backup);
      assert.equal(result.ok, false);
      assert.equal(result.message, failure(NAME, "declared-object-missing"));
      assert.ok(!stepsOf(result).includes("copy"));
      assert.ok(!executed(result, ORDERS_NOTE));
      assert.equal(sqls(result).at(-1), "rollback");
    }
  });
  test("B-5 运行时角色、public 能用备份 schema，或本迁移角色碰得到另一侧的备份 schema：backup-schema-exposed", () => {
    for (const backup of [{ ...GOOD, exposed: true }, { ...GOOD, crossing: true }]) {
      const result = migrateWith([{ name: NAME, source: ORDERS_NOTE }], backup);
      assert.equal(result.ok, false);
      assert.equal(result.message, failure(NAME, "backup-schema-exposed"));
      assert.ok(!sqls(result).some((sql) => /^(?:create table (?:if not exists )?business_test_backup|lock table)/.test(sql.trim())));
      assert.ok(!executed(result, ORDERS_NOTE));
      assert.equal(sqls(result).at(-1), "rollback");
    }
  });
  test("B-6 已在账本里的破坏性文件（重跑）：不再备份，也不再执行", () => {
    const result = migrateWith([{ name: NAME, source: ORDERS_NOTE }], undefined, { ledgerNames: [NAME] });
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(stepsOf(result), []);
    assert.ok(!sqls(result).some((sql) => /_backup/.test(sql)));
    assert.ok(!executed(result, ORDERS_NOTE));
    assert.deepEqual(result.returned.backups, []);
  });
  // 3.2 第 2 步：rebuildSlot 已存在，B-7 改成真实的重放——基线里一份带声明的破坏性迁移（先建表、再删表）在槽位里照样执行，但不备份。
  test("B-7 预览槽位的重放不备份：backupApplies 对 preview 为假、语句时限仍是 120 秒、backupDeclared 拒绝非 test/prod 的范围且一条语句也不发；safeMigration 对 preview 照样认声明；rebuildSlot 真实重放带声明的文件，一条备份语句也不发", async () => {
    assert.deepEqual(["local", "test", "production", "preview"].map(backupApplies), [true, true, true, false]);
    assert.equal(migrationTimeouts([{ name: NAME, source: ORDERS_NOTE }], "preview").statementTimeout, "120s");
    assert.doesNotThrow(() => safeMigration(ORDERS_NOTE, NAME, "preview", { bootstrap: false }));
    log.length = 0;
    await assert.rejects(
      backupDeclared(new Client({ connectionString: "postgres://x@localhost/x" }), { schema: "business_preview", scope: "preview", file: { name: NAME }, releaseSha: SHA_B, declaration: parseDestructiveDeclaration(ORDERS_NOTE, NAME) }),
      /Back up only the test and production schemas/,
    );
    assert.deepEqual(log.filter((entry) => entry.kind === "query"), []);
    // 真实的重放：基线有 create table orders（引导批）与带声明的 alter table orders drop column note（后批）。
    const SHA_A = "a".repeat(40);
    const client = slotClient({ row: { state: "building", generation: 1, sha: SHA_A } });
    const result = await rebuildSlot(client, {
      slot: "pr_slot_01", generation: 1, pr: 5, sha: SHA_A, baseSha: SHA_B, now: Date.now(), prFiles: [], seed: undefined,
      batches: [
        { sha: "1".repeat(40), files: [{ name: "20260101000000_foundation_schema.sql", source: "create table orders (id int, note text);\n" }] },
        { sha: "2".repeat(40), files: [{ name: NAME, source: ORDERS_NOTE }] },
      ],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const sqls = client.sqls();
    assert.ok(sqls.some((sql) => sql.endsWith("alter table orders drop column note;")), "带声明的破坏性语句照样执行");
    assert.ok(!sqls.some((sql) => /_backup|_backups|to_regnamespace|lock table|create table [^ ]+ as table|600s/.test(sql)), "重放不备份、不放宽语句时限");
    assert.equal(sqls[1], "set local lock_timeout = '20s'; set local statement_timeout = '120s'");
  });
  test("B-8 要执行的文件里有一个破坏性文件：migrationTimeouts 给 600 秒；set local statement_timeout = '600s' 出现一次，在第一条备份查询之前", async () => {
    assert.deepEqual(migrationTimeouts([{ name: NAME, source: ORDERS_NOTE }], "test"), { lockTimeout: "20s", statementTimeout: "600s" });
    assert.deepEqual(migrationTimeouts([{ name: "20260103000000_storefront_add.sql", source: "create table t (id int);\n" }, { name: NAME, source: ORDERS_NOTE }], "production"), { lockTimeout: "20s", statementTimeout: "600s" });
    const result = migrateWith([{ name: NAME, source: ORDERS_NOTE }]);
    assert.equal(result.ok, true, result.message);
    const all = sqls(result).map((sql) => sql.trim());
    const long = all.filter((sql) => sql === "set local statement_timeout = '600s'");
    assert.equal(long.length, 1);
    assert.ok(all.indexOf(long[0]) < all.findIndex((sql) => /to_regnamespace/.test(sql)), "在第一条备份查询之前");
    assert.equal(all.filter((sql) => /statement_timeout = '120s'/.test(sql)).length, 1, "开头那句照旧");
  });
  test("B-9 要执行的只有普通迁移（另有一个已在账本里的破坏性文件）：120 秒，记录里没有 '600s'", () => {
    const ordinary = { name: "20260103000000_storefront_add.sql", source: "create table t (id int);\n" };
    assert.deepEqual(migrationTimeouts([ordinary], "test"), { lockTimeout: "20s", statementTimeout: "120s" });
    assert.deepEqual(migrationTimeouts([], "test"), { lockTimeout: "20s", statementTimeout: "120s" });
    const result = migrateWith([{ name: NAME, source: ORDERS_NOTE }, ordinary], undefined, { ledgerNames: [NAME] });
    assert.equal(result.ok, true, result.message);
    assert.ok(!sqls(result).some((sql) => /600s/.test(sql)));
    assert.equal(sqls(result).filter((sql) => /^set local lock_timeout = '20s'; set local statement_timeout = '120s'$/.test(sql.trim())).length, 1);
    assert.ok(executed(result, ordinary.source));
    assert.deepEqual(stepsOf(result), []);
  });
  // 阶段 5 审查高②：FORCE ROW LEVEL SECURITY 的表连属主（迁移角色）也要过策略。整表复制与源表摘要都以迁移角色读取，两次看到同一个行子集（甚至都是空），
  // 读回核对照样相等，随后的 truncate / drop 却作用于整表——备份不完整而核对通过。
  test("B-10 声明的表开着 FORCE ROW LEVEL SECURITY：declared-table-forced-rls，不关 row_security、不加锁、不复制，迁移语句没有发出，回滚；没有强制的同一夹具通过（对照）；多张声明表里有一张强制也拒", async () => {
    const forced = migrateWith([{ name: NAME, source: ORDERS_NOTE }], { ...GOOD, forced: ["orders"] });
    assert.equal(forced.ok, false);
    assert.equal(forced.message, failure(NAME, "declared-table-forced-rls"));
    assert.deepEqual(stepsOf(forced), ["schema-exists", "schema-privilege", "exposed", "other-side", "ledger", "tables"]);
    assert.ok(!sqls(forced).some((sql) => /row_security|^lock table |^create table business_test_backup\./.test(sql.trim())), "没有关 row_security、没有加锁、没有复制");
    assert.ok(!executed(forced, ORDERS_NOTE));
    assert.equal(sqls(forced).at(-1), "rollback");
    assert.ok(!sqls(forced).includes("commit"));
    assert.equal(migrateWith([{ name: NAME, source: ORDERS_NOTE }], { ...GOOD, forced: [] }).ok, true, "对照：没有强制的同一夹具通过");
    assert.equal(migrateWith([{ name: NAME, source: ORDERS_NOTE }], { ...GOOD, forced: ["other_table"] }).ok, true, "对照：强制的是没有声明的表，不受影响");
    const two = decl("rows orders", "rows audit") + "truncate orders;\ntruncate audit;\n";
    const second = migrateWith([{ name: NAME, source: two }], { ...GOOD, tables: ["orders", "audit"], columns: [], forced: ["audit"] });
    assert.equal(second.message, failure(NAME, "declared-table-forced-rls"));
    assert.ok(!stepsOf(second).includes("copy"), "第一张表也没有复制");
    // 同一次查询读不出 relforcerowsecurity（缺列、不是布尔）：按强制处理，不放行。
    const unreadable = async (value) => {
      const client = new Client({ connectionString: "postgres://x@localhost/x" });
      const real = client.query.bind(client);
      client.query = async (sql, params) => {
        const answer = await real(sql, params);
        return /relforcerowsecurity from pg_class/.test(sql) ? { ...answer, rows: answer.rows.map(({ relname }) => ({ relname, ...(value === undefined ? {} : { relforcerowsecurity: value }) })) } : answer;
      };
      state.backup = GOOD;
      return backupDeclared(client, { schema: "business_test", scope: "test", file: { name: NAME }, releaseSha: SHA_B, declaration: parseDestructiveDeclaration(ORDERS_NOTE, NAME) });
    };
    for (const value of [undefined, null, "f", 0, "true"]) await assert.rejects(unreadable(value), (error) => error.backupCode === "declared-table-forced-rls", String(value));
    delete state.backup;
  });
  test("B-11 备份读取阶段关掉 row_security（set local，复制与摘要之前；读完恢复）：被策略过滤的读取报 SQLSTATE 42501、整笔回滚、迁移语句没有发出；不关则源与备份读到同一个子集、核对照样相等（漏洞的原样）", async () => {
    // 被过滤的表：整表复制报错，错误里是 SQLSTATE，不是备份代码。
    const filtered = migrateWith([{ name: NAME, source: ORDERS_NOTE }], { ...GOOD, filtered: true });
    assert.equal(filtered.ok, false);
    assert.equal(filtered.message, failure(NAME, "SQLSTATE 42501"));
    assert.ok(!executed(filtered, ORDERS_NOTE));
    assert.ok(!sqls(filtered).some((sql) => /^insert into (?:business_test_backup\._backups|_business_migrations)/.test(sql.trim())));
    assert.equal(sqls(filtered).at(-1), "rollback");
    assert.ok(!sqls(filtered).includes("commit"));
    // 正常路径：语句原文是 `set local row_security = off`（只活到事务结束），各出现一次，在读取之前关、读取之后开。
    const ok = migrateWith([{ name: NAME, source: ORDERS_NOTE }]);
    const all = sqls(ok).map((sql) => sql.trim());
    assert.equal(all.filter((sql) => /row_security/.test(sql)).length, 2);
    const off = all.indexOf("set local row_security = off");
    const on = all.indexOf("set local row_security = on");
    const at = (pattern) => all.findIndex((sql) => pattern.test(sql));
    assert.ok(off > at(/^select c\.relname, c\.relforcerowsecurity/) && off < at(/^lock table /) && off < at(/^create table business_test_backup\."b/), "在任何一次读表之前关");
    assert.ok(on > all.findLastIndex((sql) => /count\(\*\)::bigint as n/.test(sql)) && on < at(/^insert into business_test_backup\._backups/), "读完之后、记账本之前恢复");
    // 前提：不关 row_security 时，被过滤的表在读回核对里"完全一致"（两边读到同一个空子集），整个备份照样通过——所以上面那一句 off 是必须的。
    const client = new Client({ connectionString: "postgres://x@localhost/x" });
    const real = client.query.bind(client);
    client.query = (sql, params) => (/^set local row_security = off$/.test(String(sql).trim()) ? Promise.resolve({ rows: [], rowCount: 0 }) : real(sql, params));
    state.backup = { ...GOOD, filtered: true, visible: { n: "0", d: "" } };
    log.length = 0;
    const made = await backupDeclared(client, { schema: "business_test", scope: "test", file: { name: NAME }, releaseSha: SHA_B, declaration: parseDestructiveDeclaration(ORDERS_NOTE, NAME) });
    assert.deepEqual(made.map(({ rows, digest }) => [rows, digest]), [[0, ""]], "没关 row_security：空备份通过了核对");
    delete state.backup;
    log.length = 0;
  });

  test("补充：语句时限——声明本身写错的文件按 120 秒算（错误留给 safeMigration，在文件那一步报）；写错的声明不会触发备份", () => {
    const broken = { name: NAME, source: "-- destructive: v1\ndrop table orders;\n" };
    assert.equal(migrationTimeouts([broken], "test").statementTimeout, "120s");
    const result = migrateWith([broken]);
    assert.equal(result.ok, false);
    assert.equal(result.message, failure(NAME, "SQLSTATE validation"));
    assert.deepEqual(stepsOf(result), []);
    assert.equal(sqls(result).at(-1), "rollback");
  });
  test("补充：声明与语句对不上的文件在备份之前就被 safeMigration 拒绝：没有任何备份查询", () => {
    const result = migrateWith([{ name: NAME, source: decl("table orders", "table b") + "drop table orders;\n" }]);
    assert.equal(result.ok, false);
    assert.equal(result.message, failure(NAME, "SQLSTATE validation"));
    assert.deepEqual(stepsOf(result), []);
  });
  test("补充：同一张表的几个对象共用一张备份表，每个对象一行账本；两张表各一张备份表，编号按出现顺序", () => {
    const source = decl("column orders.note", "type orders.amount", "rows audit", "table orders_old") + [
      "alter table orders drop column note;", "alter table orders alter column amount type bigint;", "truncate audit;", "drop table orders_old;",
    ].join("\n") + "\n";
    const result = migrateWith([{ name: NAME, source }], { ...GOOD, tables: ["orders", "audit", "orders_old"], columns: ["orders.note", "orders.amount"] });
    assert.equal(result.ok, true, result.message);
    const copies = sqls(result).map((sql) => sql.trim()).filter((sql) => /^create table business_test_backup\./.test(sql));
    assert.deepEqual(copies, [
      'create table business_test_backup."b20260102000000_1_orders" as table business_test."orders"',
      'create table business_test_backup."b20260102000000_2_audit" as table business_test."audit"',
      'create table business_test_backup."b20260102000000_3_orders_old" as table business_test."orders_old"',
    ]);
    assert.deepEqual(result.returned.backups.map(({ object, backupTable }) => [object, backupTable]), [
      ["column orders.note", "b20260102000000_1_orders"], ["type orders.amount", "b20260102000000_1_orders"], ["rows audit", "b20260102000000_2_audit"], ["table orders_old", "b20260102000000_3_orders_old"],
    ]);
    assert.equal(stepsOf(result).filter((step) => step === "record").length, 4);
  });
  test("补充：备份表名里的表名只取前 40 个字符，整个名字不超过 63", () => {
    const longTable = "t" + "x".repeat(60);
    const source = decl("rows " + longTable) + "truncate " + longTable + ";\n";
    const result = migrateWith([{ name: NAME, source }], { ...GOOD, tables: [longTable], columns: [] });
    assert.equal(result.ok, true, result.message);
    const [backup] = result.returned.backups;
    assert.equal(backup.backupTable, "b20260102000000_1_" + longTable.slice(0, 40));
    assert.ok(backup.backupTable.length <= 63);
  });
  test("补充：失败回滚后，业务表一行不删、账本不变——整个事务里没有一条 commit；错误里只有代码，不带连接信息", () => {
    const result = migrateWith([{ name: NAME, source: ORDERS_NOTE }], { ...GOOD, saved: { n: "0", d: "" } });
    assert.equal(result.ok, false);
    assert.ok(!/postgres|password|@/.test(result.message));
    assert.deepEqual(sqls(result).filter((sql) => /^(?:commit|rollback)$/.test(sql.trim())), ["rollback"]);
  });
  test("补充：清单文件给破坏性文件加 backups，普通文件没有这个字段；作业摘要的内容与它一致", () => {
    const dir = makeFixtureDir("destructive-manifest");
    cleanup.push(dir);
    const ordinary = { name: "20260103000000_storefront_add.sql", source: "create table t (id int);\n" };
    const result = migrateWith([{ name: NAME, source: ORDERS_NOTE }, ordinary], GOOD, { output: "database.types.ts" }, dir);
    assert.equal(result.ok, true, result.message);
    assert.ok(existsSync(join(dir, "database.types.ts")));
    const manifest = JSON.parse(readFileSync(join(dir, "database.types.ts.manifest.json"), "utf8"));
    assert.deepEqual(manifest[1].files[0].backups, [{ object: "column orders.note", backupTable: "b20260102000000_1_orders", rows: 3, digest: "abc" }]);
    assert.equal(Object.hasOwn(manifest[1].files[1], "backups"), false);
    assert.equal(Object.hasOwn(manifest[0].files[0], "backups"), false);
    assert.deepEqual(Object.keys(manifest[1].files[0]), ["name", "sha256", "backups"]);
    const summary = backupSummary(result.returned.backups);
    assert.ok(summary.includes("| " + NAME + " | column orders.note | b20260102000000_1_orders | 3 | abc |"));
  });
  test("补充：作业摘要去掉控制字符与竖线", () => {
    const summary = backupSummary([{ file: "a\nb.sql", object: "table x|y", backupTable: "b\u0007", rows: 1, digest: "d\r\n" }]);
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(summary));
    assert.ok(summary.includes("| ab.sql | table xy | b | 1 | d |"));
  });
});

describe("backupDeclared 直接调用", () => {
  afterEach(() => {
    log.length = 0;
    delete state.backup;
  });
  const call = (backup, options = {}) => {
    state.backup = backup;
    log.length = 0;
    const declaration = parseDestructiveDeclaration(ORDERS_NOTE, NAME);
    return backupDeclared(new Client({ connectionString: "postgres://x@localhost/x" }), { schema: "business_test", scope: "test", file: { name: NAME }, releaseSha: SHA_B, declaration, ...options });
  };
  test("五个失败代码都带提示（只给人看，不含连接信息），代码都在 BACKUP_FAILURES 里", async () => {
    assert.deepEqual([...BACKUP_FAILURES], ["backup-schema-missing", "backup-schema-exposed", "declared-object-missing", "backup-mismatch", "declared-table-forced-rls"]);
    for (const [backup, code] of [
      [{ ...GOOD, present: false }, "backup-schema-missing"], [{ ...GOOD, exposed: true }, "backup-schema-exposed"],
      [{ ...GOOD, tables: [] }, "declared-object-missing"], [{ ...GOOD, saved: { n: "9", d: "x" } }, "backup-mismatch"],
      [{ ...GOOD, forced: ["orders"] }, "declared-table-forced-rls"],
    ]) {
      await assert.rejects(call(backup), (error) => error.backupCode === code && typeof error.hint === "string" && error.hint.length > 20 && !/postgres|password/.test(error.hint));
    }
  });
  test("生产范围：备份写进 business_prod_backup，核对另一侧是 business_test_backup", async () => {
    state.backup = GOOD;
    const made = await call(GOOD, { schema: "business_prod", scope: "prod" });
    assert.equal(made.length, 1);
    const text = log.map((entry) => String(entry.sql ?? "")).join("\n");
    assert.ok(text.includes("business_prod_backup._backups"));
    assert.ok(text.includes('create table business_prod_backup."b20260102000000_1_orders" as table business_prod."orders"'));
    assert.ok(!text.includes("business_test"));
    const crossing = log.find((entry) => /where n\.nspname = \$1 and \(has_schema_privilege/.test(String(entry.sql)));
    assert.deepEqual(crossing.params, ["business_test_backup"]);
  });
  test("参数不合规一律在发出第一条语句之前拒绝：schema 与范围对不上、声明为空、表名带引号或点", async () => {
    await assert.rejects(call(GOOD, { schema: "business_prod" }), /business schema of this scope/);
    await assert.rejects(call(GOOD, { declaration: { version: 1, objects: [] } }), /declared destructive migration/);
    await assert.rejects(call(GOOD, { declaration: { version: 1, objects: [{ kind: "table", table: 'a"; drop table b; --', column: null }] } }), /declared object names/);
    await assert.rejects(call(GOOD, { declaration: { version: 1, objects: [{ kind: "table", table: "a.b", column: null }] } }), /declared object names/);
    await assert.rejects(call(GOOD, { file: { name: "notes.sql" } }), /declared destructive migration/);
    assert.deepEqual(log.filter((entry) => entry.kind === "query"), []);
  });
});

describe("migrate() 的目标", () => {
  test("预览槽位不是 migrate() 的目标（它自己重放，不备份）", async () => {
    await assert.rejects(migrate({ target: "preview", batches: batchesWith([]) }), /Select a fixed migration target/);
  });
});
