// 2.3a 阶段 0 补：migrate() 把 bootstrap 标志按批次传给 safeMigration——第 0 批是 true，后面的批次是 false，
// 而且只有布尔 true 才算。不连库、不装 pg：子进程里用解析钩子把 import("pg") 换成 helpers/fake-pg.mjs（假客户端按 SQL 文本应答并记录调用）。
// "传了什么"从行为上看：只有 bootstrap 为 true 的文件才能带非追加式语句（例如 create type）通过 safeMigration；
// 通过的语句会被发给假客户端，被拒的语句一条都不会发出，且最后一条是 rollback。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRepo } from "./helpers/fake-repo.mjs";

const repos = [];
after(() => repos.forEach((repo) => repo.dispose()));

const register = pathToFileURL(fileURLToPath(new URL("./helpers/fake-pg-register.mjs", import.meta.url))).href;
const driver = fileURLToPath(new URL("./helpers/migrate-driver.mjs", import.meta.url));

const FOUNDATION = "20260101000000_foundation_schema.sql";
const LATER = "20260102000000_storefront_add.sql";
const mig = (name) => "db/migrations/" + name;
// 通过禁用词、过不了追加式白名单的语句：只有 bootstrap: true 的文件才收。
const NON_ADDITIVE = "create type mood as enum ('sad', 'ok');\ncreate table t (id int);\n";
const ADDITIVE = "create table s (id int);\n";

// 在子进程里跑驱动。cwd 给 collect 模式用（collectBatches 在当前目录的 Git 仓库里读提交）。
function run(input, cwd = process.cwd()) {
  const output = execFileSync(process.execPath, ["--import", register, driver], {
    cwd, input: JSON.stringify(input), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  return JSON.parse(output.trim().split("\n").at(-1));
}

const sqls = (result) => result.log.filter((entry) => entry.kind === "query").map((entry) => entry.sql);
const executed = (result, text) => sqls(result).some((sql) => sql.trim() === text.trim());

function chain(name, steps) {
  const repo = createRepo(name);
  repos.push(repo);
  return { repo, shas: steps.map((files, index) => repo.commit(files, "step " + index, "main")) };
}

describe("migrate()：bootstrap 标志按批次传给 safeMigration（经 collectBatches）", () => {
  test("第 0 批的引导迁移带非追加式语句：通过并被发给客户端；后批的普通迁移也通过", () => {
    const { repo, shas } = chain("mb-two-ok", [{ [mig(FOUNDATION)]: NON_ADDITIVE }, { [mig(LATER)]: ADDITIVE }]);
    const result = run({ mode: "collect", releases: [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "storefront" }] }, repo.dir);
    assert.equal(result.ok, true, result.message);
    assert.ok(executed(result, NON_ADDITIVE), "第 0 批的语句应已发给客户端（bootstrap 为 true）");
    assert.ok(executed(result, ADDITIVE));
    assert.equal(sqls(result).at(-1), "commit");
  });

  test("后批带同样的非追加式语句：按追加式白名单拒绝，语句没有发出，整笔回滚", () => {
    const { repo, shas } = chain("mb-later-rejected", [{ [mig(FOUNDATION)]: ADDITIVE }, { [mig(LATER)]: NON_ADDITIVE }]);
    const result = run({ mode: "collect", releases: [{ sha: shas[0], owner: "foundation" }, { sha: shas[1], owner: "storefront" }] }, repo.dir);
    assert.equal(result.ok, false);
    assert.equal(result.message, "Migration failed: " + shas[1] + " " + LATER + " SQLSTATE validation");
    assert.ok(executed(result, ADDITIVE), "第 0 批照常执行");
    assert.ok(!executed(result, NON_ADDITIVE), "被拒的语句不得发给客户端");
    assert.equal(sqls(result).at(-1), "rollback");
    assert.ok(!sqls(result).includes("commit"));
  });

  test("同一份非追加式内容放在第 0 批通过、放在第 1 批被拒（只差批次位置）", () => {
    const first = chain("mb-pos-first", [{ [mig(FOUNDATION)]: NON_ADDITIVE }]);
    const ok = run({ mode: "collect", releases: [{ sha: first.shas[0], owner: "foundation" }] }, first.repo.dir);
    assert.equal(ok.ok, true, ok.message);
    const second = chain("mb-pos-second", [{ [mig(FOUNDATION)]: ADDITIVE }, { [mig(LATER)]: NON_ADDITIVE }]);
    const bad = run({ mode: "collect", releases: [{ sha: second.shas[0], owner: "foundation" }, { sha: second.shas[1], owner: "storefront" }] }, second.repo.dir);
    assert.equal(bad.ok, false);
  });
});

describe("migrate()：只认布尔 true（直接给批次）", () => {
  const batches = (flag) => [{
    sha: "a".repeat(40),
    files: [{ name: FOUNDATION, source: NON_ADDITIVE, digest: "d".repeat(64), ...(flag === undefined ? {} : { bootstrap: flag }) }],
  }];

  test("bootstrap: true：通过，语句发给客户端", () => {
    const result = run({ mode: "batches", batches: batches(true) });
    assert.equal(result.ok, true, result.message);
    assert.ok(executed(result, NON_ADDITIVE));
  });

  const notTrue = [
    ["缺省", undefined], ["false", false], ['字符串 "true"', "true"], ["数字 1", 1], ["空对象", {}], ["对象 { bootstrap: true }", { bootstrap: true }], ["null", null],
  ];
  for (const [label, flag] of notTrue) {
    test("bootstrap 为" + label + "：被拒，语句没有发出，整笔回滚", () => {
      const result = run({ mode: "batches", batches: batches(flag) });
      assert.equal(result.ok, false);
      assert.match(result.message, /^Migration failed: a{40} 20260101000000_foundation_schema\.sql SQLSTATE validation$/);
      assert.ok(!executed(result, NON_ADDITIVE));
      assert.equal(sqls(result).at(-1), "rollback");
    });
  }
});
