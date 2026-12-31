// 瘦身脚本 .ai/bin/slim.mjs 的测试：模板里每个文件都有归属（三组之一或 KEEP）；在临时仓库里核对预览不动文件、
// --apply 只删已提交且没改动的模板文件、只提交这些删除（别的暂存不带走）、--keep、计划没定稿不删、不允许提交时只暂存。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { cleanup, fixtureDir, git, templateRoot } from "./helpers/shell-fixture.mjs";
import { isTemplateRepo } from "./helpers/template-only.mjs";

const ROOT = templateRoot();
const { KEEP, GROUPS, classify, run } = await import(pathToFileURL(path.join(ROOT, ".ai", "bin", "slim.mjs")).href);

function walk(dir, base = dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if ([".git", "node_modules", "local"].includes(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

describe("模板文件的归属", () => {
  // 已经是项目（有 docs/plan.md）时，项目自己的文件也在，这一组只在模板原样上核对。
  // 模板原样：还在模板仓库里（定型时删掉另一版独有的文件，START.md 等就不在了），也还没有计划
  const isTemplate = isTemplateRepo && !existsSync(path.join(ROOT, "docs", "plan.md"));
  const files = walk(ROOT);

  test("每个模板文件要么在三组之一，要么在 KEEP 里", { skip: !isTemplate && "不是模板原样" }, () => {
    const orphans = files.filter((f) => classify(f) < 0 && !KEEP.includes(f));
    assert.deepEqual(orphans, [], "新加的模板文件要放进 slim.mjs 的 GROUPS 或 KEEP");
  });

  test("KEEP 和各组点名的单个文件都真实存在", { skip: !isTemplate && "不是模板原样" }, () => {
    for (const f of KEEP) assert.ok(files.includes(f), f);
    for (const g of GROUPS) {
      for (const p of g.paths) {
        assert.ok(p.endsWith("/") ? files.some((f) => f.startsWith(p)) : files.includes(p), p);
      }
    }
  });

  test("六个工具和回复规范留下，脚本自己和手册删掉", () => {
    for (const f of [".ai/bin/open-file.mjs", ".ai/bin/questionnaire-html.mjs", ".ai/bin/annotate-html.mjs", ".ai/bin/privacy_scan.py",
      ".ai/bin/secret-paste.mjs", ".ai/bin/file-perm.mjs", "docs/reply-style.md"]) {
      assert.equal(classify(f), -1, f);
    }
    for (const f of [".ai/bin/slim.mjs", ".github/workflows/ci.yml", "START.md", "docs/workflow-manual.md", "prompts/P-C1-ask.md"]) {
      assert.ok(classify(f) >= 0, f);
    }
    assert.equal(classify("docs/plan.md"), -1);
    assert.equal(classify("docs/intake-checklist.json"), -1); // 项目自己的清单不算模板文件
    assert.equal(classify("prompts/P-G3-retro.md", ["prompts/P-G3-retro.md"]), -1);
    assert.equal(classify("docs/design-references/README.md", ["docs/design-references/"]), -1);
  });
});

describe("在临时仓库里瘦身", () => {
  const dirs = [];
  after(() => dirs.forEach(cleanup));

  const TEMPLATE_FILES = {
    ".github/workflows/ci.yml": "ci\n",
    ".github/scripts/guard.mjs": "guard\n",
    ".ai/bin/open-file.mjs": "open\n",
    ".ai/bin/questionnaire-html.mjs": "qh\n",
    ".ai/bin/privacy_scan.py": "scan\n",
    ".ai/bin/merge-pr.sh": "merge\n",
    ".ai/goals/module.md": "goal\n",
    "prompts/P-C1-ask.md": "ask\n",
    "prompts/[x].md": "bracket\n",
    "docs/reply-style.md": "style\n",
    "docs/requirements.md": "req\n",
    "docs/fix-entry.md": "fix\n",
    "docs/design-references/README.md": "design\n",
    "START.md": "start\n",
    "README.md": "readme\n",
  };
  const PROJECT_FILES = { "docs/plan.md": "plan\n", "docs/questionnaire.md": "q\n", "src/tool.py": "print(1)\n" };

  function makeRepo({ withPlan = true } = {}) {
    const dir = fixtureDir("slim");
    dirs.push(dir);
    const all = { ...TEMPLATE_FILES, ...PROJECT_FILES };
    if (!withPlan) delete all["docs/plan.md"];
    for (const [f, text] of Object.entries(all)) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), text);
    }
    git(dir, "init", "-q", "-b", "main");
    // slim.mjs 自己调 git 提交，身份、签名、钩子都在夹具仓库里定死，本机配置不影响。
    for (const [k, v] of [["user.name", "test"], ["user.email", "test@example.invalid"], ["commit.gpgsign", "false"],
      ["core.autocrlf", "false"], ["core.hooksPath", ".git/no-hooks"]]) git(dir, "config", k, v);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "import template");
    return dir;
  }
  const exists = (dir, f) => existsSync(path.join(dir, f));
  const DELETED = [".github/workflows/ci.yml", ".github/scripts/guard.mjs", ".ai/bin/merge-pr.sh", ".ai/goals/module.md",
    "prompts/P-C1-ask.md", "prompts/[x].md", "docs/fix-entry.md", "docs/design-references/README.md", "START.md"];

  test("预览不动任何文件", () => {
    const dir = makeRepo();
    const r = run([], { root: dir });
    assert.equal(r.code, 0, r.message);
    assert.match(r.message, /^预览：要删 9 个用不上的模板文件（工作流和检查脚本 2 个、批次开发和接入配置 3 个、模板说明 4 个）/);
    assert.equal(git(dir, "status", "--porcelain"), "");
    for (const f of DELETED) assert.ok(exists(dir, f), f);
  });

  test("--apply 只删已提交、没改动的模板文件，只提交这些删除", () => {
    const dir = makeRepo();
    writeFileSync(path.join(dir, "START.md"), "changed\n"); // 有改动：跳过
    writeFileSync(path.join(dir, "notes.md"), "mine\n");
    git(dir, "add", "notes.md"); // 别的暂存：不能被带进瘦身提交
    const r = run(["--apply", "--keep", "docs/design-references/"], { root: dir });
    assert.equal(r.code, 0, r.message);
    const gone = DELETED.filter((f) => f !== "START.md" && f !== "docs/design-references/README.md");
    for (const f of gone) assert.ok(!exists(dir, f), f);
    for (const f of [".ai/bin/open-file.mjs", ".ai/bin/questionnaire-html.mjs", ".ai/bin/privacy_scan.py", "docs/reply-style.md",
      "docs/requirements.md", "README.md", "docs/plan.md", "docs/questionnaire.md", "src/tool.py", "START.md",
      "docs/design-references/README.md"]) assert.ok(exists(dir, f), f);
    assert.ok(!exists(dir, ".github"), "空目录跟着删掉");
    const committed = git(dir, "show", "--name-only", "--format=", "HEAD").trim().split("\n").sort();
    assert.deepEqual(committed, [...gone].sort());
    assert.equal(git(dir, "log", "-1", "--format=%s").trim(), "瘦身：删掉用不上的模板文件（7 个）");
    assert.deepEqual(git(dir, "diff", "--cached", "--name-only").trim().split("\n"), ["notes.md"]);
    assert.match(git(dir, "status", "--porcelain", "START.md"), /^ M START\.md/);
    assert.match(r.message, /^已删 7 个用不上的模板文件/);
    assert.match(r.message, /已在本地提交 [0-9a-f]+，没推送。要找回某个文件：git checkout [0-9a-f]+~1 -- <路径>。/);
    assert.match(r.message, /有 1 个模板文件有没提交的改动，没删：START\.md。/);
    assert.match(r.message, /README\.md 还是模板介绍/);

    const again = run(["--apply", "--keep", "docs/design-references/"], { root: dir });
    assert.equal(again.code, 0);
    assert.match(again.message, /^没有要删的模板文件/);
  });

  test("计划没定稿时不删", () => {
    const dir = makeRepo({ withPlan: false });
    const r = run(["--apply"], { root: dir });
    assert.equal(r.code, 1);
    assert.match(r.message, /计划还没定稿/);
    for (const f of DELETED) assert.ok(exists(dir, f), f);
  });

  test("local/commit-auth.txt 写着不允许：只删除并暂存，不提交", () => {
    const dir = makeRepo();
    mkdirSync(path.join(dir, "local"), { recursive: true });
    writeFileSync(path.join(dir, "local", "commit-auth.txt"), "不允许\n");
    const head = git(dir, "rev-parse", "HEAD");
    const r = run(["--apply"], { root: dir });
    assert.equal(r.code, 0, r.message);
    assert.equal(git(dir, "rev-parse", "HEAD"), head);
    assert.equal(git(dir, "diff", "--cached", "--name-only").trim().split("\n").length, DELETED.length);
    assert.match(r.message, /没有提交（local\/commit-auth\.txt 写着不允许）/);
  });

  test("不在项目的 git 根目录、参数不对时不删", () => {
    const dir = makeRepo();
    const sub = run(["--apply"], { root: path.join(dir, "docs") });
    assert.equal(sub.code, 1);
    assert.match(sub.message, /git 根目录/);
    assert.equal(run(["--keep"], { root: dir }).code, 2);
    assert.equal(run(["--force"], { root: dir }).code, 2);
    for (const f of DELETED) assert.ok(exists(dir, f), f);
  });
});
