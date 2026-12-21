// overlap.mjs（2.17）：decideSync 表驱动，formatLine，以及命令行在假仓库上的三种结果（0 / 3 / 1）。
// 受保护清单用模板里真实的 protected-paths.txt，所以"别的板块的开关、自有迁移、共享入口不算契约"是在真实清单上验证的：
// 这些路径先断言确实受保护，再断言结果是 none，排除"本来就不受保护所以 none"的假通过。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { decideSync, formatLine } from "../../../.ai/bin/overlap.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";

const cli = fileURLToPath(new URL("../../../.ai/bin/overlap.mjs", import.meta.url));
const listText = readFileSync(new URL("../../protected-paths.txt", import.meta.url), "utf8");
const protectedRules = listText.split(/\r?\n/).filter(Boolean).map((line) => new RegExp(line));
const isProtected = (path) => protectedRules.some((rule) => rule.test(path));

const decide = (prFiles, integrationFiles) => decideSync({ prFiles, integrationFiles, protectedRules });

// ---- decideSync ----

describe("decideSync：表驱动", () => {
  const mine = ["src/features/shop/page.tsx", "docs/decisions/shop.md"];
  const table = [
    ["两边改了同一个文件 → overlap", mine, ["src/features/shop/page.tsx", "src/features/other/b.ts"], { result: "overlap", paths: ["src/features/shop/page.tsx"] }],
    ["交集优先于契约：同时改了 package.json 也报 overlap，只列重叠的路径", [...mine, "package.json"], ["package.json", "src/lib/x.ts"], { result: "overlap", paths: ["package.json"] }],
    ["别的板块只改了自己的交付开关 → none", mine, ["e2e/acceptance/delivered/other.json"], { result: "none" }],
    ["别的板块只加了自己的迁移 → none", mine, ["db/migrations/20260101000000_other_add.sql"], { result: "none" }],
    ["别的板块改了共享入口 src/features/other/jobs.ts → none", mine, ["src/features/other/jobs.ts"], { result: "none" }],
    ["别的板块改了共享入口 src/app/page.tsx → none", mine, ["src/app/page.tsx"], { result: "none" }],
    ["别的板块改了共享入口 src/app/maintain/page.tsx → none", mine, ["src/app/maintain/page.tsx"], { result: "none" }],
    ["别的板块改了自己的普通文件（不受保护）→ none", mine, ["src/features/other/b.ts", "docs/decisions/other.md"], { result: "none" }],
    ["什么都没变 → none", mine, [], { result: "none" }],
    ["两边都没有文件 → none", [], [], { result: "none" }],
    ["数据库类型文件变了 → contract", mine, ["src/lib/database.types.ts"], { result: "contract", paths: ["src/lib/database.types.ts"] }],
    ["package.json 变了 → contract", mine, ["package.json"], { result: "contract", paths: ["package.json"] }],
    ["锁文件变了 → contract", mine, ["pnpm-lock.yaml"], { result: "contract", paths: ["pnpm-lock.yaml"] }],
    ["守卫脚本变了 → contract", mine, [".github/scripts/guard.mjs"], { result: "contract", paths: [".github/scripts/guard.mjs"] }],
    ["工作流变了 → contract", mine, [".github/workflows/guard.yml"], { result: "contract", paths: [".github/workflows/guard.yml"] }],
    [".ai 下的脚本变了 → contract", mine, [".ai/bin/automerge.sh"], { result: "contract", paths: [".ai/bin/automerge.sh"] }],
    ["板块表变了 → contract", mine, ["docs/modules.json"], { result: "contract", paths: ["docs/modules.json"] }],
    ["锁定的验收用例变了 → contract", mine, ["e2e/acceptance/shop.spec.ts"], { result: "contract", paths: ["e2e/acceptance/shop.spec.ts"] }],
    ["db 下不是迁移的文件变了 → contract", mine, ["db/seed.sql"], { result: "contract", paths: ["db/seed.sql"] }],
    ["旧的 supabase/ 下的文件不再受保护（改名后它只是普通路径）→ none", mine, ["supabase/config.toml", "supabase/seed.sql"], { result: "none" }],
    ["契约与不算契约的混在一起：只列契约的路径", mine, ["e2e/acceptance/delivered/other.json", "package.json", "src/features/other/jobs.ts"], { result: "contract", paths: ["package.json"] }],
    ["路径去重并排序", mine, ["package.json", "package.json", ".ai/x"], { result: "contract", paths: [".ai/x", "package.json"] }],
  ];
  for (const [name, prFiles, integrationFiles, expected] of table) {
    test(name, () => assert.deepEqual(decide(prFiles, integrationFiles), expected));
  }

  test("前提：不算契约的那几类路径在真实清单里确实是受保护的，不受保护的那个确实不受保护", () => {
    for (const path of [
      "e2e/acceptance/delivered/other.json", "db/migrations/20260101000000_other_add.sql",
      "src/features/other/jobs.ts", "src/app/page.tsx", "src/app/maintain/page.tsx",
    ]) assert.equal(isProtected(path), true, path);
    assert.equal(isProtected("src/features/other/b.ts"), false);
    assert.equal(isProtected("db/seed.sql"), true);
    for (const old of ["supabase/seed.sql", "supabase/migrations/20260101000000_other_add.sql"]) assert.equal(isProtected(old), false, old);
  });

  test("规则也可以是字符串；空规则表时没有契约", () => {
    assert.deepEqual(decideSync({ prFiles: [], integrationFiles: ["package.json"], protectedRules: ["^package\\.json$"] }), { result: "contract", paths: ["package.json"] });
    assert.deepEqual(decideSync({ prFiles: [], integrationFiles: ["package.json"], protectedRules: [] }), { result: "none" });
  });

  test("参数不是数组时抛错", () => {
    assert.throws(() => decideSync({ prFiles: "a", integrationFiles: [], protectedRules }), TypeError);
    assert.throws(() => decideSync({ prFiles: [], integrationFiles: [] }), TypeError);
  });
});

describe("formatLine：一行输出", () => {
  test("none", () => assert.equal(formatLine({ result: "none" }), "no-sync-needed"));
  test("overlap 与 contract：数量加前 5 个路径", () => {
    assert.equal(formatLine({ result: "overlap", paths: ["a", "b"] }), "sync-needed overlap 2 a b");
    assert.equal(formatLine({ result: "contract", paths: ["package.json"] }), "sync-needed contract 1 package.json");
    assert.equal(formatLine({ result: "overlap", paths: ["a", "b", "c", "d", "e", "f", "g"] }), "sync-needed overlap 7 a b c d e");
  });
  test("路径里的控制字符换成 ?，保证只有一行", () => {
    assert.equal(formatLine({ result: "overlap", paths: ["a\nb", "c\u0000d"] }), "sync-needed overlap 2 a?b c?d");
  });
});

// ---- 命令行：假仓库 ----

const repos = [];
after(() => repos.forEach((repo) => repo.dispose()));

const baseFiles = {
  "package.json": "{}\n",
  "src/features/shop/page.tsx": "shop\n",
  "src/features/shop/a.ts": "a\n",
  "src/features/other/b.ts": "b\n",
};

// 基线分支 integration 上先有一个根提交；PR 分支 module/shop 从它分出；integration 再前进（可选）。
// list 取值：字符串（清单内容）、null（基线上没有清单文件）。缺省是真实清单。
function build(name, { head, integration, list = listText } = {}) {
  const repo = createRepo(name);
  repos.push(repo);
  const root = repo.commit({ ...baseFiles, ...(list === null ? {} : { ".github/protected-paths.txt": list }) }, "base", "integration");
  repo.branch("module/shop", root);
  const headSha = repo.commit(head ?? { "src/features/shop/page.tsx": "shop v2\n" }, "pr", "module/shop");
  const integrationSha = integration ? repo.commit(integration, "integration moves", "integration") : root;
  repo.setRemote("integration", integrationSha);
  return { repo, root, head: headSha, integration: integrationSha };
}

function run(world, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: world.repo.dir, encoding: "utf8" });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

describe("命令行：no-sync-needed（退出码 0）", () => {
  test("两边改不同的文件", () => {
    const w = build("overlap-none", { integration: { "src/features/other/b.ts": "b2\n" } });
    assert.deepEqual(run(w, w.head, "integration"), { code: 0, out: "no-sync-needed\n", err: "" });
  });

  test("缺省的基线引用是 origin/integration", () => {
    const w = build("overlap-default-base", { integration: { "src/features/other/b.ts": "b2\n" } });
    assert.deepEqual(run(w, w.head), { code: 0, out: "no-sync-needed\n", err: "" });
  });

  test("integration 没前进（PR 头已含最新基线）", () => {
    const w = build("overlap-current");
    assert.deepEqual(run(w, w.head, "origin/integration"), { code: 0, out: "no-sync-needed\n", err: "" });
  });

  test("别的板块只改了自己的开关、迁移和共享入口", () => {
    const w = build("overlap-owned", {
      integration: {
        "e2e/acceptance/delivered/other.json": '{"delivered":true}\n',
        "db/migrations/20260101000000_other_add.sql": "create table other_x (id int);\n",
        "src/features/other/jobs.ts": "export {};\n",
      },
    });
    assert.deepEqual(run(w, w.head, "integration"), { code: 0, out: "no-sync-needed\n", err: "" });
  });

  test("已经合过的基线改动不再算：共同祖先之后 integration 只改了别的文件", () => {
    const repo = createRepo("overlap-after-sync");
    repos.push(repo);
    const root = repo.commit({ ...baseFiles, ".github/protected-paths.txt": listText }, "base", "integration");
    repo.branch("module/shop", root);
    repo.commit({ "src/features/shop/page.tsx": "shop v2\n" }, "pr", "module/shop");
    const adv1 = repo.commit({ "package.json": '{"v":2}\n' }, "dependency bump", "integration");
    // PR 合入 adv1：合并提交的树 = PR 的树加上 adv1 的改动
    const head = repo.mergeCommit("module/shop", adv1, "sync", { "package.json": '{"v":2}\n' });
    repo.commit({ "src/features/other/b.ts": "b2\n" }, "other module", "integration");
    assert.deepEqual(run({ repo }, head, "integration"), { code: 0, out: "no-sync-needed\n", err: "" });
  });
});

describe("命令行：sync-needed（退出码 3）", () => {
  test("overlap：改了同一个文件", () => {
    const w = build("overlap-overlap", { integration: { "src/features/shop/page.tsx": "shop other\n", "src/features/other/b.ts": "b2\n" } });
    assert.deepEqual(run(w, w.head, "integration"), { code: 3, out: "sync-needed overlap 1 src/features/shop/page.tsx\n", err: "" });
  });

  test("contract：基线改了依赖", () => {
    const w = build("overlap-contract", { integration: { "package.json": '{"v":2}\n' } });
    assert.deepEqual(run(w, w.head, "integration"), { code: 3, out: "sync-needed contract 1 package.json\n", err: "" });
  });

  test("contract：基线改了数据库类型文件", () => {
    const w = build("overlap-contract-types", { integration: { "src/lib/database.types.ts": "export type Database = {};\n" } });
    assert.deepEqual(run(w, w.head, "origin/integration"), { code: 3, out: "sync-needed contract 1 src/lib/database.types.ts\n", err: "" });
  });

  test("受保护清单取基线上的，不取 PR 头的：PR 删掉清单里的行也躲不过", () => {
    const withoutPackage = listText.split(/\r?\n/).filter((line) => line && line !== "^package\\.json$").join("\n") + "\n";
    assert.notEqual(withoutPackage, listText);
    const w = build("overlap-list-from-base", {
      head: { ".github/protected-paths.txt": withoutPackage },
      integration: { "package.json": '{"v":2}\n' },
    });
    assert.deepEqual(run(w, w.head, "integration"), { code: 3, out: "sync-needed contract 1 package.json\n", err: "" });
  });

  test("--no-renames：PR 把别的板块改过的文件改名，按旧路径算重叠", () => {
    const w = build("overlap-rename", {
      head: { "src/features/shop/a.ts": null, "src/features/shop/renamed.ts": "a\n" },
      integration: { "src/features/shop/a.ts": "a2\n" },
    });
    assert.deepEqual(run(w, w.head, "integration"), { code: 3, out: "sync-needed overlap 1 src/features/shop/a.ts\n", err: "" });
  });

  test("超过 5 个路径：数量是总数，只列前 5 个（按路径排序）", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g"].map((letter) => "docs/decisions/" + letter + ".md");
    const edit = (text) => Object.fromEntries(names.map((name) => [name, text]));
    const w = build("overlap-many", { head: edit("pr\n"), integration: edit("integration\n") });
    assert.deepEqual(run(w, w.head, "integration"), { code: 3, out: "sync-needed overlap 7 " + names.slice(0, 5).join(" ") + "\n", err: "" });
  });

  test("路径含空格与非 ASCII 字符时原样输出（-z，不被 Git 加引号）", () => {
    const path = "docs/说明 a.md";
    const w = build("overlap-unicode", { head: { [path]: "pr\n" }, integration: { [path]: "integration\n" } });
    assert.deepEqual(run(w, w.head, "integration"), { code: 3, out: "sync-needed overlap 1 " + path + "\n", err: "" });
  });
});

describe("命令行：出错（退出码 1，一行说明写到标准错误，标准输出为空）", () => {
  const failed = (got, pattern) => {
    assert.equal(got.code, 1, JSON.stringify(got));
    assert.equal(got.out, "");
    assert.match(got.err, pattern);
    assert.equal(got.err.trim().split("\n").length, 1);
  };

  test("没有参数、多余的参数", () => {
    const w = build("overlap-usage");
    failed(run(w), /Usage:/);
    failed(run(w, w.head, "integration", "extra"), /Usage:/);
  });

  test("头不是完整的 40 位小写提交号：短号、大写、分支名都不行", () => {
    const w = build("overlap-bad-head");
    failed(run(w, w.head.slice(0, 12), "integration"), /full 40-character/);
    failed(run(w, w.head.toUpperCase(), "integration"), /full 40-character/);
    failed(run(w, "module/shop", "integration"), /full 40-character/);
  });

  test("头提交不存在、基线引用也不存在（2.26b 的自测命令）", () => {
    const w = build("overlap-missing");
    failed(run(w, "0".repeat(40), "origin/no-such-branch"), /Cannot find the PR head commit/);
  });

  test("基线引用不存在", () => {
    const w = build("overlap-missing-base");
    failed(run(w, w.head, "origin/no-such-branch"), /Cannot find the base ref origin\/no-such-branch/);
  });

  test("基线引用以短横线开头", () => {
    const w = build("overlap-dash-base");
    failed(run(w, w.head, "--output=x"), /must not start with a dash/);
  });

  test("没有共同祖先", () => {
    const w = build("overlap-orphan");
    const orphan = w.repo.commit({ "x.txt": "x\n" }, "unrelated", "orphan");
    failed(run(w, orphan, "integration"), /No common ancestor/);
  });

  test("基线上没有受保护清单、清单为空", () => {
    const missing = build("overlap-no-list", { list: null });
    failed(run(missing, missing.head, "integration"), /Cannot read \.github\/protected-paths\.txt/);
    const empty = build("overlap-empty-list", { list: "\n" });
    failed(run(empty, empty.head, "integration"), /has no rules/);
  });

  test("清单里有写坏的正则", () => {
    const w = build("overlap-bad-regex", { list: "^package\\.json$\n^(unclosed\n" });
    assert.equal(run(w, w.head, "integration").code, 1);
  });
});
