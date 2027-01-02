// 脚本页眉测试（M7B 8.1）：`.ai/bin/*.sh` 的固定页眉与 Windows / Git Bash 的几条规则。
//
// 页眉（第一条非注释、非空行起依次是）：
//   set -euo pipefail
//   export LC_ALL=C.UTF-8 LANG=C.UTF-8
//   [[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||
//     { printf '%s\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }
// 被 source 的库（integration-pr.sh）和 systemd 启动的脚本（submit-modules.sh）只要前两行。
//
// 每个判定都是一个只读文本的纯函数，先用正反例的字符串自证，再扫真实脚本；"从子目录运行"等用例用真实的 bash 跑 ci-red.sh。
// 找不到 GNU bash 时需要 bash 的用例整组 skip 并打印原因。被测模板根见 helpers/shell-fixture.mjs 的 templateRoot()。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bashPath, cleanup, cloneHome, fakeGh, fixtureDir, git, gitRoot, makeOrigin, runScript, templateRoot,
} from "./helpers/shell-fixture.mjs";

const SET_LINE = "set -euo pipefail";
const EXPORT_LINE = "export LC_ALL=C.UTF-8 LANG=C.UTF-8";
const ASSERT_LINES = [
  '[[ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" == true && -z "$(git rev-parse --show-prefix 2>/dev/null)" ]] ||',
  "  { printf '%s\\n' '请在仓库（或工作树）的根目录运行本脚本。' >&2; exit 1; }",
];
const HEADER_MESSAGE = "请在仓库（或工作树）的根目录运行本脚本。";
const EXEMPT_ROOT = new Map([
  ["integration-pr.sh", "sourced library"],
  ["submit-modules.sh", "systemd; cwd is not a repository"],
  ["failure-title.sh", "sourced library; also run on its own from any directory"],
  ["ledger.sh", "run from the operator's shell; the project root comes from CEZAR_PROJECT_ROOT"],
  ["trust-entry.sh", "installed as /usr/local/bin/cezar-trust and run through sudo as the trusted user, outside any repository"],
]);

const binDir = path.join(templateRoot(), ".ai", "bin");
const scriptNames = readdirSync(binDir).filter((name) => name.endsWith(".sh")).sort();
const read = (name) => readFileSync(path.join(binDir, name), "utf8");

const BASH_SKIP = bashPath() ? false : "没有 GNU bash（Windows 上请从 Git Bash 启动测试，或用 TEMPLATE_TEST_BASH 指定 Git Bash 的 bash.exe）";
if (BASH_SKIP) console.log("# 跳过需要 bash 的用例：" + BASH_SKIP);

// ---------- 判定函数（纯文本） ----------

const skippable = (line) => line.trim() === "" || line.trimStart().startsWith("#");

// 第 1 行之后，第一条非注释、非空行起必须依次是页眉；exempt 为真时只要前两行。返回问题列表。
function headerProblems(text, exempt) {
  const lines = text.split("\n");
  const want = exempt ? [SET_LINE, EXPORT_LINE] : [SET_LINE, EXPORT_LINE, ...ASSERT_LINES];
  let start = 1;
  while (start < lines.length && skippable(lines[start])) start += 1;
  const problems = [];
  want.forEach((expected, k) => {
    const actual = lines[start + k];
    if (actual !== expected) problems.push(`页眉第 ${k + 1} 行应为 ${expected}，实际是 ${actual === undefined ? "<文件结束>" : actual}`);
  });
  return problems;
}

function exemptListProblems(files, executor) {
  const problems = [];
  if (!files.includes("integration-pr.sh")) problems.push("integration-pr.sh 必须存在（被 source 的库）");
  if (!files.includes("submit-modules.sh") && executor !== "local") {
    problems.push("submit-modules.sh 只允许在 .ai/executor 为 local 的定型副本里缺席");
  }
  return problems;
}

const MSYS_EXPORT = /^\s*export\s+[^#]*\bMSYS(2_ARG_CONV_EXCL|_NO_PATHCONV)\b/;
function msysExportLines(text) {
  return text.split("\n").filter((line) => !line.trimStart().startsWith("#") && MSYS_EXPORT.test(line));
}

// Git 对象引用参数（<提交>:<路径>）：只看含 `git … show` 或 `git … cat-file` 的非注释行，取 show / cat-file 之后的参数。
const OBJECT_REF = /^[A-Za-z0-9_.@^~{}/-]+:[^:\s]*$/;
function objectRefArgs(line) {
  if (line.trimStart().startsWith("#")) return [];
  const found = [];
  let inGit = false;
  let collecting = false;
  for (const raw of line.trim().split(/\s+/)) {
    if (["&&", "||", "|", ";"].includes(raw)) {
      inGit = false;
      collecting = false;
      continue;
    }
    const bare = raw.replace(/^[$({`'"]+/, "");
    if (!collecting) {
      // `git`、`$(git`、`x=$(git` 都算命令名；`digit` 不算
      if (/(^|[=$({`'"])git$/.test(raw)) inGit = true;
      else if (inGit && (bare === "show" || bare === "cat-file")) collecting = true;
      continue;
    }
    const arg = raw.replace(/[);`]+$/, "").replace(/^["']|["']$/g, "");
    if (OBJECT_REF.test(arg) && !arg.startsWith("/") && !arg.includes("://") && !arg.startsWith("$")) found.push(arg);
  }
  return found;
}
function objectRefViolations(text) {
  const bad = [];
  text.split("\n").forEach((line, index) => {
    if (objectRefArgs(line).length > 0 && !line.includes("MSYS_NO_PATHCONV=1 ")) bad.push(`第 ${index + 1} 行：${line.trim()}`);
  });
  return bad;
}

function readExecutor() {
  const file = path.join(templateRoot(), ".ai", "executor");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
}

// ---------- 对真实脚本的检查 ----------

test("有脚本可查", () => {
  assert.ok(scriptNames.length >= 1, "没有找到任何 .ai/bin/*.sh：" + binDir);
});

test("每个 .sh 第一行是 env bash", () => {
  const bad = scriptNames.filter((name) => read(name).split("\n")[0] !== "#!/usr/bin/env bash");
  assert.deepEqual(bad, [], "第一行不是 #!/usr/bin/env bash：" + bad.join("、"));
});

test("页眉齐全且顺序固定", () => {
  const bad = [];
  for (const name of scriptNames) {
    for (const problem of headerProblems(read(name), EXEMPT_ROOT.has(name))) bad.push(`${name}：${problem}`);
  }
  assert.deepEqual(bad, [], "页眉不对：\n" + bad.join("\n"));
});

test("豁免名单有效", () => {
  assert.deepEqual(exemptListProblems(scriptNames, readExecutor()), []);
  for (const [name, reason] of EXEMPT_ROOT) assert.ok(reason.length > 0, name + " 的豁免要写明原因");
});

test("没有 CR", () => {
  const bad = scriptNames.filter((name) => readFileSync(path.join(binDir, name)).includes(0x0d));
  assert.deepEqual(bad, [], "含回车符（CR）：" + bad.join("、"));
});

test("不整体导出 MSYS 变量", () => {
  const bad = [];
  for (const name of scriptNames) for (const line of msysExportLines(read(name))) bad.push(`${name}：${line.trim()}`);
  assert.deepEqual(bad, [], "整体导出了 MSYS 变量（只能对 Git 对象引用那一条命令加前缀）：\n" + bad.join("\n"));
});

test("对象引用逐条免转换", () => {
  // 两行必须的单元断言
  assert.deepEqual(objectRefArgs("git show origin/main:README.md"), ["origin/main:README.md"]);
  assert.deepEqual(objectRefArgs('node scripts/check-stage0.mjs --env-file "$source_env"'), []);
  const bad = [];
  for (const name of scriptNames) for (const item of objectRefViolations(read(name))) bad.push(`${name} ${item}`);
  assert.deepEqual(bad, [], "Git 对象引用参数所在的命令要写成 MSYS_NO_PATHCONV=1 git …：\n" + bad.join("\n"));
});

describe("需要 bash 的检查", { skip: BASH_SKIP }, () => {
  test("语法检查", () => {
    const bad = [];
    for (const name of scriptNames) {
      const result = spawnSync(bashPath(), ["-n", path.join(binDir, name).replaceAll("\\", "/")], { encoding: "utf8" });
      if (result.status !== 0) bad.push(`${name}：${(result.stderr ?? "").trim() || result.error}`);
    }
    assert.deepEqual(bad, [], "bash -n 不通过：\n" + bad.join("\n"));
  });

  // 一个只有 README.md 与 docs/README.md 的仓库，根目录名含空格和中文；结果文件写成 `red 1 <HEAD>`，ci-red.sh 1 在根目录必然退出 0。
  function buildRepo(label) {
    const base = fixtureDir(label);
    const root = path.join(base, "主 副本");
    mkdirSync(path.join(root, "docs"), { recursive: true });
    git(root, "init", "--quiet", "-b", "main");
    writeFileSync(path.join(root, "README.md"), "# fixture\n");
    writeFileSync(path.join(root, "docs", "README.md"), "# docs\n");
    git(root, "add", "README.md", "docs/README.md");
    git(root, "commit", "--quiet", "-m", "seed");
    markRed(root);
    return { base, root };
  }
  // 只读的用例共用一份仓库；会改仓库的（加工作树）自己建一份
  let shared;
  after(() => { if (shared) cleanup(shared.base); });
  const sharedRepo = () => (shared ??= buildRepo("header"));
  function markRed(cwd) {
    const resultFile = path.resolve(cwd, git(cwd, "rev-parse", "--git-path", "cezar-ci-result").trim());
    writeFileSync(resultFile, `red 1 ${git(cwd, "rev-parse", "HEAD").trim()}\n`);
  }
  const ciRed = () => path.join(binDir, "ci-red.sh");

  test("从子目录运行被页眉拦下", (t) => {
    const { root } = sharedRepo();
    const result = runScript(ciRed(), ["1"], { cwd: path.join(root, "docs") });
    assert.equal(result.code, 1, result.stderr);
    assert.ok(result.stderr.includes(HEADER_MESSAGE), "标准错误应含页眉那句：" + result.stderr);
  });

  test("在根目录运行页眉放行", () => {
    const { root } = sharedRepo();
    const result = runScript(ciRed(), ["1"], { cwd: root });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.stderr.includes(HEADER_MESSAGE));
  });

  test("在链接工作树的根目录放行，子目录被拦下", (t) => {
    const { base, root } = buildRepo("header-wt");
    t.after(() => cleanup(base));
    const tree = path.join(base, "工作树 一");
    git(root, "worktree", "add", "--quiet", "-b", "task", tree);
    markRed(tree);
    const atRoot = runScript(ciRed(), ["1"], { cwd: tree });
    assert.equal(atRoot.code, 0, atRoot.stderr);
    mkdirSync(path.join(tree, "docs"), { recursive: true });
    const inSub = runScript(ciRed(), ["1"], { cwd: path.join(tree, "docs") });
    assert.equal(inSub.code, 1, inSub.stderr);
    assert.ok(inSub.stderr.includes(HEADER_MESSAGE));
  });

  test("不在仓库里运行被页眉拦下", () => {
    const { base } = sharedRepo();
    const plain = path.join(base, "plain");
    mkdirSync(plain, { recursive: true });
    // 夹具父目录之上的仓库不让 Git 往上找，plain 才真的不在任何仓库里
    const result = runScript(ciRed(), ["1"], { cwd: plain, env: { GIT_CEILING_DIRECTORIES: path.dirname(base) } });
    assert.equal(result.code, 1, result.stderr);
    assert.ok(result.stderr.includes(HEADER_MESSAGE), result.stderr);
  });

  test("在 .git 目录里运行被页眉拦下", () => {
    const { root } = sharedRepo();
    const result = runScript(ciRed(), ["1"], { cwd: path.join(root, ".git") });
    assert.equal(result.code, 1, result.stderr);
    assert.ok(result.stderr.includes(HEADER_MESSAGE), result.stderr);
  });

  test("大小写不同的根目录也放行", { skip: process.platform === "win32" ? false : "只在 Windows 上运行" }, (t) => {
    const { root } = sharedRepo();
    // 盘符换大小写，再把夹具路径里的 local、test-fixtures 和 pool-* 三段整体改成大写
    const parts = root.split(path.sep);
    parts[0] = parts[0] === parts[0].toUpperCase() ? parts[0].toLowerCase() : parts[0].toUpperCase();
    const flipped = parts.map((part, index) => (index > 0 && (part === "local" || part === "test-fixtures" || part.startsWith("pool-")) ? part.toUpperCase() : part));
    const variant = flipped.join(path.sep);
    if (variant === root || !existsSync(variant)) return t.skip("这个目录区分大小写，无法构造大小写不同的路径");
    const result = runScript(ciRed(), ["1"], { cwd: variant });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.stderr.includes(HEADER_MESSAGE));
  });

  test("页眉文字在真实的 bash 里可用：覆盖外部语言环境，且不导出 MSYS 变量", () => {
    const { root } = sharedRepo();
    const script = path.join(root, "..", "probe.sh");
    const body = ["#!/usr/bin/env bash", SET_LINE, EXPORT_LINE, ...ASSERT_LINES, "printf '%s|%s|%s' \"$LC_ALL\" \"$LANG\" \"${MSYS_NO_PATHCONV:-unset}\"", ""].join("\n");
    writeFileSync(script, body);
    const env = { LC_ALL: "en_US.UTF-8", LANG: "en_US.UTF-8", MSYS_NO_PATHCONV: undefined };
    const ok = runScript(script, [], { cwd: root, env });
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.stdout, "C.UTF-8|C.UTF-8|unset");
    const blocked = runScript(script, [], { cwd: path.join(root, "docs"), env });
    assert.equal(blocked.code, 1);
    assert.equal(blocked.stdout, "");
    assert.equal(blocked.stderr.trim(), HEADER_MESSAGE);
  });
});

// ---------- 判定函数的反例 ----------

describe("判定函数的正反例", () => {
  const full = ["#!/usr/bin/env bash", "# 说明", SET_LINE, EXPORT_LINE, ...ASSERT_LINES, "echo hi", ""].join("\n");

  test("页眉：完整的放行；前面可以有注释和空行", () => {
    assert.deepEqual(headerProblems(full, false), []);
    assert.deepEqual(headerProblems(["#!/usr/bin/env bash", "", "# a", "  # b", SET_LINE, EXPORT_LINE, ...ASSERT_LINES, ""].join("\n"), false), []);
  });

  test("页眉：缺语言环境、缺断言、顺序错、页眉前有命令、被改写都要报", () => {
    const lines = full.split("\n");
    const without = (text) => lines.filter((line) => line !== text).join("\n");
    assert.ok(headerProblems(without(EXPORT_LINE), false).length > 0);
    assert.ok(headerProblems(without(ASSERT_LINES[0]), false).length > 0);
    assert.ok(headerProblems(without(ASSERT_LINES[1]), false).length > 0);
    assert.ok(headerProblems(without(SET_LINE), false).length > 0);
    // 顺序对调
    assert.ok(headerProblems(full.replace(`${SET_LINE}\n${EXPORT_LINE}`, `${EXPORT_LINE}\n${SET_LINE}`), false).length > 0);
    // 页眉之前有别的命令
    assert.ok(headerProblems(full.replace(SET_LINE, `umask 077\n${SET_LINE}`), false).length > 0);
    // 页眉被拆开（中间有空行）
    assert.ok(headerProblems(full.replace(EXPORT_LINE, `\n${EXPORT_LINE}`), false).length > 0);
    // 改写了断言（用 --show-toplevel 比较路径）
    assert.ok(headerProblems(full.replace("--show-prefix", "--show-toplevel"), false).length > 0);
    // 语言环境写成别的
    assert.ok(headerProblems(full.replace("C.UTF-8 LANG=C.UTF-8", "C LANG=C"), false).length > 0);
    // 文件只有第一行
    assert.ok(headerProblems("#!/usr/bin/env bash\n", false).length > 0);
    // 错误信息指明是哪一行
    assert.match(headerProblems(without(EXPORT_LINE), false).join("\n"), /页眉第 2 行/);
  });

  test("页眉：豁免的只要前两行；不豁免的只有前两行不行", () => {
    const short = ["#!/usr/bin/env bash", SET_LINE, EXPORT_LINE, "echo hi", ""].join("\n");
    assert.deepEqual(headerProblems(short, true), []);
    assert.ok(headerProblems(short, false).length > 0);
    assert.ok(headerProblems(["#!/usr/bin/env bash", SET_LINE, "echo hi", ""].join("\n"), true).length > 0);
  });

  test("豁免名单：库必须在；submit-modules.sh 只在本地定型副本里可以缺席", () => {
    const all = ["automerge.sh", "integration-pr.sh", "submit-modules.sh"];
    assert.deepEqual(exemptListProblems(all, null), []);
    assert.deepEqual(exemptListProblems(all, "cloud"), []);
    assert.ok(exemptListProblems(["automerge.sh", "submit-modules.sh"], null).length > 0);
    assert.ok(exemptListProblems(["automerge.sh", "integration-pr.sh"], null).length > 0);
    assert.ok(exemptListProblems(["automerge.sh", "integration-pr.sh"], "cloud").length > 0);
    assert.deepEqual(exemptListProblems(["automerge.sh", "integration-pr.sh"], "local"), []);
    assert.ok(exemptListProblems(["automerge.sh", "submit-modules.sh"], "local").length > 0);
  });

  test("MSYS 变量：整体导出的要报，行内前缀、注释、变量名只出现在注释里的不报", () => {
    assert.equal(msysExportLines("export MSYS_NO_PATHCONV=1").length, 1);
    assert.equal(msysExportLines("  export MSYS2_ARG_CONV_EXCL='*'").length, 1);
    assert.equal(msysExportLines("export LC_ALL=C MSYS_NO_PATHCONV=1").length, 1);
    assert.equal(msysExportLines("MSYS_NO_PATHCONV=1 git show origin/main:README.md").length, 0);
    assert.equal(msysExportLines("# export MSYS_NO_PATHCONV=1").length, 0);
    assert.equal(msysExportLines("export FOO=1 # 不要 MSYS_NO_PATHCONV").length, 0);
    assert.equal(msysExportLines(EXPORT_LINE).length, 0);
    assert.equal(msysExportLines("a=1\nexport MSYS_NO_PATHCONV=1\nb=2").length, 1);
  });

  test("对象引用：认出 <提交>:<路径>，不误报别的参数", () => {
    // 要认出的
    assert.deepEqual(objectRefArgs("git show origin/main:README.md"), ["origin/main:README.md"]);
    assert.deepEqual(objectRefArgs('  git show "origin/main:docs/plan.md" >/dev/null'), ["origin/main:docs/plan.md"]);
    assert.deepEqual(objectRefArgs("git cat-file -p HEAD~1:src/app/[region]/page.tsx"), ["HEAD~1:src/app/[region]/page.tsx"]);
    assert.deepEqual(objectRefArgs('text=$(git -C "$dir" show main:docs/a.md)'), ["main:docs/a.md"]);
    assert.deepEqual(objectRefArgs("git fetch origin && git show origin/x:y"), ["origin/x:y"]);
    assert.deepEqual(objectRefArgs("MSYS_NO_PATHCONV=1 git show origin/main:README.md"), ["origin/main:README.md"]);
    // 不认的
    assert.deepEqual(objectRefArgs('node scripts/check-stage0.mjs --env-file "$source_env"'), []);
    assert.deepEqual(objectRefArgs("git rev-parse --show-toplevel"), []);
    assert.deepEqual(objectRefArgs("git rev-parse --show-prefix"), []);
    assert.deepEqual(objectRefArgs('git rev-parse --verify --quiet "$base^{commit}"'), []);
    assert.deepEqual(objectRefArgs("git show HEAD"), []);
    assert.deepEqual(objectRefArgs("git show --stat origin/main"), []);
    assert.deepEqual(objectRefArgs('git show "$ref:$path"'), []);
    assert.deepEqual(objectRefArgs("git show https://example.invalid/x:y"), []);
    assert.deepEqual(objectRefArgs("git show /usr/bin:/bin"), []);
    assert.deepEqual(objectRefArgs("# git show origin/main:README.md"), []);
    assert.deepEqual(objectRefArgs("echo show origin/main:README.md"), []);
    assert.deepEqual(objectRefArgs("git fetch origin main:refs/remotes/origin/main"), []);
  });

  test("对象引用：没带前缀的行要报，带了的不报", () => {
    assert.equal(objectRefViolations("echo ok\ngit show origin/main:README.md >/dev/null\n").length, 1);
    assert.match(objectRefViolations("echo ok\ngit show origin/main:README.md >/dev/null\n")[0], /第 2 行/);
    assert.equal(objectRefViolations("MSYS_NO_PATHCONV=1 git show origin/main:README.md >/dev/null\n").length, 0);
    assert.equal(objectRefViolations("x=$(MSYS_NO_PATHCONV=1 git cat-file -p HEAD:README.md)\n").length, 0);
    assert.equal(objectRefViolations("x=$(git cat-file -p HEAD:README.md)\n").length, 1);
    assert.equal(objectRefViolations("# git show origin/main:README.md\n").length, 0);
    // 两条命令在同一行：只要有一条没带前缀的对象引用，而整行没有前缀，就报
    assert.equal(objectRefViolations("git show a:b && git show c:d\n").length, 1);
  });
});

// ---------- 测试助手自检（shell-fixture.mjs；3.4 等后续测试依赖它们） ----------

describe("测试助手 shell-fixture", () => {
  function withEnv(changes, fn) {
    const saved = {};
    for (const [key, value] of Object.entries(changes)) {
      saved[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      return fn();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
  const sameDir = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

  test("templateRoot：默认由文件位置推出；环境变量必须是含 .ai/bin 的绝对路径", () => {
    const here = path.resolve(fileURLToPath(new URL("../../../", import.meta.url)));
    withEnv({ TEMPLATE_TEST_ROOT: undefined }, () => {
      assert.ok(sameDir(templateRoot(), here), templateRoot() + " 应等于 " + here);
      assert.ok(existsSync(path.join(templateRoot(), ".ai", "bin")));
    });
    withEnv({ TEMPLATE_TEST_ROOT: "relative/path" }, () => assert.throws(() => templateRoot(), /绝对路径/));
    withEnv({ TEMPLATE_TEST_ROOT: os.tmpdir() }, () => assert.throws(() => templateRoot(), /\.ai\/bin/));
    withEnv({ TEMPLATE_TEST_ROOT: here }, () => assert.ok(sameDir(templateRoot(), here)));
  });

  test("fixtureDir：建在 <git 根>/local/test-fixtures 下、前缀 pool-、互不相同；cleanup 只删自己建的", (t) => {
    const a = fixtureDir("self");
    const b = fixtureDir("self");
    t.after(() => { cleanup(a); cleanup(b); });
    assert.notEqual(a, b);
    const expectedParent = path.join(gitRoot(templateRoot()), "local", "test-fixtures");
    assert.ok(sameDir(path.dirname(a), expectedParent), a);
    assert.match(path.basename(a), /^pool-self-/);
    assert.ok(existsSync(a) && existsSync(b));
    cleanup(a);
    assert.ok(!existsSync(a));
    assert.ok(existsSync(b), "只删了指定的那个");
    cleanup(a); // 已删除的再清理是空操作

    const foreign = mkdtempSync(path.join(os.tmpdir(), "foreign-"));
    try {
      assert.throws(() => cleanup(foreign), /只删 fixtureDir 建过的目录/);
      assert.ok(existsSync(foreign), "别处的目录不能被删");
    } finally {
      rmSync(foreign, { recursive: true, force: true });
    }
    assert.throws(() => fixtureDir("a/b"), /标签/);
    assert.throws(() => fixtureDir(""), /标签/);
  });

  test("fixtureDir：TEMPLATE_TEST_FIXTURE_DIR 必须严格位于 <git 根>/local/ 之下", () => {
    const root = gitRoot(templateRoot());
    for (const bad of [os.tmpdir(), root, path.join(root, "local"), path.join(root, "local", "..", "x"), path.join(root, "x")]) {
      withEnv({ TEMPLATE_TEST_FIXTURE_DIR: bad }, () => assert.throws(() => fixtureDir("env"), /夹具目录必须位于/, bad));
    }
    const inside = path.join(root, "local", "test-fixtures", "self-env-" + process.pid);
    withEnv({ TEMPLATE_TEST_FIXTURE_DIR: inside }, () => {
      const dir = fixtureDir("env");
      try {
        assert.ok(sameDir(path.dirname(dir), inside));
      } finally {
        cleanup(dir);
        rmSync(inside, { recursive: true, force: true });
      }
    });
  });

  test("bashPath：不是 GNU bash 的命令得到 null", () => {
    const probe = (command) => {
      const code = `import(${JSON.stringify(new URL("./helpers/shell-fixture.mjs", import.meta.url).href)}).then((m) => console.log(JSON.stringify(m.bashPath())))`;
      const result = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, TEMPLATE_TEST_BASH: command } });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout.trim());
    };
    assert.equal(probe(path.join(os.tmpdir(), "no-such-bash-" + process.pid)), null);
    assert.equal(probe(process.execPath), null); // node --version 的输出不含 GNU bash
    if (!BASH_SKIP) assert.equal(probe(bashPath()), bashPath());
  });

  test("git：非 0 退出抛错并带标准错误；提交身份、签名、换行用固定值", (t) => {
    const dir = fixtureDir("git");
    t.after(() => cleanup(dir));
    assert.throws(() => git(dir, "rev-parse", "--verify", "no-such-ref"), /退出码/);
    const globalConfig = path.join(dir, "global.gitconfig");
    writeFileSync(globalConfig, "[user]\n\tname = other\n\temail = other@example.invalid\n[commit]\n\tgpgsign = true\n[core]\n\tautocrlf = true\n");
    withEnv({ GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" }, () => {
      git(dir, "init", "--quiet", "-b", "main");
      writeFileSync(path.join(dir, "a.txt"), "x\n");
      git(dir, "add", "a.txt");
      git(dir, "commit", "--quiet", "-m", "one");
      assert.equal(git(dir, "log", "-1", "--format=%an <%ae>").trim(), "test <test@example.invalid>");
      assert.equal(git(dir, "config", "--get", "core.autocrlf").trim(), "false");
    });
  });

  test("makeOrigin 与 cloneHome：夹具内容、含空格和中文的目录、autocrlf 关闭", (t) => {
    const dir = fixtureDir("origin");
    t.after(() => cleanup(dir));
    const { origin, seed } = makeOrigin(dir);
    assert.ok(existsSync(origin) && existsSync(seed));
    const heads = git(origin, "for-each-ref", "--format=%(refname:short)", "refs/heads").trim().split("\n").sort();
    assert.deepEqual(heads, ["integration", "main"]);
    const home = cloneHome(origin, path.join(dir, "主 副本"));
    assert.ok(sameDir(git(home, "rev-parse", "--show-toplevel").trim(), home));
    assert.equal(git(home, "config", "--local", "--get", "core.autocrlf").trim(), "false");
    assert.equal(readFileSync(path.join(home, ".gitignore"), "utf8"), "/local/\nnode_modules/\n.next/\n.env.local\n");
    assert.ok(existsSync(path.join(home, "README.md")) && existsSync(path.join(home, "docs", "README.md")));
    assert.equal(readFileSync(path.join(home, "src", "app", "[region]", "page.tsx"), "utf8"), "export default function Page() { return null }\n");
    const esc = readFileSync(path.join(home, "src", "esc.ts"), "utf8");
    assert.equal(esc, 'const s = "a\\nb"; // 中文注释\n');
    assert.ok(esc.includes("\\n") && esc.split("\n").length === 2, "文件里是字面的反斜杠加 n，不是换行");
    assert.ok(!readFileSync(path.join(home, "README.md")).includes(0x0d));
    // integration 比 main 多一个提交，且改了 README.md
    assert.equal(git(origin, "rev-list", "--count", "main..integration").trim(), "1");
    assert.equal(git(origin, "rev-list", "--count", "integration..main").trim(), "0");
    assert.equal(git(origin, "diff", "--name-only", "main", "integration").trim(), "README.md");
    assert.equal(git(origin, "symbolic-ref", "HEAD").trim(), "refs/heads/main");
    assert.equal(git(home, "branch", "--show-current").trim(), "main");
  });

  test("makeOrigin：integration 为假时没有 integration 分支", (t) => {
    const dir = fixtureDir("origin");
    t.after(() => cleanup(dir));
    const { origin } = makeOrigin(dir, { integration: false });
    assert.equal(git(origin, "for-each-ref", "--format=%(refname:short)", "refs/heads").trim(), "main");
  });

  describe("需要 bash 的助手", { skip: BASH_SKIP }, () => {
    test("runScript：返回退出码和输出；cwd、env、pathPrepend 生效，env 里 undefined 表示删除", (t) => {
      const dir = fixtureDir("run");
      t.after(() => cleanup(dir));
      const work = path.join(dir, "工作 目录");
      mkdirSync(path.join(work, "bin"), { recursive: true });
      writeFileSync(path.join(work, "bin", "hello-fixture"), "#!/usr/bin/env bash\necho from-bin\n");
      const script = path.join(work, "probe.sh");
      writeFileSync(script, ["#!/usr/bin/env bash", "echo \"cwd=$(basename \"$PWD\")\"", "echo \"foo=${FOO:-unset} bar=${BAR:-unset}\"",
        "hello-fixture", "echo err >&2", "exit \"${1:-0}\"", ""].join("\n"));
      const ok = runScript(script, [], { cwd: work, pathPrepend: path.join(work, "bin"), env: { FOO: "1", BAR: undefined } });
      assert.equal(ok.code, 0, ok.stderr);
      assert.deepEqual(ok.stdout.trim().split("\n"), ["cwd=工作 目录", "foo=1 bar=unset", "from-bin"]);
      assert.equal(ok.stderr.trim(), "err");
      assert.equal(runScript(script, ["7"], { cwd: work, pathPrepend: [path.join(work, "bin")] }).code, 7);
      // 没有 pathPrepend 就找不到命令（探针脚本不带 set -e，会继续跑完）
      const missing = runScript(script, [], { cwd: work });
      assert.ok(!missing.stdout.includes("from-bin"));
      assert.match(missing.stderr, /hello-fixture/);
    });

    test("fakeGh：只回答 pr list --head，记录调用，失败与未知调用按约定退出", (t) => {
      const dir = fixtureDir("gh");
      t.after(() => cleanup(dir));
      const gh = fakeGh(dir);
      const caller = path.join(dir, "call.sh");
      writeFileSync(caller, '#!/usr/bin/env bash\ngh "$@"\n');
      const call = (...args) => runScript(caller, args, { cwd: dir, pathPrepend: gh.bin });
      assert.deepEqual(gh.calls(), []);

      gh.setPr("module/shop", [["7", "OPEN", "false", "module/shop", "a".repeat(40)], "8\tOPEN\ttrue\tmodule/shop\t" + "b".repeat(40)]);
      const listed = call("pr", "list", "--state", "open", "--head", "module/shop", "--json", "number");
      assert.equal(listed.code, 0, listed.stderr);
      assert.equal(listed.stdout, `7\tOPEN\tfalse\tmodule/shop\t${"a".repeat(40)}\n8\tOPEN\ttrue\tmodule/shop\t${"b".repeat(40)}\n`);

      assert.deepEqual(call("pr", "list", "--head", "module/none"), { code: 0, stdout: "", stderr: "" });

      gh.failPr("module/shop");
      assert.equal(call("pr", "list", "--head", "module/shop").code, 1);
      gh.setPr("module/shop", ["9\tOPEN\tfalse\tmodule/shop\t" + "c".repeat(40)]);
      assert.equal(call("pr", "list", "--head", "module/shop").code, 0, "setPr 撤销 failPr");

      assert.equal(call("api", "repos/x/y").code, 3);
      assert.equal(call("pr", "view", "7").code, 3);
      assert.equal(call("pr", "list", "--state", "open").code, 3, "没有 --head 不回答");

      assert.equal(gh.calls().length, 7);
      assert.equal(gh.calls()[0], "pr list --state open --head module/shop --json number");
      assert.equal(gh.calls().at(-1), "pr list --state open");
      assert.throws(() => gh.setPr("../x", []), /分支名/);
    });
  });
});

test("手册写明：Git Bash 下以 / 开头的接口路径（如 vercel api）要在那一条命令前加 MSYS_NO_PATHCONV=1，gh api 不写开头的 /", () => {
  const manual = readFileSync(new URL("../../../docs/workflow-manual.md", import.meta.url), "utf8");
  assert.ok(manual.includes('MSYS_NO_PATHCONV=1 vercel api "/v10/projects"'));
  assert.ok(manual.includes("`gh api` 的接口路径不写开头的 `/`"));
});
