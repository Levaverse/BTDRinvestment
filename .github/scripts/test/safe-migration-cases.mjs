// 2.3a 阶段 0 前置修复的测试：safeMigration / checkSeed 的词法扫描、引导豁免只看 bootstrap 参数、
// collectBatches 只在第 0 批接受 <时间戳>_foundation_schema.sql。只导入 migrate-schema.mjs，不连库、不装 pg。
// 用命名空间导入：新增的导出缺失时，用例各自失败，而不是整份文件加载失败。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, test } from "node:test";
import * as ms from "../migrate-schema.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";

const repos = [];
after(() => repos.forEach((repo) => repo.dispose()));

const NAME = "20260102000000_storefront_add.sql";
const FOUNDATION = "20260101000000_foundation_schema.sql";
const safe = (source, name = NAME, scope = "test", options) => ms.safeMigration(source, name, scope, options);

describe("safeMigration：现行规则（新旧实现都成立）", () => {
  const accepted = [
    ["普通 create table", "create table t (id int);"],
    ["字符串里的 --", "create table t (c text default 'a--b');"],
    ["'' 转义字符串", "create table t (c text default 'it''s');"],
    ["注释里的单引号后接合法语句", "-- don't\ncreate table c (id int);"],
    ["行尾注释", "create table t (id int); -- note"],
    ["create index", "create index i on t (c);"],
    ["create unique index", "create unique index i on t (c);"],
    ["alter table add column", "alter table t add column d int;"],
    ["alter table add constraint", "alter table t add constraint k check (d > 0);"],
    ["启用行级安全", "alter table t enable row level security;"],
    ["create policy", 'create policy p on t for select to :"web_role" using (true);'],
    ["grant select 给业务角色", 'grant select on t to :"web_role";'],
    ["多条语句", "create table t (id int);\ncreate index i on t (id);\ngrant select on t to :\"worker_role\";\n"],
  ];
  for (const [name, source] of accepted) {
    test("通过：" + name, () => assert.doesNotThrow(() => safe(source)));
  }

  const rejected = [
    ["反斜线", "create table t (c text default 'a\\b');"],
    ["块注释", "create table t (id int); /* x */"],
    ["drop", "drop table a;"],
    ["truncate", "create table t (id int); truncate t;"],
    ["create function", "create function f() returns int as 'select 1' language sql;"],
    ["create schema", "create schema x;"],
    ["create trigger", "create trigger g after insert on t for each row execute procedure f();"],
    ["do 块", "do $$ begin drop table b; end $$;"],
    ["美元引号", "create table t (id int); select $q$ x $q$;"],
    ["$1 参数", "create table t (id int); select $1;"],
    ["双引号标识符", 'create table "t" (id int);'],
    ["带点的限定名", "create table a.b (id int);"],
    ["copy", "copy t from '/etc/passwd';"],
    ["非白名单语句 select", "select 1;"],
    ["非白名单语句 insert", "insert into t values (1);"],
    ["alter table drop column", "alter table t drop column c;"],
    ["grant 给 public", "create table t (id int); grant select on t to public;"],
    ["grant 给 anon", "create table t (id int); grant select on t to anon;"],
    ["grant 给 authenticated", "create table t (id int); grant select on t to authenticated;"],
    ["动台账表", "create table _business_migrations (id int);"],
    ["create table as select", "create table t as select 1;"],
    ["inherits", "create table t (id int) inherits (u);"],
  ];
  for (const [name, source] of rejected) {
    test("拒绝：" + name, () => assert.throws(() => safe(source)));
  }

  test("角色占位符按 scope 替换，返回替换后的 SQL", () => {
    const source = 'grant select on t to :"web_role";\ngrant insert on t to :"worker_role";';
    assert.equal(safe(source, NAME, "test"), "grant select on t to test_web;\ngrant insert on t to test_worker;");
    assert.equal(safe(source, NAME, "prod"), "grant select on t to prod_web;\ngrant insert on t to prod_worker;");
  });
});

describe("safeMigration：词法扫描（前置修复）", () => {
  test("反例一：注释里的单引号吞掉后面的 drop（换行）", () => {
    assert.throws(() => safe("create table a (id int); -- don't\ndrop table b; -- '"), /schema-relative additive SQL|additive DDL/);
  });
  test("反例二：单独的回车符结束注释（PostgreSQL 把 \\r 当换行）", () => {
    assert.throws(() => safe("create table a (id int); -- note\rdrop table b;"), /schema-relative additive SQL|additive DDL/);
  });
  test("反例二的 CRLF 变体：回车换行后的 drop 同样可见", () => {
    assert.throws(() => safe("create table a (id int); -- note\r\ndrop table b;"));
  });
  test("反例：注释里的引号与字符串里的引号交错", () => {
    assert.throws(() => safe("create table a (id int); -- it's\ndrop table b; select 'x';"));
  });
  test("反例：未闭合的字符串", () => {
    assert.throws(() => safe("create table t (c text default 'abc);"));
  });
  test("反例：禁用词 anonymous（Neon 数据接口的预置角色）", () => {
    assert.throws(() => safe("create table t (id int); grant select on t to anonymous;"), /business roles and tables/);
  });
  // 禁用词由 PROVIDER_PUBLIC_ROLES 拼出（3.2 第 2 步，M7-A 要求）：常量里每个角色名都被拒；正则不再写死角色名。
  test("禁用词来自 PROVIDER_PUBLIC_ROLES：常量里每个角色名的 grant、create policy、建表名都被拒（大小写不论）", () => {
    assert.ok(ms.PROVIDER_PUBLIC_ROLES.length >= 3);
    for (const role of ms.PROVIDER_PUBLIC_ROLES) {
      for (const name of [role, role.toUpperCase()]) {
        assert.throws(() => safe("create table t (id int); grant select on t to " + name + ";"), /business roles and tables/, "grant " + name);
        assert.throws(() => safe("create table t (id int); create policy p on t for select to " + name + " using (true);"), /business roles and tables/, "policy " + name);
        assert.throws(() => safe("create table " + name + " (id int);"), /business roles and tables/, "table " + name);
      }
    }
  });
  test("禁用词的正则由常量拼出：migration-sql.mjs 里 RESERVED_NAMES 用 PROVIDER_PUBLIC_ROLES.join，正则字面里没有写死的角色名", () => {
    const source = readFileSync(new URL("../migration-sql.mjs", import.meta.url), "utf8");
    const definition = source.split("\n").find((line) => line.startsWith("const RESERVED_NAMES"));
    assert.ok(definition, "找不到 RESERVED_NAMES 的定义");
    assert.ok(definition.includes("PROVIDER_PUBLIC_ROLES.join(\"|\")"), definition);
    assert.ok(!/anon|authenticated/.test(definition), definition);
    assert.ok(Object.isFrozen(ms.PROVIDER_PUBLIC_ROLES));
  });
  test("正例：注释里的单引号后接 create table，换行与回车都能正确结束注释", () => {
    assert.doesNotThrow(() => safe("-- don't\ncreate table c (id int);"));
    assert.doesNotThrow(() => safe("-- don't\rcreate table c (id int);"));
    assert.doesNotThrow(() => safe("create table t (id int); -- it's fine\r\ncreate table u (id int);"));
  });
});

// 阶段 5 审查高①：JavaScript 的 \s 与 trim() 把 U+00A0、U+2003、U+3000 等当空白，PostgreSQL 只认空格、制表、换行、回车、换页、垂直制表；
// 0x80 以上的字节（引号与注释之外）在 PostgreSQL 里是未加引号标识符的一部分。于是 `orders<NBSP>` 在这里读成 `orders`，在库里是另一张表。
// 引号与注释之外只许可打印 ASCII 与那六个空白；字符串与注释里的非 ASCII 照常可用。
describe("safeMigration：只认 PostgreSQL 的空白，引号与注释之外不许非 ASCII（阶段 5 审查高①）", () => {
  const BLANKS = [
    ["U+00A0 不间断空格", "\u00a0"], ["U+2003 em 空格", "\u2003"], ["U+3000 表意空格", "\u3000"], ["U+2000 en 方空格", "\u2000"], ["U+200A 发丝空格", "\u200a"],
    ["U+202F 窄不间断空格", "\u202f"], ["U+205F 中等数学空格", "\u205f"], ["U+1680 欧甘空格", "\u1680"], ["U+FEFF 零宽不换行空格", "\ufeff"], ["U+2028 行分隔符", "\u2028"],
    ["U+2029 段分隔符", "\u2029"],
  ];
  const ASCII_ONLY = /ASCII characters outside comments and string literals/;
  test("前提：JavaScript 把这些字符都当空白（这就是错配的来源）：`drop table orders<空白>` 折叠、去空白之后与 `drop table orders` 相同", () => {
    for (const [label, blank] of BLANKS) {
      assert.equal(("drop table orders" + blank).replace(/\s+/g, " ").trim(), "drop table orders", label);
      assert.equal(("alter table t" + blank + "add column c int").replace(/\s+/g, " "), "alter table t add column c int", label);
    }
  });
  for (const [label, blank] of BLANKS) {
    test("拒绝（追加式）：" + label + " 接在名字后、夹在关键字之间、放在语句开头", () => {
      for (const source of [
        "create table orders" + blank + " (id int);", "create table" + blank + "orders (id int);", "create" + blank + "table orders (id int);", blank + "create table orders (id int);",
        "alter table orders add column note" + blank + " text;", "alter table orders" + blank + "add column note text;", "create index i on orders (id)" + blank + ";",
        'grant select on orders' + blank + ' to :"web_role";', "alter table orders enable row level security" + blank + ";",
      ]) {
        assert.throws(() => safe(source), ASCII_ONLY, JSON.stringify(source));
      }
    });
    test("拒绝（引导文件也一样）：" + label, () => {
      assert.throws(() => safe("create table orders" + blank + " (id int);", FOUNDATION, "test", { bootstrap: true }), ASCII_ONLY);
      assert.throws(() => safe("create type mood" + blank + "as enum ('sad');", FOUNDATION, "test", { bootstrap: true }), ASCII_ONLY);
    });
  }
  test("拒绝：控制字符、DEL、NUL、U+0085（JavaScript 不当它是空白，PostgreSQL 当标识符字符）、单个非 ASCII 字母（如 é）出现在引号与注释之外", () => {
    for (const bad of ["\u0001", "\u001f", "\u007f", "\u0000", "\u0085", "\u00e9", "\u8868"]) {
      assert.throws(() => safe("create table t" + bad + " (id int);"), ASCII_ONLY, JSON.stringify(bad));
      assert.throws(() => safe("create table t (id int" + bad + ");"), ASCII_ONLY, JSON.stringify(bad));
    }
  });
  test("放行（对照）：非 ASCII 在字符串与注释里照常可用，包括上面那些空白字符", () => {
    for (const [, blank] of BLANKS) {
      assert.doesNotThrow(() => safe("create table t (note text default 'a" + blank + "b'); -- 备注" + blank + "说明\ncreate table u (id int);\n"), JSON.stringify(blank));
    }
    assert.doesNotThrow(() => safe("-- 中文注释\ncreate table t (c text default '中文\u00e9');\n"));
    assert.doesNotThrow(() => safe("create table t (id int); -- 行尾\u3000注释\r\ncreate table u (id int);\r\n"));
  });
  test("放行（对照）：PostgreSQL 自己的空白（制表、换页、垂直制表、回车换行）照常分隔词", () => {
    assert.doesNotThrow(() => safe("create\ttable\ft1\v(id int);\r\ncreate  table\n u (id int);\r"));
  });
  test("原有拒绝不变：同一批反例在去掉非 ASCII 后仍然被原来的规则拒绝（错误信息没变）", () => {
    assert.throws(() => safe('create table "t" (id int);'), /schema-relative additive SQL/);
    assert.throws(() => safe("drop table t;"), /schema-relative additive SQL/);
    assert.throws(() => safe("create table t (id int); grant select on t to anon;"), /business roles and tables/);
    assert.throws(() => safe("insert into t values (1);"), /additive DDL/);
  });
});

describe("safeMigration：引导豁免只看 bootstrap 参数，不看文件名", () => {
  // 注意：create function 等词在第一道禁用词里，bootstrap 也过不了；这里用"通过禁用词、过不了追加式白名单"的语句。
  const outsideWhitelist = "create type mood as enum ('sad', 'ok');\ninsert into t values (1);";
  test("文件名是 <时间戳>_foundation_schema.sql，bootstrap 未给：按追加式白名单拒绝", () => {
    assert.throws(() => safe(outsideWhitelist, FOUNDATION), /Only additive DDL, RLS and grants/);
  });
  test("文件名是 <时间戳>_foundation_schema.sql，bootstrap: false：拒绝", () => {
    assert.throws(() => safe(outsideWhitelist, FOUNDATION, "test", { bootstrap: false }), /Only additive DDL, RLS and grants/);
  });
  test("bootstrap: true：同一份文件通过", () => {
    assert.doesNotThrow(() => safe(outsideWhitelist, FOUNDATION, "test", { bootstrap: true }));
  });
  test("豁免只由 bootstrap 参数决定：别的文件名传 bootstrap: true 也通过白名单", () => {
    assert.doesNotThrow(() => safe(outsideWhitelist, NAME, "test", { bootstrap: true }));
  });
  test("bootstrap: true 仍要过第一道禁用词（create function 被拒）", () => {
    assert.throws(() => safe("create function f() returns int as 'select 1' language sql;", FOUNDATION, "test", { bootstrap: true }), /schema-relative additive SQL/);
  });
  test("bootstrap: true 仍要过词法扫描（注释里的单引号藏 drop）", () => {
    assert.throws(() => safe("create table a (id int); -- don't\ndrop table b; -- '", FOUNDATION, "test", { bootstrap: true }));
  });
  // 豁免只认布尔 true（bootstrap !== true）。曾经写成 !bootstrap，任何真值（字符串、数字、对象）都会放过白名单。
  const notBoolean = [
    ['字符串 "true"', "true"], ['字符串 "false"', "false"], ['字符串 "yes"', "yes"], ["空字符串", ""],
    ["数字 1", 1], ["数字 0", 0], ["数字 2", 2],
    ["空对象", {}], ["对象 { bootstrap: true }", { bootstrap: true }], ["数组 [true]", [true]], ["空数组", []],
    ["null", null],
  ];
  for (const [label, value] of notBoolean) {
    test("bootstrap 取值为" + label + "：不是布尔 true，按追加式白名单拒绝", () => {
      assert.throws(() => safe(outsideWhitelist, FOUNDATION, "test", { bootstrap: value }), /Only additive DDL, RLS and grants/);
    });
  }
  test("bootstrap 取值为 undefined：按默认值 false，拒绝", () => {
    assert.throws(() => safe(outsideWhitelist, FOUNDATION, "test", { bootstrap: undefined }), /Only additive DDL, RLS and grants/);
  });
  test("整个选项参数缺省或为空对象：拒绝", () => {
    assert.throws(() => safe(outsideWhitelist, FOUNDATION), /Only additive DDL, RLS and grants/);
    assert.throws(() => safe(outsideWhitelist, FOUNDATION, "test", {}), /Only additive DDL, RLS and grants/);
  });
});

describe("normalizeSql", () => {
  const norm = (source) => {
    assert.equal(typeof ms.normalizeSql, "function", "normalizeSql 必须导出");
    return ms.normalizeSql(source, "test.sql");
  };
  test("字符串换成 ''，行注释换成一个空格（换行本身保留）", () => {
    assert.equal(norm("select 'a--b' -- c\nx"), "select ''  \nx");
    assert.equal(norm("a--b\nc"), "a \nc");
  });
  test("行注释遇 \\r 或 \\n 结束", () => {
    assert.equal(norm("a--b\rc"), "a \rc");
    assert.equal(norm("a--b\r\nc"), "a \r\nc");
  });
  test("'' 是字符串内的转义", () => {
    assert.equal(norm("x 'it''s' y"), "x '' y");
    assert.equal(norm("x '' y"), "x '' y");
    assert.equal(norm("x '''' y"), "x '' y");
  });
  test("块注释换成一个空格，嵌套按层数配对", () => {
    assert.equal(norm("a /* x */ b"), "a   b");
    assert.equal(norm("a /* x /* y */ z */ b"), "a   b");
  });
  test("字符串里的 /* 与 --，块注释里的单引号，行注释里的 /*，都不改变状态", () => {
    assert.equal(norm("select '/* x' from t"), "select '' from t");
    assert.equal(norm("a /* it's */ b"), "a   b");
    assert.equal(norm("a -- /* x\nb"), "a  \nb");
  });
  test("$ 开头的美元引号报错（空标签与带标签）", () => {
    assert.throws(() => norm("select $$x$$"), /dollar-quoted/);
    assert.throws(() => norm("select $q$x$q$"), /dollar-quoted/);
    assert.throws(() => norm("select $_a1$x$_a1$"), /dollar-quoted/);
  });
  test("$1 这样的参数不是美元引号，原样保留（由后面的禁用字符检查拒绝）", () => {
    assert.equal(norm("select $1"), "select $1");
  });
  test("未闭合的字符串、块注释报错", () => {
    assert.throws(() => norm("select 'abc"), /Close every string literal/);
    assert.throws(() => norm("select 'it''"), /Close every string literal/);
    assert.throws(() => norm("select /* abc"), /Close every block comment/);
    assert.throws(() => norm("select /* a /* b */ c"), /Close every block comment/);
  });
  test("错误信息带文件名", () => {
    assert.throws(() => ms.normalizeSql("select 'abc", "20260102000000_storefront_add.sql"), /20260102000000_storefront_add\.sql/);
  });
});

describe("checkSeed", () => {
  const good = "insert into t (a, b) values (1, 'x'), (2, 'y') on conflict do nothing;";
  test("合法种子", () => {
    assert.equal(ms.checkSeed(good), true);
    assert.equal(ms.checkSeed("insert into t (a) values (null) on conflict (a) do nothing"), true);
  });
  test("只有注释与空白的种子返回 false", () => {
    assert.equal(ms.checkSeed("-- nothing\n\n"), false);
    assert.equal(ms.checkSeed(""), false);
  });
  test("带 -- 注释的合法种子", () => {
    assert.equal(ms.checkSeed("-- seed data\n" + good + " -- trailing\n"), true);
    assert.equal(ms.checkSeed("-- don't worry\r\n" + good), true);
  });
  test("拒绝：不是幂等 INSERT", () => {
    assert.throws(() => ms.checkSeed("insert into t (a) values (1);"), /idempotent INSERT/);
    assert.throws(() => ms.checkSeed("delete from t;"), /idempotent INSERT/);
    assert.throws(() => ms.checkSeed("update t set a = 1;"), /idempotent INSERT/);
    assert.throws(() => ms.checkSeed(good + " drop table t;"), /idempotent INSERT/);
  });
  test("拒绝：反斜线", () => {
    assert.throws(() => ms.checkSeed("insert into t (a) values ('a\\b') on conflict do nothing;"), /standard literals/);
  });
  test("拒绝：块注释（与 safeMigration 同一口径）", () => {
    assert.throws(() => ms.checkSeed("/* x */ " + good));
    assert.throws(() => ms.checkSeed("insert into t (a) values (1) /* x */ on conflict do nothing;"));
    assert.throws(() => ms.checkSeed(good + " /* x */"));
  });
  test("块注释的报错文字：Use plain SQL in the reviewed test seed", () => {
    assert.throws(() => ms.checkSeed("/* x */ " + good), { message: "Use plain SQL in the reviewed test seed" });
  });
  test("拒绝：注释里的单引号藏住 delete（换行）", () => {
    assert.throws(() => ms.checkSeed(good + " -- don't\ndelete from x; -- '"));
  });
  test("拒绝：单独的回车符后的 delete 不是注释", () => {
    assert.throws(() => ms.checkSeed(good + " -- note\rdelete from x;"));
  });
  test("拒绝：未闭合的字符串", () => {
    assert.throws(() => ms.checkSeed("insert into t (a) values ('x) on conflict do nothing;"));
  });
});

describe("collectBatches", () => {
  // 假仓库里造一串提交；collectBatches 在当前目录跑 git，所以调用时临时 chdir 进夹具仓库。
  function chain(name, steps) {
    const repo = createRepo(name);
    repos.push(repo);
    const shas = steps.map((files, index) => repo.commit(files, "step " + index, "main"));
    return { repo, shas };
  }
  function collect(repo, releases) {
    const before = process.cwd();
    process.chdir(repo.dir);
    try {
      return ms.collectBatches(releases);
    } finally {
      process.chdir(before);
    }
  }
  const mig = (name) => "db/migrations/" + name;
  const base = { [mig(FOUNDATION)]: "create table t (id int);\n", "README.md": "x\n" };

  test("两批：第 0 批是引导迁移（bootstrap: true），后批是板块迁移（bootstrap: false）", () => {
    const { repo, shas } = chain("sm-two", [base, { [mig(NAME)]: "create table s (id int);\n" }]);
    const batches = collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "storefront" }]);
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[0].files.map(({ name, bootstrap }) => [name, bootstrap]), [[FOUNDATION, true]]);
    assert.deepEqual(batches[1].files.map(({ name, bootstrap }) => [name, bootstrap]), [[NAME, false]]);
    assert.equal(batches[1].files[0].source, "create table s (id int);\n");
    assert.match(batches[1].files[0].digest, /^[0-9a-f]{64}$/);
    assert.equal(batches[0].sha, shas[0]);
  });
  test("第 1 批出现 <时间戳>_foundation_schema.sql 被拒", () => {
    const { repo, shas } = chain("sm-late-foundation", [base, { [mig("20260102000000_foundation_schema.sql")]: "create type m as enum ('a');\n" }]);
    assert.throws(
      () => collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "foundation" }]),
      { message: "Unexpected migration file in " + shas[1] + ": 20260102000000_foundation_schema.sql" },
    );
  });
  test("第 0 批不是 foundation_schema 文件被拒", () => {
    const { repo, shas } = chain("sm-first-not-foundation", [{ [mig(NAME)]: "create table s (id int);\n" }]);
    assert.throws(() => collect(repo, [{ sha: shas[0], owner: "storefront" }]), { message: "Unexpected migration file in " + shas[0] + ": " + NAME });
  });
  test("第 0 批必须正好一份地基迁移", () => {
    const { repo, shas } = chain("sm-first-two", [{ ...base, [mig("20260101000001_foundation_schema.sql")]: "create table u (id int);\n" }]);
    assert.throws(() => collect(repo, [{ sha: shas[0], owner: "foundation" }]), /Unexpected migration file|Expected the initial foundation migration/);
  });
  test("第 0 批没有迁移文件被拒", () => {
    const { repo, shas } = chain("sm-first-none", [{ "README.md": "x\n" }]);
    assert.throws(() => collect(repo, [{ sha: shas[0], owner: "foundation" }]), { message: "Expected the initial foundation migration" });
  });
  test("迁移文件的业主与该次发布的业主不符被拒", () => {
    const { repo, shas } = chain("sm-owner", [base, { [mig(NAME)]: "create table s (id int);\n" }]);
    assert.throws(
      () => collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "seo" }]),
      { message: "Unexpected migration file in " + shas[1] + ": " + NAME },
    );
  });
  // 无业主的发布条目用 null（阶段 1，计划 2.3a 第 9 项），不再占用字符串 "none"：板块可以叫 none。
  test("无业主（null）的发布带迁移被拒", () => {
    const { repo, shas } = chain("sm-null-owner", [base, { [mig(NAME)]: "create table s (id int);\n" }]);
    assert.throws(
      () => collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: null }]),
      { message: "Unexpected migration file in " + shas[1] + ": " + NAME },
    );
  });
  test("无业主（null）的发布带别人名下的迁移也被拒，名叫 none 的迁移不会因此被放过", () => {
    const none = "20260102000000_none_add.sql";
    const { repo, shas } = chain("sm-null-owner-none-file", [base, { [mig(none)]: "create table s (id int);\n" }]);
    assert.throws(
      () => collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: null }]),
      { message: "Unexpected migration file in " + shas[1] + ": " + none },
    );
  });
  test("名叫 none 的板块是合法业主：它自己的迁移被接受", () => {
    const none = "20260102000000_none_add.sql";
    const { repo, shas } = chain("sm-none-board", [base, { [mig(none)]: "create table s (id int);\n" }]);
    const batches = collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "none" }]);
    assert.deepEqual(batches[1].files.map(({ name }) => name), [none]);
  });
  test("无业主（null）的发布没有迁移变化：照常通过", () => {
    const { repo, shas } = chain("sm-null-owner-empty", [base, { "README.md": "y\n" }]);
    assert.deepEqual(collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: null }])[1].files, []);
  });
  test("后批修改已有迁移被拒", () => {
    const { repo, shas } = chain("sm-modify", [base, { [mig(FOUNDATION)]: "create table t (id int, x int);\n" }]);
    assert.throws(() => collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "foundation" }]), /Unexpected migration file/);
  });
  test("时间戳重复被拒", () => {
    const { repo, shas } = chain("sm-dup", [base, { [mig("20260101000000_storefront_dup.sql")]: "create table s (id int);\n" }]);
    assert.throws(
      () => collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "storefront" }]),
      { message: "Unexpected migration file in " + shas[1] + ": 20260101000000_storefront_dup.sql" },
    );
  });
  test("时间戳不是合法日期被拒", () => {
    const { repo, shas } = chain("sm-bad-ts", [base, { [mig("20261340000000_storefront_bad.sql")]: "create table s (id int);\n" }]);
    assert.throws(() => collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "storefront" }]), /Unexpected migration file/);
  });
  test("可执行模式的迁移被拒", () => {
    const { repo, shas } = chain("sm-mode", [base, { [mig(NAME)]: { content: "create table s (id int);\n", mode: "100755" } }]);
    assert.throws(() => collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "storefront" }]), /Unexpected migration file/);
  });
  test("提交序列不是第一父链被拒", () => {
    const { repo, shas } = chain("sm-seq", [base, { "README.md": "y\n" }, { [mig(NAME)]: "create table s (id int);\n" }]);
    assert.throws(
      () => collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[2], owner: "storefront" }]),
      { message: "Use the verified first-parent release sequence" },
    );
  });
  test("不是完整提交号被拒", () => {
    const { repo } = chain("sm-short", [base]);
    assert.throws(() => collect(repo, [{ sha: "abc123", owner: "foundation" }]), { message: "Use the verified first-parent release sequence" });
  });
  test("没有迁移变化的后批返回空文件列表", () => {
    const { repo, shas } = chain("sm-empty", [base, { "README.md": "y\n" }]);
    const batches = collect(repo, [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "storefront" }]);
    assert.deepEqual(batches[1].files, []);
  });
});
