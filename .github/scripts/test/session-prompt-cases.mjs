// session-prompt.mjs（M6B 7.2）：三种会话提示词的生成、拒绝的情形、主副本识别、模板自检，以及真实 git 假仓库上的命令行。
// 进程内的用例用假 io（内存里的文件、记录 git 调用）；命令行用例在 local/test-fixtures/ 的假仓库里跑真脚本（自己当自己的 origin）。
// 提示词不得带分支号、提交号、基线和档位：每种类型的输出都扫一遍；"模板里放提交号 → 退出 2"一例防的是模板被人改坏。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TEMPLATE_FILES, buildPrompt, checkTemplate, main, mainCheckout, parseArgs } from "../../../.ai/bin/session-prompt.mjs";
import { createRepo } from "./helpers/fake-repo.mjs";
import { removeFixtureDir } from "./helpers/fixture-root.mjs";

const templateRoot = fileURLToPath(new URL("../../../", import.meta.url));
const script = join(templateRoot, ".ai", "bin", "session-prompt.mjs");
const templateText = (type) => readFileSync(join(templateRoot, ".ai", "prompts", TEMPLATE_FILES[type]), "utf8");
const HEX_RUN = /\b[0-9a-f]{7,40}\b/;
const BRANCH_LIKE = /fix\/[a-z0-9-]+-[0-9]+/;

const MODULES = {
  modules: [
    { id: "foundation", dependsOn: [], writablePaths: ["src/lib/*"] },
    { id: "shop", dependsOn: ["foundation"], writablePaths: ["src/features/shop/**", "e2e/acceptance/shop.spec.ts"] },
    { id: "blog", dependsOn: ["foundation"], writablePaths: ["src/features/blog/**"] },
  ],
};

// ───────── 假 io ─────────

function eexist() {
  return Object.assign(new Error("EEXIST"), { code: "EEXIST" });
}

function world({ top = "/proj", main = null, entries = true, templates = {}, modules = MODULES, fetchFails = false, now = "2026-12-20T10:15:30.123Z", rawModules = null } = {}) {
  const files = new Map();
  if (entries) {
    files.set(top + "/.ai/bin/claim.mjs", "// stub\n");
    files.set(top + "/.ai/bin/merge-pr.sh", "# stub\n");
  }
  for (const type of Object.keys(TEMPLATE_FILES)) files.set(top + "/.ai/prompts/" + TEMPLATE_FILES[type], templates[type] ?? templateText(type));
  const calls = [];
  const dirs = [];
  const io = {
    git(args) {
      calls.push(args.join(" "));
      const key = args.join(" ");
      if (key === "rev-parse --show-toplevel") return top + "\n";
      if (key === "worktree list --porcelain") {
        return "worktree " + (main ?? top) + "\nHEAD x\nbranch refs/heads/main\n\nworktree " + top + "\nHEAD x\nbranch refs/heads/wt\n";
      }
      if (key === "fetch origin --prune") {
        if (fetchFails) throw new Error("network down");
        return "";
      }
      if (key === "show origin/main:docs/modules.json") return rawModules ?? JSON.stringify(modules);
      throw new Error("unexpected git call: " + key);
    },
    exists: (path) => files.has(path),
    read(path) {
      if (!files.has(path)) throw new Error("ENOENT " + path);
      return files.get(path);
    },
    mkdir: (path) => dirs.push(path),
    create(path, text) {
      if (files.has(path)) throw eexist();
      files.set(path, text);
    },
    now: () => new Date(now),
  };
  return { io, files, calls, dirs, top };
}

function run(argv, options = {}) {
  const w = options.world ?? world(options);
  let out = "";
  let err = "";
  const code = main(argv, { io: w.io, out: (text) => { out += text; }, err: (text) => { err += text; }, cwd: w.top });
  const [first, ...rest] = out.split("\n");
  return { code, out, err, path: first, text: rest.join("\n"), w };
}

const written = (result) => result.w.files.get(result.path);

// 提示词不得带的东西：没填的占位、像提交号的串、像分支名的串。真实输出里的状态目录和可写路径不参加（模板自检另管）。
function assertClean(text, label) {
  assert.ok(!text.includes("{{") && !text.includes("}}"), label + "：没有花括号对");
  assert.ok(!HEX_RUN.test(text), label + "：没有 7 位以上的十六进制串：" + HEX_RUN.exec(text)?.[0]);
  assert.ok(!BRANCH_LIKE.test(text), label + "：没有 fix/<名>-<数字>：" + BRANCH_LIKE.exec(text)?.[0]);
}

// ───────── 三种类型 ─────────

describe("SP-1 三种类型各生成一次", () => {
  test("module-fix：板块、可写路径、命令、状态文件的写法", () => {
    const result = run(["module-fix", "shop"]);
    assert.equal(result.code, 0, result.err);
    assert.match(result.path, /^\/proj\/local\/state\/prompts\/module-fix-shop-20261220T101530Z\.md$/);
    assert.equal(written(result), result.text, "打印的全文就是写下的文件");
    assert.match(result.text, /^# 返修会话（module-fix）：板块 shop/);
    assert.ok(result.text.includes("在 2026-12-20T10:15:30Z 生成"), "写明生成时间");
    const text = result.text;
    for (const path of ["src/features/shop/**", "e2e/acceptance/shop.spec.ts", "docs/decisions/shop.md"]) assert.ok(text.includes("  - `" + path + "`"), path);
    assert.ok(!text.includes("src/features/blog"), "别的板块的路径不进来");
    for (const needle of ["claim.mjs claim --kind fix --module shop", "claim.mjs release", "merge-pr.sh", "/proj/local/state/sessions/<认领编号>.md", "/proj/local/state/current.md", "claim.mjs list"]) {
      assert.ok(text.includes(needle), needle);
    }
    assert.ok(!text.includes(".ai/goals/"), "模板两边共用，不引用本地目标文件");
    assert.ok(!text.includes("覆盖写 `current.md`") && !text.includes("覆盖写 current.md"), "状态写自己的 sessions 文件，不覆盖 current.md");
    for (const line of text.split("\n").filter((entry) => entry.includes("gh pr merge"))) assert.match(line, /不用 `gh pr merge`/, "gh pr merge 只出现在禁止里");
    assertClean(text, "module-fix");
  });

  test("foundation-fix：认领 foundation、守卫为红是预期的、批准记录的两个原因", () => {
    const result = run(["foundation-fix"]);
    assert.equal(result.code, 0, result.err);
    assert.match(result.path, /\/prompts\/foundation-fix-20261220T101530Z\.md$/);
    const text = result.text;
    for (const needle of ["claim.mjs claim --kind fix --module foundation", "守卫为红是预期的", "approval-record-pending", "approval-record-conflict", "claim.mjs release", "merge-pr.sh", "/proj/local/state/sessions/<认领编号>.md"]) {
      assert.ok(text.includes(needle), needle);
    }
    assert.ok(!text.includes("一律按更严清单"), "清单轻重由脚本按改动算");
    assert.ok(!text.includes(".ai/goals/"));
    assert.ok(!text.includes("可写路径"), "foundation-fix 没有可写路径占位");
    assertClean(text, "foundation-fix");
  });

  test("reviewer：只读、家族、不自己提交审查结果", () => {
    const result = run(["reviewer", "--pr", "42", "--author-family", "openai"]);
    assert.equal(result.code, 0, result.err);
    assert.match(result.path, /\/prompts\/reviewer-pr-42-20261220T101530Z\.md$/);
    const text = result.text;
    assert.match(text, /^# 审查会话（reviewer）：PR #42/);
    for (const needle of ["prepare-manual 42 --author openai", "作者的家族是 openai", "不要自己运行它", "/proj/local/state/log.md"]) assert.ok(text.includes(needle), needle);
    assert.ok(!text.includes("submit-manual --"), "没有可直接运行的提交命令");
    assert.ok(!text.includes("submit-local") && !text.includes("gh pr "), "不含别的提交审查结果的命令");
    assert.ok(!text.includes(".ai/goals/"));
    assertClean(text, "reviewer");
  });

  test("三种输出都不带分支号、提交号、基线、档位的具体值", () => {
    for (const argv of [["module-fix", "blog"], ["foundation-fix"], ["reviewer", "--pr", "7", "--author-family", "anthropic"]]) {
      const result = run(argv);
      assert.equal(result.code, 0, result.err);
      assertClean(result.text, argv[0]);
      assert.ok(!/tier:\s*(minimal|standard|high)/.test(result.text), "不写档位");
    }
  });

  test("module-fix 读 origin/main 的板块表（先 fetch 再 show），不碰本地文件", () => {
    const result = run(["module-fix", "shop"]);
    const order = result.w.calls.filter((call) => call.startsWith("fetch") || call.startsWith("show"));
    assert.deepEqual(order, ["fetch origin --prune", "show origin/main:docs/modules.json"]);
    const other = run(["foundation-fix"]);
    assert.ok(!other.w.calls.some((call) => call.startsWith("fetch") || call.startsWith("show")), "不需要板块表的类型不 fetch");
  });

  test("可写路径里带十六进制的目录名是正常的，不触发提示词自检", () => {
    const modules = { modules: [MODULES.modules[0], { id: "shop", dependsOn: ["foundation"], writablePaths: ["src/features/abcdef12345/**"] }] };
    const result = run(["module-fix", "shop"], { modules });
    assert.equal(result.code, 0, result.err);
    assert.ok(result.text.includes("src/features/abcdef12345/**"));
  });
});

// ───────── 拒绝 ─────────

describe("SP-2 拒绝的情形一律退出 2，且不写文件", () => {
  const bad = [
    ["板块不存在", ["module-fix", "nothere"]],
    ["板块是 foundation", ["module-fix", "foundation"]],
    ["板块 ID 写法不对", ["module-fix", "Shop_1"]],
    ["module-fix 缺板块", ["module-fix"]],
    ["module-fix 多一个参数", ["module-fix", "shop", "blog"]],
    ["foundation-fix 带参数", ["foundation-fix", "shop"]],
    ["reviewer 缺 --author-family", ["reviewer", "--pr", "5"]],
    ["reviewer 缺 --pr", ["reviewer", "--author-family", "openai"]],
    ["reviewer 家族不在名单里", ["reviewer", "--pr", "5", "--author-family", "cohere"]],
    ["reviewer 的 --pr 不是正整数", ["reviewer", "--pr", "0", "--author-family", "openai"]],
    ["reviewer 的 --pr 带符号", ["reviewer", "--pr", "-3", "--author-family", "openai"]],
    ["reviewer 多出别的参数", ["reviewer", "--pr", "5", "--author-family", "openai", "--cli", "x"]],
    ["未知类型", ["d1-manual"]],
    ["没有类型", []],
  ];
  for (const [name, argv] of bad) {
    test(name, () => {
      const result = run(argv);
      assert.equal(result.code, 2, result.err);
      assert.equal(result.out, "", "不打印提示词");
      assert.ok(result.err.length > 0, "写明原因");
      assert.ok(![...result.w.files.keys()].some((path) => path.includes("/local/state/")), "不写文件");
    });
  }

  test("parseArgs：reviewer 的家族取值就是 review-record 的 FAMILIES", () => {
    for (const family of ["openai", "anthropic", "google", "other"]) assert.equal(parseArgs(["reviewer", "--pr", "1", "--author-family", family]).authorFamily, family);
  });

  test("claim.mjs 不在 → 退出 2，提示认领与合并入口还没有", () => {
    const result = run(["foundation-fix"], { entries: false });
    assert.equal(result.code, 2);
    assert.match(result.err, /认领与合并入口还没有/);
    assert.equal(result.out, "");
  });

  test("只缺 merge-pr.sh 也退出 2", () => {
    const w = world();
    w.files.delete("/proj/.ai/bin/merge-pr.sh");
    const result = run(["foundation-fix"], { world: w });
    assert.equal(result.code, 2);
    assert.match(result.err, /认领与合并入口还没有/);
  });

  test("git fetch 失败 → 退出 2（拿不到 origin/main 的板块表）", () => {
    const result = run(["module-fix", "shop"], { fetchFails: true });
    assert.equal(result.code, 2);
    assert.match(result.err, /fetch/);
  });

  test("docs/modules.json 不是合法的板块表 → 退出 2", () => {
    assert.equal(run(["module-fix", "shop"], { rawModules: "not json" }).code, 2);
    assert.equal(run(["module-fix", "shop"], { rawModules: JSON.stringify({ modules: [{ id: "shop" }] }) }).code, 2);
  });

  test("可写路径里带反引号或占位记号 → 退出 2（不能原样写进提示词）", () => {
    for (const path of ["src/`x`/a.ts", "src/{{module}}/a.ts"]) {
      const modules = { modules: [MODULES.modules[0], { id: "shop", dependsOn: ["foundation"], writablePaths: [path] }] };
      const result = run(["module-fix", "shop"], { modules });
      assert.equal(result.code, 2, path);
    }
  });

  test("读不到模板 → 退出 2", () => {
    const w = world();
    w.files.delete("/proj/.ai/prompts/session-reviewer.md");
    const result = run(["reviewer", "--pr", "3", "--author-family", "openai"], { world: w });
    assert.equal(result.code, 2);
    assert.match(result.err, /模板/);
  });
});

// ───────── 模板被改坏 ─────────

describe("SP-3 模板自检：分支号、提交号、没填的占位一律退出 2", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const cases = [
    ["模板里放一个 40 位提交号", (text) => text + "\n基线 " + sha + "\n", /提交号/],
    ["模板里放一个 7 位提交号", (text) => text + "\n基线 abc1234\n", /提交号/],
    ["模板里写死 fix/<名>-<数字> 分支名", (text) => text + "\n分支 fix/shop-3\n", /分支名/],
    ["模板里有没人填的占位", (text) => text + "\n{{branch}}\n", /占位/],
    ["模板里有落单的花括号对", (text) => text + "\n{{ 说明 }}\n", /占位|花括号/],
  ];
  for (const [name, change, reason] of cases) {
    test(name, () => {
      for (const [type, argv] of [["module-fix", ["module-fix", "shop"]], ["foundation-fix", ["foundation-fix"]], ["reviewer", ["reviewer", "--pr", "9", "--author-family", "openai"]]]) {
        const result = run(argv, { templates: { [type]: change(templateText(type)) } });
        assert.equal(result.code, 2, type + ": " + result.err);
        assert.match(result.err, reason, type);
        assert.equal(result.out, "");
        assert.ok(![...result.w.files.keys()].some((path) => path.includes("/local/state/")), type + "：不写文件");
      }
    });
  }

  test("真实模板自检通过：占位只用各类型给的那几个", () => {
    const names = { "module-fix": ["module", "generatedAt", "stateDir", "writablePaths"], "foundation-fix": ["generatedAt", "stateDir"], reviewer: ["pr", "generatedAt", "authorFamily", "stateDir"] };
    for (const [type, list] of Object.entries(names)) {
      assert.equal(checkTemplate(templateText(type), list), null, type);
      assert.match(checkTemplate(templateText(type), list.slice(1)) ?? "", /占位/, type + "：少给一个占位值就查得出");
    }
  });

  test("buildPrompt：填的值里带占位记号 → 拒绝", () => {
    assert.throws(() => buildPrompt("a {{x}} b", { x: "{{y}}" }), /花括号|占位/);
    assert.equal(buildPrompt("a {{x}} b", { x: "$& $1" }), "a $& $1 b", "值里的 $ 不当替换记号");
  });
});

// ───────── 主副本与并行 ─────────

describe("SP-4 主副本识别与并行会话", () => {
  test("工作树根以 /local/run 结尾：去掉这一段，不查 worktree list", () => {
    const result = run(["foundation-fix"], { top: "/work/proj/local/run" });
    assert.equal(result.code, 0, result.err);
    assert.match(result.path, /^\/work\/proj\/local\/state\/prompts\//);
    assert.ok(result.text.includes("/work/proj/local/state/current.md"));
    assert.ok(!result.w.calls.includes("worktree list --porcelain"));
  });

  test("普通工作树：取 worktree list 的第一条（主副本）", () => {
    const result = run(["reviewer", "--pr", "8", "--author-family", "anthropic"], { top: "/pool/3", main: "/work/main" });
    assert.equal(result.code, 0, result.err);
    assert.match(result.path, /^\/work\/main\/local\/state\/prompts\//);
    assert.ok(result.text.includes("/work/main/local/state/log.md"));
  });

  test("mainCheckout：反斜杠与结尾斜杠都规整", () => {
    assert.equal(mainCheckout({ git: () => "" }, "C:\\work\\proj\\local\\run\\"), "C:/work/proj");
    const io = { git: () => "worktree D:\\main\\\nHEAD x\n" };
    assert.equal(mainCheckout(io, "D:/main/local/pool/1"), "D:/main");
  });

  test("两个会话先后生成同一板块的提示词：文件名不同，都只指向各自的 sessions/<认领编号>.md", () => {
    const w = world();
    const first = run(["module-fix", "shop"], { world: w });
    const second = run(["module-fix", "shop"], { world: w });
    assert.equal(first.code, 0);
    assert.equal(second.code, 0);
    assert.notEqual(first.path, second.path, "同一秒、同一板块也不覆盖");
    assert.match(second.path, /module-fix-shop-20261220T101530Z-2\.md$/);
    assert.equal(w.files.get(first.path), first.text, "第一份没被覆盖");
    for (const result of [first, second]) {
      assert.ok(result.text.includes("/proj/local/state/sessions/<认领编号>.md"));
      assert.ok(!/sessions\/[0-9a-f]{6,}/.test(result.text), "不预先写认领编号");
      assert.ok(!result.text.includes("覆盖写 `current.md`"));
    }
  });
});

// ───────── 命令行（真 git 假仓库） ─────────

describe("SP-5 命令行：真脚本在 origin/main 有板块表的假仓库里跑", () => {
  const dirs = [];
  after(() => dirs.forEach(removeFixtureDir));

  // 假仓库自己当自己的 origin；工作区里放认领与合并入口的桩和模板副本（fast-import 不写工作区）。
  function fixture(name, { entries = true, tampered = null } = {}) {
    const repo = createRepo(name);
    dirs.push(repo.dir);
    repo.commit({ "docs/modules.json": JSON.stringify(MODULES), "docs/tier.md": "tier: standard\n" }, "plan", "main");
    repo.git("remote", "add", "origin", repo.dir);
    mkdirSync(join(repo.dir, ".ai", "bin"), { recursive: true });
    mkdirSync(join(repo.dir, ".ai", "prompts"), { recursive: true });
    if (entries) {
      writeFileSync(join(repo.dir, ".ai", "bin", "claim.mjs"), "// stub\n");
      writeFileSync(join(repo.dir, ".ai", "bin", "merge-pr.sh"), "# stub\n");
    }
    for (const type of Object.keys(TEMPLATE_FILES)) writeFileSync(join(repo.dir, ".ai", "prompts", TEMPLATE_FILES[type]), tampered?.[type] ?? templateText(type));
    // 工作区的板块表与 origin/main 不同：提示词必须取 origin/main 的。
    mkdirSync(join(repo.dir, "docs"), { recursive: true });
    writeFileSync(join(repo.dir, "docs", "modules.json"), JSON.stringify({ modules: [MODULES.modules[0], { id: "shop", dependsOn: ["foundation"], writablePaths: ["src/features/wrongplace/**"] }] }));
    return repo;
  }

  const cli = (repo, args) => {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: repo.dir, encoding: "utf8", timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    return { code: result.status, out: result.stdout, err: result.stderr };
  };

  test("module-fix：第一行是写下的文件的绝对路径，可写路径取自 origin/main；再跑一次是另一个文件", () => {
    const repo = fixture("sp5-module");
    const one = cli(repo, ["module-fix", "shop"]);
    assert.equal(one.code, 0, one.err);
    const [path, ...rest] = one.out.split("\n");
    assert.ok(existsSync(path), path);
    assert.equal(readFileSync(path, "utf8"), rest.join("\n"));
    assert.ok(path.replaceAll("\\", "/").startsWith(repo.dir.replaceAll("\\", "/") + "/local/state/prompts/module-fix-shop-"), path);
    assert.ok(one.out.includes("src/features/shop/**") && !one.out.includes("wrongplace"), "取 origin/main 上的快照");
    // 真实输出里带夹具仓库的绝对路径（状态目录、可写路径）；路径里碰巧有一串数字或字母（临时目录名、用户目录）不算提示词带了提交号
    const inRepo = [repo.dir, repo.dir.replaceAll("\\", "/")].reduce((text, dir) => text.split(dir).join("<仓库>"), rest.join("\n"));
    assertClean(inRepo, "命令行 module-fix");
    const two = cli(repo, ["module-fix", "shop"]);
    assert.equal(two.code, 0, two.err);
    assert.notEqual(two.out.split("\n")[0], path);
    assert.equal(readdirSync(join(repo.dir, "local", "state", "prompts")).length, 2);
  });

  test("foundation-fix 与 reviewer", () => {
    const repo = fixture("sp5-other");
    const foundation = cli(repo, ["foundation-fix"]);
    assert.equal(foundation.code, 0, foundation.err);
    assert.ok(foundation.out.includes("claim.mjs claim --kind fix --module foundation"));
    const reviewer = cli(repo, ["reviewer", "--pr", "12", "--author-family", "openai"]);
    assert.equal(reviewer.code, 0, reviewer.err);
    assert.ok(reviewer.out.includes("PR #12"));
  });

  test("拒绝：板块不存在、foundation、缺家族、认领入口不在", () => {
    const repo = fixture("sp5-refuse");
    for (const argv of [["module-fix", "ghost"], ["module-fix", "foundation"], ["reviewer", "--pr", "3"]]) {
      const result = cli(repo, argv);
      assert.equal(result.code, 2, argv.join(" ") + ": " + result.err);
      assert.equal(result.out, "");
    }
    const bare = fixture("sp5-noentry", { entries: false });
    const result = cli(bare, ["foundation-fix"]);
    assert.equal(result.code, 2);
    assert.match(result.err, /认领与合并入口还没有/);
  });

  test("模板里放一个 40 位提交号 → 退出 2，没有写出文件", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const repo = fixture("sp5-tampered", { tampered: { "foundation-fix": templateText("foundation-fix") + "\n基线 " + sha + "\n" } });
    const result = cli(repo, ["foundation-fix"]);
    assert.equal(result.code, 2, result.err);
    assert.match(result.err, /提交号/);
    assert.equal(result.out, "");
    assert.ok(!existsSync(join(repo.dir, "local", "state", "prompts")), "没有写出文件");
  });
});

// ───────── 文字与登记 ─────────

describe("SP-6 真实模板与登记", () => {
  const read = (...parts) => readFileSync(join(templateRoot, ...parts), "utf8");

  test("三份模板本身：没有 .ai/goals/、没有提交号和分支名，占位都在白名单里", () => {
    const allowed = new Set(["module", "generatedAt", "stateDir", "writablePaths", "pr", "authorFamily"]);
    for (const type of Object.keys(TEMPLATE_FILES)) {
      const text = templateText(type);
      assert.ok(!text.includes(".ai/goals/"), type);
      assert.ok(!text.includes("\r"), type + "：换行是 LF");
      assert.ok(!/\{\{(?![A-Za-z]+\}\})/.test(text), type + "：花括号对只用于占位");
      for (const [, name] of text.matchAll(/\{\{([^}]*)\}\}/g)) assert.ok(allowed.has(name), type + "：" + name);
      assert.ok(!BRANCH_LIKE.test(text) && !HEX_RUN.test(text.replace(/\{\{[^}]*\}\}/g, "x")), type);
    }
  });

  test("手册第 7 节、3.10、prompts/README.md 登记了会话提示词", () => {
    const manual = read("docs", "workflow-manual.md");
    assert.equal((manual.match(/session-prompt\.mjs module-fix/g) ?? []).length, 1, "手册第 7 节有且只有一条");
    assert.ok(manual.includes("session-prompt.mjs foundation-fix") && manual.includes("session-prompt.mjs reviewer --pr"));
    assert.ok(manual.includes("`review-run.mjs`、`status.mjs`、`debt.mjs`、`approvals.mjs`、`session-prompt.mjs`"), "3.10 的脚本行");
    const prompts = read("prompts", "README.md");
    assert.ok(prompts.includes("## 四、会话提示词模板"));
    for (const file of Object.values(TEMPLATE_FILES)) assert.ok(prompts.includes("`" + file + "`"), file);
  });
});
