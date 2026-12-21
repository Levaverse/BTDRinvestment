// pool.sh sync-home 测试（M7B 8.2）：主副本只读、只快进地跟 GitHub 的正例与反例。
//
// 用真实的 bash 跑真实的 `.ai/bin/pool.sh sync-home`：夹具是 `<git 根>/local/test-fixtures/` 下的裸仓库 origin.git
// （默认没有 integration，用例按需推送）、目录名含空格和中文的主副本 `主 副本`（克隆自它）、种子克隆 seed（用来往远程推提交）、
// 假的 `gh`（只回答 `pr list`）。没有 GNU bash 时整组 skip；被测模板根见 helpers/shell-fixture.mjs 的 templateRoot()
// （TEMPLATE_TEST_ROOT 可指向副本，改坏自证用）。
//
// 夹具主副本就在本仓库的 local/ 里，而 pool.sh 拒绝"嵌套在别的仓库里"的克隆，所以每次运行都把 GIT_CEILING_DIRECTORIES
// 设成夹具目录的上一级（天花板必须是起点的真祖先）；真实使用时主副本旁边不是别的仓库，不需要这个变量。
// 假的 tier.mjs 放在主副本的 .github/scripts/ 下，并写进 .git/info/exclude，免得它算"未提交改动"。
// 报警用例一律核对：退出 1、原因在标准错误、local/sync-home.log 恰好多一行（UTC 时间、制表符、原因）、
// HEAD 与当前分支与本地分支表都没变、锁目录不残留。
// 覆盖检查（修复 1）单独一组：检查实际会经过的树（先检出的本地旧目标分支、再到 T）和文件与目录互换；假 git（放在 PATH 最前）模拟
// "检查之后才冒出来的被忽略文件"和"读不出状态"；去掉 --no-overwrite-ignore 的 pool.sh 副本作对照，证明没有这道保护 Git 会悄悄覆盖。
// 大小写别名（修复 2，用例名带 icase）：在不区分大小写的工作树（Windows NTFS、macOS）上，已跟踪的 CFG.local 和磁盘上的 cfg.local 是同一个文件，
// 覆盖检查不能把它当成"被忽略的挡路文件"（git check-ignore 按传入的拼写匹配索引，认不出别名）；真正没跟踪的被忽略文件仍要拦。
// 区分大小写的文件系统上没有别名，这一组用例 skip（不算通过）。
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import {
  bashPath, cleanup, cloneHome, fakeGh, fixtureDir, git, makeOrigin, runScript, templateRoot,
} from "./helpers/shell-fixture.mjs";

const POOL = path.join(templateRoot(), ".ai", "bin", "pool.sh");

const skipReason = () => (bashPath() ? false : "没有 GNU bash：在 Windows 上请从 Git Bash 启动测试，或用 TEMPLATE_TEST_BASH 指定 bash");
const ceilingFor = (worldDir) => path.dirname(worldDir);
const text = (r) => r.stdout + r.stderr;
const rev = (cwd, ref) => git(cwd, "rev-parse", ref).trim();
const slotDir = (w, n) => path.join(w.home, "local", "pool", String(n));
const lockDir = (w) => path.join(w.home, ".git", "pool.lock");
const logPath = (w) => path.join(w.home, "local", "sync-home.log");
const logLines = (w) => (existsSync(logPath(w)) ? readFileSync(logPath(w), "utf8").split("\n").filter((l) => l !== "") : []);
const LOG_LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\t[^\t]+$/;
const curBranch = (cwd) => {
  try { return git(cwd, "symbolic-ref", "-q", "--short", "HEAD").trim(); } catch { return ""; }
};
const rmFile = (file) => rmSync(file, { force: true });
const rmDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
const hasRef = (cwd, ref) => {
  try { git(cwd, "rev-parse", "--verify", "-q", ref); return true; } catch { return false; }
};

function newWorld(label, { integration = false } = {}) {
  const dir = fixtureDir(label);
  const { origin, seed } = makeOrigin(dir, { integration });
  const home = cloneHome(origin, path.join(dir, "主 副本"));
  const gh = fakeGh(path.join(dir, "fake"));
  return { dir, origin, seed, home, gh };
}

function withWorld(label, opts, fn) {
  const w = newWorld(label, opts);
  try { return fn(w); } finally { cleanup(w.dir); }
}

// 在 cwd（默认主副本根）运行 pool.sh（script 缺省是被测的那份；对照用例换成改过的副本；shim 是放在 PATH 最前的假 git 目录）。
function pool(w, args, { cwd = w.home, env = {}, script = POOL, shim = [] } = {}) {
  return runScript(script, args, {
    cwd,
    // 假 git 让每次调用多起一层 bash，机器忙时慢得多（并行的测试多时一条 sync-home 要几分钟），超时放宽
    timeout: shim.length > 0 ? 400000 : 300000,
    pathPrepend: [...shim, w.gh.bin],
    env: { GIT_CEILING_DIRECTORIES: ceilingFor(w.dir), GIT_TERMINAL_PROMPT: "0", CEZAR_WORKTREE_ENV_FILE: null, CEZAR_PROJECT_NAME: null, ...env },
  });
}
const sync = (w, args = [], opts) => pool(w, ["sync-home", ...args], opts);

// 往远程分支推一个提交（种子克隆里做）：from 缺省是该分支的远程头；分支还不存在时给 from（例如 origin/main）。
function pushCommit(w, branch, file, content, { from = `origin/${branch}`, force = false, addForce = false, message } = {}) {
  git(w.seed, "fetch", "--quiet", "origin");
  git(w.seed, "switch", "--quiet", "-C", branch, from);
  mkdirSync(path.dirname(path.join(w.seed, file)), { recursive: true });
  writeFileSync(path.join(w.seed, file), content, "utf8");
  git(w.seed, "add", ...(addForce ? ["-f"] : []), "--", file);
  git(w.seed, "commit", "--quiet", "-m", message ?? `seed: ${branch} ${file}`);
  git(w.seed, "push", "--quiet", ...(force ? ["--force"] : []), "origin", branch);
  const sha = rev(w.seed, "HEAD");
  git(w.seed, "switch", "--quiet", "main");
  return sha;
}
const integrationAhead = (w) => pushCommit(w, "integration", "integration.txt", "i1\n", { from: "origin/main" });

// 发布合并：种子把 integration 以 --no-ff 合进 main 并推送。
function releaseMerge(w) {
  git(w.seed, "fetch", "--quiet", "origin");
  git(w.seed, "switch", "--quiet", "-C", "main", "origin/main");
  git(w.seed, "merge", "--quiet", "--no-ff", "-m", "release: integration into main", "origin/integration");
  git(w.seed, "push", "--quiet", "origin", "main");
  return rev(w.seed, "HEAD");
}

// 往远程分支推一个提交：先删 remove 里的路径，再写 files 里的文件（addForce 用 add -f，写进被忽略的路径）；返回新提交号。
function pushChange(w, branch, { files = {}, remove = [], from = `origin/${branch}`, addForce = false } = {}) {
  git(w.seed, "fetch", "--quiet", "origin");
  git(w.seed, "switch", "--quiet", "-C", branch, from);
  for (const file of remove) git(w.seed, "rm", "--quiet", "-r", "--", file);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(w.seed, file)), { recursive: true });
    writeFileSync(path.join(w.seed, file), content, "utf8");
    git(w.seed, "add", ...(addForce ? ["-f"] : []), "--", file);
  }
  git(w.seed, "commit", "--quiet", "-m", `seed: ${branch} change`);
  git(w.seed, "push", "--quiet", "origin", branch);
  const sha = rev(w.seed, "HEAD");
  git(w.seed, "switch", "--quiet", "main");
  return sha;
}

// 假 git（放在 PATH 最前，找到后面真的 git 再交给它）：
//   before   遇到这个子命令时，先往主副本里悄悄放一个文件 file（内容 content），模拟"第 12 步检查之后才冒出来的被忽略文件"；
//   failOn   命令行里出现这个子命令就直接失败（退出 128），模拟读不出状态。
// 返回 { bin, env(opts)：要并进环境变量的设置, fired()：before 实际触发的次数 }。
function fakeGit(w) {
  const dir = path.join(w.dir, "fake-git");
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "git"), [
    "#!/usr/bin/env bash",
    'self=$(cd "$(dirname "$0")" && pwd)',
    "real=''",
    'IFS=: read -r -a dirs <<<"$PATH"',
    'for d in "${dirs[@]}"; do',
    '  [[ -n "$d" && "$d" != "$self" && ! "$d" -ef "$self" ]] || continue',
    '  if [[ -x "$d/git" || -x "$d/git.exe" ]]; then real="$d/git"; break; fi',
    "done",
    "[[ -n \"$real\" ]] || { echo 'fake git: 找不到真的 git' >&2; exit 98; }",
    'if [[ -n "${FAKE_GIT_FAIL_ON:-}" && " $* " == *" $FAKE_GIT_FAIL_ON "* ]]; then exit 128; fi',
    'if [[ -n "${FAKE_GIT_BEFORE:-}" && "${1:-}" == "$FAKE_GIT_BEFORE" ]]; then',
    '  mkdir -p -- "$(dirname -- "$FAKE_GIT_FILE")"',
    '  printf \'%s\' "$FAKE_GIT_CONTENT" > "$FAKE_GIT_FILE"',
    '  printf \'%s\\n\' "$FAKE_GIT_BEFORE" >> "$self/../fired.log"',
    "fi",
    'exec "$real" "$@"',
    "",
  ].join("\n"), "utf8");
  chmodSync(path.join(bin, "git"), 0o755);
  const firedLog = path.join(dir, "fired.log");
  return {
    bin,
    env: ({ before, file, content, failOn } = {}) => ({
      FAKE_GIT_BEFORE: before ?? null, FAKE_GIT_FILE: file ?? null, FAKE_GIT_CONTENT: content ?? null, FAKE_GIT_FAIL_ON: failOn ?? null,
    }),
    fired: () => (existsSync(firedLog) ? readFileSync(firedLog, "utf8").split("\n").filter((l) => l !== "").length : 0),
  };
}

// 对照用：把 pool.sh 里的 --no-overwrite-ignore 全部去掉的副本（放在夹具目录里），证明没有这道保护时 Git 会悄悄覆盖。
function poolWithoutGuard(w) {
  const original = readFileSync(POOL, "utf8");
  const calls = /^[^#\n]*git (?:switch|merge)[^\n]*--no-overwrite-ignore/gm;
  assert.equal((original.match(calls) ?? []).length, 3, "pool.sh 里 git switch（两处）和 git merge 各带一次 --no-overwrite-ignore");
  const stripped = original.replace(calls, (line) => line.replace(" --no-overwrite-ignore", ""));
  assert.equal((stripped.match(calls) ?? []).length, 0);
  const file = path.join(w.dir, "pool-unguarded.sh");
  writeFileSync(file, stripped, "utf8");
  return file;
}

function excludeLocally(w, pattern) {
  const file = path.join(w.home, ".git", "info", "exclude");
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, pattern + "\n", "utf8");
}
// 假 tier.mjs：kind 为 minimal 时是极简档，standard 时是两层档。
function fakeTier(w, kind) {
  const file = path.join(w.home, ".github", "scripts", "tier.mjs");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `export const readTier = () => '${kind}';\nexport const allowsDirectMain = (t) => t === 'minimal';\n`, "utf8");
  excludeLocally(w, ".github/scripts/tier.mjs");
  return file;
}

// 检出的快照：HEAD、当前分支、本地分支表、工作区状态。
function snap(w) {
  return {
    head: rev(w.home, "HEAD"),
    branch: curBranch(w.home),
    heads: git(w.home, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads").trim(),
    status: git(w.home, "status", "--porcelain").trim(),
  };
}
const remoteRefs = (w) => git(w.home, "ls-remote", "origin");

// 报警用例的统一核对。pattern 同时要出现在标准错误和日志新增的那一行里。
function expectAlarm(w, run, pattern) {
  const before = snap(w);
  const logBefore = logLines(w).length;
  const r = run();
  assert.equal(r.code, 1, text(r));
  assert.match(r.stderr, pattern, text(r));
  assert.deepEqual(snap(w), before, "报警时检出、分支、工作区都不能变");
  const lines = logLines(w);
  assert.equal(lines.length, logBefore + 1, "报警恰好往 local/sync-home.log 追加一行：" + lines.join("\n"));
  assert.match(lines.at(-1), LOG_LINE);
  assert.match(lines.at(-1), pattern);
  assert.ok(!existsSync(lockDir(w)), "锁目录不能残留");
  return r;
}

// 让主副本先落在 integration 上（远程 integration 已存在且领先 main）。
function homeOnIntegration(w) {
  integrationAhead(w);
  const r = sync(w);
  assert.equal(r.code, 0, text(r));
  assert.equal(curBranch(w.home), "integration");
}

const commitHome = (w, message = "local") => git(w.home, "commit", "--quiet", "--allow-empty", "-m", message);

describe("pool.sh sync-home：跟谁、怎么快进", { skip: skipReason() }, () => {
  test("没有 integration 时跟 main：已是最新；不推送、不写日志、不留锁", () => withWorld("sync-a", {}, (w) => {
    const remote = remoteRefs(w);
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.match(r.stdout, /主副本已是最新：main [0-9a-f]{8}/);
    assert.ok(r.stdout.includes(rev(w.home, "origin/main").slice(0, 8)));
    assert.equal(curBranch(w.home), "main");
    assert.equal(remoteRefs(w), remote, "不推送");
    assert.ok(!existsSync(logPath(w)), "没有报警就不写日志");
    assert.ok(!existsSync(lockDir(w)));
    assert.equal(git(w.home, "status", "--porcelain").trim(), "");
    const again = sync(w);
    assert.equal(again.code, 0, text(again));
    assert.match(again.stdout, /已是最新：main/);
    for (const call of w.gh.calls()) assert.ok(call.startsWith("pr list"), call);
  }));

  test("main 前进后快进：HEAD 等于 origin/main，输出旧到新", () => withWorld("sync-b", {}, (w) => {
    const old = rev(w.home, "HEAD");
    const tip = pushCommit(w, "main", "docs/new.md", "n\n");
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.equal(rev(w.home, "HEAD"), tip);
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
    assert.ok(r.stdout.includes(`主副本已快进：main ${old.slice(0, 8)} → ${tip.slice(0, 8)}`), r.stdout);
    assert.ok(existsSync(path.join(w.home, "docs", "new.md")));
  }));

  test("E2 之后切到 integration；本地没有就建一个跟踪远程的；之后在它上面快进；本地分支落后时也能追上", () => withWorld("sync-c", {}, (w) => {
    const first = integrationAhead(w);
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.equal(curBranch(w.home), "integration");
    assert.equal(rev(w.home, "HEAD"), first);
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/integration"));
    assert.equal(git(w.home, "rev-parse", "--abbrev-ref", "integration@{u}").trim(), "origin/integration");
    assert.match(r.stdout, /主副本已快进：integration [0-9a-f]{8} → [0-9a-f]{8}/);
    const second = pushCommit(w, "integration", "integration.txt", "i2\n");
    assert.equal(sync(w).code, 0);
    assert.equal(rev(w.home, "HEAD"), second);
    // 人在主副本里切回 main，本地 integration 留在旧位置；远程 integration 又前进：切过去并追上
    git(w.home, "switch", "--quiet", "main");
    const third = pushCommit(w, "integration", "integration.txt", "i3\n");
    const r3 = sync(w);
    assert.equal(r3.code, 0, text(r3));
    assert.equal(curBranch(w.home), "integration");
    assert.equal(rev(w.home, "HEAD"), third);
    assert.equal(rev(w.home, "integration"), third);
    assert.equal(logLines(w).length, 0);
  }));

  test("档位：极简档一直跟 main；两层档跟 integration；读不到档位按两层并注明", () => {
    withWorld("sync-d1", {}, (w) => {
      integrationAhead(w);
      fakeTier(w, "minimal");
      const r = sync(w);
      assert.equal(r.code, 0, text(r));
      assert.equal(curBranch(w.home), "main");
      assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
      assert.doesNotMatch(text(r), /读不到档位/);
    });
    withWorld("sync-d2", {}, (w) => {
      integrationAhead(w);
      fakeTier(w, "standard");
      const r = sync(w);
      assert.equal(r.code, 0, text(r));
      assert.equal(curBranch(w.home), "integration");
      assert.doesNotMatch(text(r), /读不到档位/);
    });
    withWorld("sync-d3", {}, (w) => {
      integrationAhead(w);
      const r = sync(w);
      assert.equal(r.code, 0, text(r));
      assert.equal(curBranch(w.home), "integration");
      assert.match(r.stdout, /读不到档位/);
    });
  });

  test("发布合并后切到 main（integration 已并入 origin/main）；--follow 另有各自的结果", () => withWorld("sync-e", {}, (w) => {
    homeOnIntegration(w);
    const merged = releaseMerge(w);
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.equal(curBranch(w.home), "main");
    assert.equal(rev(w.home, "HEAD"), merged);
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
    assert.equal(rev(w.home, "main"), merged);
    assert.match(r.stdout, /主副本已快进：main [0-9a-f]{8} → [0-9a-f]{8}/);
    assert.equal(logLines(w).length, 0);
  }));

  test("发布之后 integration 又前进：不是快进（发布合并提交不在 integration 里），报警分叉；现行行为，见交付报告", () => withWorld("sync-e2", {}, (w) => {
    homeOnIntegration(w);
    releaseMerge(w);
    assert.equal(sync(w).code, 0);
    assert.equal(curBranch(w.home), "main");
    pushCommit(w, "integration", "integration.txt", "i2\n");
    expectAlarm(w, () => sync(w), /分叉/);
    // 想看 integration 的人在池位里看；--follow main 照常可用
    assert.equal(sync(w, ["--follow", "main"]).code, 0);
  }));

  test("指定跟 main：integration 领先时 --follow main 留在 main；--follow integration 从 main 快进过去", () => withWorld("sync-f", {}, (w) => {
    integrationAhead(w);
    const r = sync(w, ["--follow", "main"]);
    assert.equal(r.code, 0, text(r));
    assert.equal(curBranch(w.home), "main");
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
    const r2 = sync(w, ["--follow", "integration"]);
    assert.equal(r2.code, 0, text(r2));
    assert.equal(curBranch(w.home), "integration");
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/integration"));
  }));

  test("--follow integration 而远程没有 integration：报警，主副本没动", () => withWorld("sync-f2", {}, (w) => {
    expectAlarm(w, () => sync(w, ["--follow", "integration"]), /远程 integration 不存在，主副本没动/);
  }));

  test("检出游离 HEAD 但提交已在远程：照常切到目标分支", () => withWorld("sync-g", {}, (w) => {
    git(w.home, "switch", "--quiet", "--detach");
    const tip = pushCommit(w, "main", "docs/new.md", "n\n");
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.equal(curBranch(w.home), "main");
    assert.equal(rev(w.home, "HEAD"), tip);
  }));

  test("上游已删：主副本在跟踪已被删除的远程分支的本地分支上、没有独有提交：照常切到目标分支", () => withWorld("sync-h", {}, (w) => {
    integrationAhead(w);
    git(w.seed, "push", "--quiet", "origin", "origin/integration:refs/heads/feature/z");
    git(w.home, "fetch", "--quiet", "origin");
    git(w.home, "switch", "--quiet", "-c", "feature/z", "--track", "origin/feature/z");
    git(w.seed, "push", "--quiet", "origin", "--delete", "feature/z");
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.equal(curBranch(w.home), "integration");
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/integration"));
    assert.ok(!hasRef(w.home, "refs/remotes/origin/feature/z"), "fetch --prune 清掉了远程引用");
    assert.equal(logLines(w).length, 0);
  }));

  test("本地的标签、分支叫 origin/main、origin/integration：目标仍按完整远程引用解析，不被简写带偏", () => {
    // 与一个不同于任何远程分支头的提交同名：Git 的简写规则会先匹配标签和本地分支
    const shadow = (w) => {
      const x = git(w.home, "commit-tree", "-m", "shadow", "HEAD^{tree}").trim();
      for (const name of ["origin/main", "origin/integration"]) {
        git(w.home, "tag", name, x);
        git(w.home, "branch", name, x);
      }
      return x;
    };
    withWorld("sync-shadow1", {}, (w) => {
      const tip = integrationAhead(w);
      const x = shadow(w);
      const r = sync(w);
      assert.equal(r.code, 0, text(r));
      assert.equal(curBranch(w.home), "integration");
      assert.equal(rev(w.home, "HEAD"), tip);
      assert.notEqual(rev(w.home, "HEAD"), x);
      // 简写被同名分支占了，--abbrev-ref 会写成 remotes/origin/integration，所以直接读配置
      assert.equal(git(w.home, "config", "branch.integration.remote").trim(), "origin");
      assert.equal(git(w.home, "config", "branch.integration.merge").trim(), "refs/heads/integration");
    });
    withWorld("sync-shadow2", {}, (w) => {
      const x = shadow(w);
      const tip = pushCommit(w, "main", "docs/new.md", "n\n");
      const r = sync(w);
      assert.equal(r.code, 0, text(r));
      assert.equal(curBranch(w.home), "main");
      assert.equal(rev(w.home, "HEAD"), tip);
      assert.notEqual(rev(w.home, "HEAD"), x);
    });
  });

  test("只用一个 gh 的 pr list：整个跟随过程不写 GitHub、不推送", () => withWorld("sync-i", {}, (w) => {
    integrationAhead(w);
    const remote = remoteRefs(w);
    assert.equal(sync(w).code, 0);
    assert.equal(remoteRefs(w), remote);
    for (const call of w.gh.calls()) assert.ok(/^pr list .*--head /.test(call), call);
  }));
});

describe("pool.sh sync-home：报警（不动检出）", { skip: skipReason() }, () => {
  test("未提交改动：已跟踪文件被改、暂存区、未跟踪的新文件都报警；被忽略的未跟踪文件不报警", () => withWorld("alarm-dirty", {}, (w) => {
    pushCommit(w, "main", "docs/new.md", "n\n");
    const readme = path.join(w.home, "README.md");
    writeFileSync(readme, "changed\n", "utf8");
    expectAlarm(w, () => sync(w), /未提交改动/);
    assert.equal(readFileSync(readme, "utf8"), "changed\n", "改动原样保留");
    assert.notEqual(rev(w.home, "HEAD"), rev(w.home, "origin/main"), "没有快进");
    git(w.home, "checkout", "--quiet", "--", "README.md");
    writeFileSync(path.join(w.home, "new.txt"), "x\n", "utf8");
    expectAlarm(w, () => sync(w), /未提交改动/);
    git(w.home, "add", "--", "new.txt");
    expectAlarm(w, () => sync(w), /未提交改动/);
    git(w.home, "reset", "--quiet");
    rmFile(path.join(w.home, "new.txt"));
    mkdirSync(path.join(w.home, "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(w.home, "node_modules", "x", "a.js"), "x\n", "utf8");
    const ok = sync(w);
    assert.equal(ok.code, 0, text(ok));
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
    assert.ok(existsSync(path.join(w.home, "node_modules", "x", "a.js")));
    assert.equal(logLines(w).length, 3);
  }));

  test("本地领先（有上游）：在 integration 上提交一次不推送 → 领先或分叉", () => withWorld("alarm-ahead", {}, (w) => {
    homeOnIntegration(w);
    commitHome(w);
    expectAlarm(w, () => sync(w), /领先或分叉/);
    expectAlarm(w, () => sync(w, ["--follow", "main"]), /领先或分叉/);
  }));

  test("本地独有提交（没有上游、游离 HEAD 上的独有提交）：领先或分叉，仍在原处", () => {
    withWorld("alarm-tmp", {}, (w) => {
      git(w.home, "switch", "--quiet", "-c", "tmp");
      commitHome(w, "x");
      expectAlarm(w, () => sync(w), /领先或分叉/);
      assert.equal(curBranch(w.home), "tmp");
    });
    withWorld("alarm-detached", {}, (w) => {
      git(w.home, "switch", "--quiet", "--detach");
      commitHome(w, "x");
      expectAlarm(w, () => sync(w), /领先或分叉/);
      assert.equal(curBranch(w.home), "");
    });
  });

  test("远程 integration 被删：主副本正在 integration 上 → 不要强制同步；只有跟着它时才报警", () => {
    withWorld("alarm-deleted", {}, (w) => {
      homeOnIntegration(w);
      git(w.seed, "push", "--quiet", "origin", "--delete", "integration");
      expectAlarm(w, () => sync(w), /不要强制同步/);
      assert.equal(curBranch(w.home), "integration");
      expectAlarm(w, () => sync(w, ["--follow", "main"]), /不要强制同步/);
    });
    withWorld("alarm-deleted-main", {}, (w) => {
      integrationAhead(w);
      git(w.home, "fetch", "--quiet", "origin");
      git(w.seed, "push", "--quiet", "origin", "--delete", "integration");
      const r = sync(w);
      assert.equal(r.code, 0, text(r));
      assert.equal(curBranch(w.home), "main");
      assert.match(r.stdout, /已是最新：main/);
    });
  });

  test("远程被重建：integration 被强推成与主副本没有共同新提交的历史 → 分叉", () => {
    withWorld("alarm-rebuilt", {}, (w) => {
      homeOnIntegration(w);
      pushCommit(w, "integration", "rebuilt.txt", "r\n", { from: "origin/main", force: true });
      expectAlarm(w, () => sync(w), /分叉/);
      assert.equal(curBranch(w.home), "integration");
    });
    withWorld("alarm-rebuilt-local", {}, (w) => {
      homeOnIntegration(w);
      git(w.home, "switch", "--quiet", "main");
      pushCommit(w, "integration", "rebuilt.txt", "r\n", { from: "origin/main", force: true });
      expectAlarm(w, () => sync(w), /本地 integration 或当前检出与远程分叉，没动/);
      assert.equal(curBranch(w.home), "main");
    });
  });

  test("本地 main 有独有提交而当前在别的分支上：不切、不快进", () => withWorld("alarm-localmain", {}, (w) => {
    git(w.home, "switch", "--quiet", "-c", "feature/q");
    git(w.home, "switch", "--quiet", "main");
    commitHome(w, "local main only");
    git(w.home, "switch", "--quiet", "feature/q");
    pushCommit(w, "main", "docs/new.md", "n\n");
    expectAlarm(w, () => sync(w), /本地 main 或当前检出与远程分叉，没动/);
    assert.equal(curBranch(w.home), "feature/q");
  }));

  test("进行中的合并（真冲突）：MERGE_HEAD 存在 → 报警，现场原样保留", () => withWorld("alarm-merge", {}, (w) => {
    git(w.home, "switch", "--quiet", "-c", "side");
    writeFileSync(path.join(w.home, "README.md"), "side\n", "utf8");
    git(w.home, "commit", "--quiet", "-am", "side");
    git(w.home, "switch", "--quiet", "main");
    writeFileSync(path.join(w.home, "README.md"), "main\n", "utf8");
    git(w.home, "commit", "--quiet", "-am", "main");
    assert.throws(() => git(w.home, "merge", "--quiet", "side"), /退出码 1/);
    const mergeHead = git(w.home, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD").trim();
    assert.ok(existsSync(mergeHead));
    pushCommit(w, "main", "docs/new.md", "n\n");
    expectAlarm(w, () => sync(w), /进行中的合并/);
    assert.ok(existsSync(mergeHead), "不替人中止合并");
    assert.match(readFileSync(path.join(w.home, "README.md"), "utf8"), /<<<<<<</);
  }));

  test("进行中的摘樱桃、回退、变基（两种目录）：各自报警", () => withWorld("alarm-ops", {}, (w) => {
    pushCommit(w, "main", "docs/new.md", "n\n");
    for (const [name, kind] of [["CHERRY_PICK_HEAD", "file"], ["REVERT_HEAD", "file"], ["rebase-merge", "dir"], ["rebase-apply", "dir"]]) {
      const marker = git(w.home, "rev-parse", "--path-format=absolute", "--git-path", name).trim();
      if (kind === "dir") mkdirSync(marker, { recursive: true });
      else writeFileSync(marker, rev(w.home, "HEAD") + "\n", "utf8");
      expectAlarm(w, () => sync(w), /进行中的合并或变基/);
      rmDir(marker);
    }
    assert.equal(sync(w).code, 0);
  }));

  test("覆盖被忽略的文件：远程新增的文件在本地磁盘上已有同名的被忽略文件 → 报警，文件原样；磁盘上没有则不拦", () => {
    withWorld("alarm-overwrite", {}, (w) => {
      pushCommit(w, "main", "local-notes.txt", "remote\n");
      excludeLocally(w, "local-notes.txt");
      writeFileSync(path.join(w.home, "local-notes.txt"), "mine\n", "utf8");
      expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 local-notes\.txt，先挪走，没动/);
      assert.equal(readFileSync(path.join(w.home, "local-notes.txt"), "utf8"), "mine\n");
      rmFile(path.join(w.home, "local-notes.txt"));
      assert.equal(sync(w).code, 0);
      assert.equal(readFileSync(path.join(w.home, "local-notes.txt"), "utf8"), "remote\n");
    });
    withWorld("alarm-overwrite-dir", {}, (w) => {
      // 被忽略的目录里有同名文件（远程用 -f 加进去的）
      pushCommit(w, "main", "node_modules/pkg/index.js", "remote\n", { addForce: true });
      mkdirSync(path.join(w.home, "node_modules", "pkg"), { recursive: true });
      writeFileSync(path.join(w.home, "node_modules", "pkg", "index.js"), "mine\n", "utf8");
      expectAlarm(w, () => sync(w), /覆盖本地被忽略的文件 node_modules\/pkg\/index\.js/);
      assert.equal(readFileSync(path.join(w.home, "node_modules", "pkg", "index.js"), "utf8"), "mine\n");
    });
    withWorld("alarm-overwrite-rename", {}, (w) => {
      // 远程把已有文件改名成本地被忽略文件的名字：新路径照样要拦（不能被改名检测漏掉）
      git(w.seed, "mv", "README.md", "local-notes.txt");
      git(w.seed, "commit", "--quiet", "-m", "seed: rename");
      git(w.seed, "push", "--quiet", "origin", "main");
      excludeLocally(w, "local-notes.txt");
      writeFileSync(path.join(w.home, "local-notes.txt"), "mine\n", "utf8");
      expectAlarm(w, () => sync(w), /覆盖本地被忽略的文件 local-notes\.txt/);
    });
    withWorld("alarm-overwrite-none", {}, (w) => {
      // 本地有被忽略的文件，但远程新增的是别的文件：不拦
      pushCommit(w, "main", "docs/new.md", "n\n");
      excludeLocally(w, "local-notes.txt");
      writeFileSync(path.join(w.home, "local-notes.txt"), "mine\n", "utf8");
      const r = sync(w);
      assert.equal(r.code, 0, text(r));
      assert.equal(readFileSync(path.join(w.home, "local-notes.txt"), "utf8"), "mine\n");
    });
  });

  test("覆盖检查只列前 5 个", () => withWorld("alarm-overwrite-five", {}, (w) => {
    git(w.seed, "fetch", "--quiet", "origin");
    for (let i = 1; i <= 7; i += 1) writeFileSync(path.join(w.seed, `n${i}.txt`), "r\n", "utf8");
    git(w.seed, "add", "--", ...[1, 2, 3, 4, 5, 6, 7].map((i) => `n${i}.txt`));
    git(w.seed, "commit", "--quiet", "-m", "seed: seven");
    git(w.seed, "push", "--quiet", "origin", "main");
    excludeLocally(w, "n*.txt");
    for (let i = 1; i <= 7; i += 1) writeFileSync(path.join(w.home, `n${i}.txt`), "mine\n", "utf8");
    const r = expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 n1\.txt、n2\.txt、n3\.txt、n4\.txt、n5\.txt，先挪走/);
    assert.doesNotMatch(r.stderr, /n6\.txt/);
  }));

  test("取不到远程：origin 不可达 → 报警，主副本没动", () => withWorld("alarm-remote", {}, (w) => {
    renameSync(w.origin, w.origin + ".moved");
    expectAlarm(w, () => sync(w), /取不到远程（联网或凭据），主副本没动/);
  }));

  test("池位占着目标分支：切不到 integration，仍在 main", () => withWorld("alarm-slot", {}, (w) => {
    integrationAhead(w);
    git(w.home, "fetch", "--quiet", "origin");
    git(w.home, "worktree", "add", "--quiet", path.join(w.home, "local", "pool", "2"), "integration");
    expectAlarm(w, () => sync(w), /切不到 integration（有池位检出了它？池位不能检出 main、integration），没动/);
    assert.equal(curBranch(w.home), "main");
    assert.ok(existsSync(slotDir(w, 2)));
  }));
});

// 主副本的本地 main 追到远程 main（先推 first 再 pull，作"旧 main"留着）；远程 main 再推 second，integration 与它同位；主副本检出 integration。
// 之后当前检出（integration）和远程 main 一样新，本地旧 main 落在 second 之前；自动判断选 main（integration 已并入 main），
// 所以 sync-home 要先切到旧 main、再快进到远程 main——检查不能只比较当前检出和远程 main。
function homeWithOldMain(w, first, second) {
  const m1 = pushChange(w, "main", first);
  git(w.home, "pull", "--quiet", "--ff-only");
  assert.equal(rev(w.home, "main"), m1);
  const m2 = pushChange(w, "main", second);
  git(w.seed, "push", "--quiet", "origin", "main:refs/heads/integration");
  git(w.home, "fetch", "--quiet", "origin");
  git(w.home, "switch", "--quiet", "-c", "integration", "--track", "origin/integration");
  assert.equal(rev(w.home, "HEAD"), m2);
  assert.equal(rev(w.home, "main"), m1, "本地旧 main 留在 first 上");
  return { m1, m2 };
}

describe("pool.sh sync-home：覆盖检查看实际会经过的树（M7B 8.2 修复 1）", { skip: skipReason() }, () => {
  test("途经旧树：本地旧 main 还跟踪 .env.local，当前检出和远程 main 都已移除，磁盘上有被忽略的 .env.local → 报警不动，文件内容、HEAD、分支都在", () => withWorld("tree-env", {}, (w) => {
    const { m1 } = homeWithOldMain(w, { files: { ".env.local": "tracked\n" }, addForce: true }, { remove: [".env.local"] });
    const envFile = path.join(w.home, ".env.local");
    assert.ok(!existsSync(envFile), "切到 integration 时被跟踪的 .env.local 已随旧树删掉");
    writeFileSync(envFile, "mine\n", "utf8");
    assert.equal(git(w.home, "status", "--porcelain").trim(), "", "被忽略的文件不算未提交改动");
    const head = rev(w.home, "HEAD");
    expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 \.env\.local，先挪走，没动/);
    assert.equal(readFileSync(envFile, "utf8"), "mine\n");
    assert.equal(rev(w.home, "HEAD"), head);
    assert.equal(curBranch(w.home), "integration");
    assert.equal(rev(w.home, "main"), m1, "旧 main 没被动");
    // 挪走之后照常：切到 main 并快进，被跟踪的 .env.local 随远程的删除消失
    rmFile(envFile);
    const ok = sync(w);
    assert.equal(ok.code, 0, text(ok));
    assert.equal(curBranch(w.home), "main");
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
    assert.ok(!existsSync(envFile));
  }));

  test("途经旧树里文件变目录、目录变文件：旧 main 的 cfg 是文件而当前检出的 cfg 是目录，目录里有被忽略的文件 → 报警，目录里的文件原样", () => withWorld("tree-dir", {}, (w) => {
    homeWithOldMain(w, { files: { cfg: "f\n" } }, { remove: ["cfg"], files: { "cfg/app.json": "{}\n" } });
    excludeLocally(w, "*.loc");
    const secret = path.join(w.home, "cfg", "secret.loc");
    writeFileSync(secret, "mine\n", "utf8");
    expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 cfg\/secret\.loc，先挪走，没动/);
    assert.equal(readFileSync(secret, "utf8"), "mine\n");
    assert.ok(existsSync(path.join(w.home, "cfg", "app.json")));
    assert.equal(curBranch(w.home), "integration");
    rmFile(secret);
    const ok = sync(w);
    assert.equal(ok.code, 0, text(ok));
    assert.equal(curBranch(w.home), "main");
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
  }));

  test("途经旧树里目录变文件的另一个方向：旧 main 的 cfg 是目录而当前检出没有 cfg，磁盘上有被忽略的文件 cfg → 报警，文件原样", () => withWorld("tree-file", {}, (w) => {
    homeWithOldMain(w, { files: { "cfg/app.json": "{}\n" } }, { remove: ["cfg/app.json"] });
    excludeLocally(w, "/cfg");
    const cfg = path.join(w.home, "cfg");
    writeFileSync(cfg, "mine\n", "utf8");
    expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 cfg，先挪走，没动/);
    assert.equal(readFileSync(cfg, "utf8"), "mine\n");
    assert.equal(curBranch(w.home), "integration");
    rmFile(cfg);
    const ok = sync(w);
    assert.equal(ok.code, 0, text(ok));
    assert.equal(curBranch(w.home), "main");
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
    assert.ok(!existsSync(cfg), "远程 main 已删掉 cfg/app.json，目录跟着没了");
  }));

  test("不用切换、只快进时的文件与目录互换：目录变文件（目录里有被忽略的文件）、文件变目录（同名被忽略的文件）都报警，原样保留", () => {
    withWorld("ff-dir", {}, (w) => {
      pushChange(w, "main", { files: { "cfg/app.json": "{}\n" } });
      git(w.home, "pull", "--quiet", "--ff-only");
      excludeLocally(w, "*.loc");
      const secret = path.join(w.home, "cfg", "secret.loc");
      writeFileSync(secret, "mine\n", "utf8");
      pushChange(w, "main", { remove: ["cfg"], files: { cfg: "f\n" } });
      expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 cfg\/secret\.loc，先挪走，没动/);
      assert.equal(readFileSync(secret, "utf8"), "mine\n");
      assert.ok(existsSync(path.join(w.home, "cfg", "app.json")));
      rmFile(secret);
      const ok = sync(w);
      assert.equal(ok.code, 0, text(ok));
      assert.ok(statSync(path.join(w.home, "cfg")).isFile());
    });
    withWorld("ff-file", {}, (w) => {
      excludeLocally(w, "/cfg");
      const cfg = path.join(w.home, "cfg");
      writeFileSync(cfg, "mine\n", "utf8");
      pushChange(w, "main", { files: { "cfg/app.json": "{}\n" } });
      expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 cfg，先挪走，没动/);
      assert.equal(readFileSync(cfg, "utf8"), "mine\n");
      assert.ok(statSync(cfg).isFile());
      rmFile(cfg);
      const ok = sync(w);
      assert.equal(ok.code, 0, text(ok));
      assert.ok(existsSync(path.join(w.home, "cfg", "app.json")));
    });
  });

  test("不误拦：上游把已跟踪的文件换成目录、已跟踪的目录换成文件，磁盘上没有被忽略的东西 → 照常快进，不写日志", () => {
    withWorld("swap-file-dir", {}, (w) => {
      pushChange(w, "main", { files: { cfg: "f\n" } });
      git(w.home, "pull", "--quiet", "--ff-only");
      pushChange(w, "main", { remove: ["cfg"], files: { "cfg/app.json": "{}\n" } });
      mkdirSync(path.join(w.home, "node_modules", "x"), { recursive: true });
      writeFileSync(path.join(w.home, "node_modules", "x", "a.js"), "x\n", "utf8");
      const r = sync(w);
      assert.equal(r.code, 0, text(r));
      assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
      assert.ok(existsSync(path.join(w.home, "cfg", "app.json")));
      assert.ok(!existsSync(logPath(w)));
    });
    withWorld("swap-dir-file", {}, (w) => {
      pushChange(w, "main", { files: { "cfg/app.json": "{}\n" } });
      git(w.home, "pull", "--quiet", "--ff-only");
      pushChange(w, "main", { remove: ["cfg"], files: { cfg: "f\n" } });
      const r = sync(w);
      assert.equal(r.code, 0, text(r));
      assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
      assert.ok(statSync(path.join(w.home, "cfg")).isFile());
      assert.ok(!existsSync(logPath(w)));
    });
  });

  test("读不出状态时宁可多拦：查目录里被忽略的文件的 git ls-files、查上级是否被忽略的 git check-ignore 失败 → 报警不动；同一现场不失败就照常通过", () => {
    withWorld("fail-ls", {}, (w) => {
      pushChange(w, "main", { files: { "cfg/app.json": "{}\n" } });
      git(w.home, "pull", "--quiet", "--ff-only");
      pushChange(w, "main", { remove: ["cfg"], files: { cfg: "f\n" } });
      const fg = fakeGit(w);
      expectAlarm(w, () => sync(w, [], { shim: [fg.bin], env: fg.env({ failOn: "ls-files" }) }), /快进会覆盖本地被忽略的文件 cfg，先挪走，没动/);
      const ok = sync(w, [], { shim: [fg.bin], env: fg.env() });
      assert.equal(ok.code, 0, text(ok));
    });
    withWorld("fail-check-ignore", {}, (w) => {
      pushChange(w, "main", { files: { cfg: "f\n" } });
      git(w.home, "pull", "--quiet", "--ff-only");
      pushChange(w, "main", { remove: ["cfg"], files: { "cfg/app.json": "{}\n" } });
      const fg = fakeGit(w);
      expectAlarm(w, () => sync(w, [], { shim: [fg.bin], env: fg.env({ failOn: "check-ignore" }) }), /快进会覆盖本地被忽略的文件 cfg，先挪走，没动/);
      const ok = sync(w, [], { shim: [fg.bin], env: fg.env() });
      assert.equal(ok.code, 0, text(ok));
    });
  });

  test("最后一道保护：检查之后才冒出来的被忽略文件，切换（新建跟踪分支）带 --no-overwrite-ignore，Git 中止、文件不动；对照：去掉保护的副本会悄悄覆盖", () => withWorld("race-switch", {}, (w) => {
    integrationAhead(w);
    excludeLocally(w, "integration.txt");
    const file = path.join(w.home, "integration.txt");
    const fg = fakeGit(w);
    const env = fg.env({ before: "switch", file: "integration.txt", content: "late\n" });
    const r = expectAlarm(w, () => sync(w, [], { shim: [fg.bin], env }), /切不到 integration/);
    assert.equal(fg.fired(), 1, "假 git 在 switch 之前放过一次文件");
    assert.equal(readFileSync(file, "utf8"), "late\n");
    assert.equal(curBranch(w.home), "main");
    assert.ok(!hasRef(w.home, "refs/heads/integration"), "切换失败不留下新分支");
    assert.match(r.stderr, /integration\.txt/, "git 自己的提示也在标准错误里");
    rmFile(file);
    const ctl = sync(w, [], { script: poolWithoutGuard(w), shim: [fg.bin], env });
    assert.equal(ctl.code, 0, text(ctl));
    assert.equal(fg.fired(), 2);
    assert.equal(readFileSync(file, "utf8"), "i1\n", "没有保护时 Git 把本地文件悄悄换成了远程的内容");
  }));

  test("最后一道保护：切换到已有的本地分支（它的旧树带着这个路径）同样带 --no-overwrite-ignore；对照：去掉保护的副本会悄悄覆盖", () => withWorld("race-switch-existing", {}, (w) => {
    integrationAhead(w);
    git(w.home, "fetch", "--quiet", "origin");
    git(w.home, "branch", "--quiet", "integration", "origin/integration");
    pushChange(w, "integration", { files: { "integration.txt": "i2\n" } });
    excludeLocally(w, "integration.txt");
    const file = path.join(w.home, "integration.txt");
    const fg = fakeGit(w);
    const env = fg.env({ before: "switch", file: "integration.txt", content: "late\n" });
    const old = rev(w.home, "integration");
    const r = expectAlarm(w, () => sync(w, [], { shim: [fg.bin], env }), /切不到 integration/);
    assert.equal(fg.fired(), 1);
    assert.equal(readFileSync(file, "utf8"), "late\n");
    assert.equal(curBranch(w.home), "main");
    assert.equal(rev(w.home, "integration"), old, "本地 integration 没被动");
    assert.match(r.stderr, /integration\.txt/);
    rmFile(file);
    const ctl = sync(w, [], { script: poolWithoutGuard(w), shim: [fg.bin], env });
    assert.equal(ctl.code, 0, text(ctl));
    assert.equal(readFileSync(file, "utf8"), "i2\n", "没有保护时先被旧树、再被远程的内容悄悄覆盖");
  }));

  test("最后一道保护：检查之后才冒出来的被忽略文件，快进带 --no-overwrite-ignore，Git 中止、HEAD 不动；对照：去掉保护的副本会悄悄覆盖", () => withWorld("race-merge", {}, (w) => {
    pushChange(w, "main", { files: { "late.txt": "remote\n" } });
    excludeLocally(w, "late.txt");
    const file = path.join(w.home, "late.txt");
    const fg = fakeGit(w);
    const env = fg.env({ before: "merge", file: "late.txt", content: "late\n" });
    const head = rev(w.home, "HEAD");
    const r = expectAlarm(w, () => sync(w, [], { shim: [fg.bin], env }), /快进到 [0-9a-f]{8} 失败/);
    assert.equal(fg.fired(), 1);
    assert.equal(rev(w.home, "HEAD"), head);
    assert.equal(readFileSync(file, "utf8"), "late\n");
    assert.match(r.stderr, /late\.txt/);
    rmFile(file);
    const ctl = sync(w, [], { script: poolWithoutGuard(w), shim: [fg.bin], env });
    assert.equal(ctl.code, 0, text(ctl));
    assert.equal(fg.fired(), 2);
    assert.equal(readFileSync(file, "utf8"), "remote\n", "没有保护时 Git 把本地文件悄悄换成了远程的内容");
  }));
});

// 工作树所在的文件系统是否不区分大小写（Windows 的 NTFS、macOS 默认）：Git 克隆时探测、记在 core.ignorecase，这里再用磁盘上的真别名核对一次。
// 区分大小写的文件系统上 CFG.local 和 cfg.local 是两个文件，没有"别名"可测，用例 skip（在 Linux 上这一组整体跳过，不算通过）。
function caseInsensitiveHome(w) {
  const probe = path.join(w.home, "Case-Probe.tmp");
  writeFileSync(probe, "x\n", "utf8");
  try {
    return existsSync(path.join(w.home, "case-probe.tmp")) && git(w.home, "config", "--bool", "core.ignorecase").trim() === "true";
  } catch {
    return false;
  } finally {
    rmFile(probe);
  }
}
function withIcaseWorld(t, label, fn) {
  return withWorld(label, {}, (w) => {
    if (!caseInsensitiveHome(w)) {
      t.skip("工作树所在的文件系统区分大小写（或 core.ignorecase 不是 true）：没有大小写别名可测");
      return undefined;
    }
    return fn(w);
  });
}
const ignoredBy = (cwd, file) => {
  try { git(cwd, "check-ignore", "-q", "--", file); return true; } catch { return false; }
};

describe("pool.sh sync-home：不区分大小写的工作树上的覆盖检查（M7B 8.2 修复 2，icase）", { skip: skipReason() }, () => {
  test("icase：已跟踪的上级文件的大小写别名不算挡路的被忽略文件：当前提交跟踪 CFG.local，目标树换成 cfg.local/app.json → 照常快进，不写日志", (t) => withIcaseWorld(t, "icase-parent", (w) => {
    pushChange(w, "main", { files: { "CFG.local": "f\n" } });
    git(w.home, "pull", "--quiet", "--ff-only");
    excludeLocally(w, "*.local");
    assert.equal(git(w.home, "status", "--porcelain").trim(), "", "已跟踪的文件干净，被忽略规则不影响它");
    assert.ok(existsSync(path.join(w.home, "cfg.local")), "NTFS 上 cfg.local 就是磁盘上的 CFG.local");
    assert.ok(ignoredBy(w.home, "cfg.local"), "git check-ignore 按传入的拼写匹配索引，把别名当成未跟踪再命中 *.local（这是误拦的根因）");
    assert.ok(!ignoredBy(w.home, "CFG.local"), "原拼写已跟踪，不算被忽略");
    pushChange(w, "main", { remove: ["CFG.local"], files: { "cfg.local/app.json": "{}\n" } });
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
    assert.equal(readFileSync(path.join(w.home, "cfg.local", "app.json"), "utf8"), "{}\n");
    assert.ok(statSync(path.join(w.home, "cfg.local")).isDirectory());
    assert.ok(!existsSync(logPath(w)), "没有报警，不写日志");
    assert.ok(!existsSync(lockDir(w)));
  }));

  test("icase：已跟踪的文件只改大小写（CFG.local → cfg.local）：新增的同名路径是已跟踪文件的别名，不算挡路", (t) => withIcaseWorld(t, "icase-rename", (w) => {
    pushChange(w, "main", { files: { "CFG.local": "f\n" } });
    git(w.home, "pull", "--quiet", "--ff-only");
    excludeLocally(w, "*.local");
    pushChange(w, "main", { remove: ["CFG.local"], files: { "cfg.local": "g\n" } });
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
    assert.equal(readFileSync(path.join(w.home, "cfg.local"), "utf8"), "g\n");
    assert.deepEqual(git(w.home, "ls-files", "--", ":(icase,literal)cfg.local").trim().split("\n"), ["cfg.local"], "索引里是新拼写");
    assert.ok(!existsSync(logPath(w)));
  }));

  test("icase：反例——真正被忽略的挡路文件（没有跟踪）用别的大小写拼写出现，仍然报警并原样保留：上级是文件、同名是文件各一例", (t) => {
    withIcaseWorld(t, "icase-real-parent", (w) => {
      excludeLocally(w, "*.local");
      const mine = path.join(w.home, "cfg.local");
      writeFileSync(mine, "mine\n", "utf8");
      assert.equal(git(w.home, "status", "--porcelain").trim(), "", "被忽略的未跟踪文件不算未提交改动");
      pushChange(w, "main", { files: { "CFG.local/app.json": "{}\n" } });
      expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 CFG\.local，先挪走，没动/);
      assert.equal(readFileSync(mine, "utf8"), "mine\n");
      rmFile(mine);
      const ok = sync(w);
      assert.equal(ok.code, 0, text(ok));
      assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
    });
    withIcaseWorld(t, "icase-real-same", (w) => {
      excludeLocally(w, "*.local");
      const mine = path.join(w.home, "cfg.local");
      writeFileSync(mine, "mine\n", "utf8");
      pushChange(w, "main", { files: { "CFG.local": "remote\n" } });
      expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 CFG\.local，先挪走，没动/);
      assert.equal(readFileSync(mine, "utf8"), "mine\n");
      rmFile(mine);
      const ok = sync(w);
      assert.equal(ok.code, 0, text(ok));
      assert.equal(readFileSync(path.join(w.home, "CFG.local"), "utf8"), "remote\n");
    });
  });

  test("icase：目录变文件时目录名的大小写不同：磁盘上的目录叫 Cfg、新增路径写成 cfg，目录里被忽略的文件照样挡路", (t) => withIcaseWorld(t, "icase-dir", (w) => {
    pushChange(w, "main", { files: { "Cfg/app.json": "{}\n" } });
    git(w.home, "pull", "--quiet", "--ff-only");
    excludeLocally(w, "*.loc");
    const secret = path.join(w.home, "Cfg", "secret.loc");
    writeFileSync(secret, "mine\n", "utf8");
    pushChange(w, "main", { remove: ["Cfg"], files: { cfg: "f\n" } });
    expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 Cfg\/secret\.loc，先挪走，没动/);
    assert.equal(readFileSync(secret, "utf8"), "mine\n");
    assert.ok(existsSync(path.join(w.home, "Cfg", "app.json")));
    rmFile(secret);
    const ok = sync(w);
    assert.equal(ok.code, 0, text(ok));
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
    assert.ok(statSync(path.join(w.home, "cfg")).isFile());
  }));

  test("icase：反例——core.ignorecase 不是 true 时别名不算已跟踪（区分大小写的语义），宁可多拦；改回 true 就通过", (t) => withIcaseWorld(t, "icase-config", (w) => {
    pushChange(w, "main", { files: { "CFG.local": "f\n" } });
    git(w.home, "pull", "--quiet", "--ff-only");
    excludeLocally(w, "*.local");
    pushChange(w, "main", { remove: ["CFG.local"], files: { "cfg.local/app.json": "{}\n" } });
    git(w.home, "config", "core.ignorecase", "false");
    expectAlarm(w, () => sync(w), /快进会覆盖本地被忽略的文件 cfg\.local，先挪走，没动/);
    assert.equal(readFileSync(path.join(w.home, "CFG.local"), "utf8"), "f\n");
    git(w.home, "config", "core.ignorecase", "true");
    const ok = sync(w);
    assert.equal(ok.code, 0, text(ok));
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/main"));
  }));
});

describe("pool.sh sync-home：脚本变化、池位、位置与参数", { skip: skipReason() }, () => {
  test("快进会改脚本：输出与日志都列出文件和看差异的命令，仍然快进、退出 0", () => withWorld("scripts", {}, (w) => {
    const old = rev(w.home, "HEAD");
    pushCommit(w, "integration", ".ai/bin/pool.sh", "#!/usr/bin/env bash\n", { from: "origin/main" });
    pushCommit(w, "integration", ".github/scripts/x.mjs", "export {};\n");
    pushCommit(w, "integration", "docs/other.md", "o\n");
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.equal(curBranch(w.home), "integration");
    assert.equal(rev(w.home, "HEAD"), rev(w.home, "origin/integration"));
    const now = rev(w.home, "HEAD");
    for (const where of [r.stdout, logLines(w).join("\n")]) {
      assert.match(where, /本次快进更新了你本机会运行的脚本：/);
      assert.ok(where.includes(".ai/bin/pool.sh"), where);
      assert.ok(where.includes(".github/scripts/x.mjs"), where);
      assert.ok(!where.includes("docs/other.md"), "只列脚本");
      assert.ok(where.includes(`git diff ${old.slice(0, 8)} ${now.slice(0, 8)} -- .ai/bin .github/scripts`), where);
    }
    assert.equal(logLines(w).length, 1);
    assert.match(logLines(w)[0], LOG_LINE);
    assert.ok(!existsSync(lockDir(w)));
  }));

  test("快进没带来脚本变化：不提脚本、不写日志", () => withWorld("noscripts", {}, (w) => {
    pushCommit(w, "main", "docs/new.md", "n\n");
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.doesNotMatch(text(r), /脚本/);
    assert.ok(!existsSync(logPath(w)));
  }));

  test("只报告可回收池位：池位 1 已合并、3 的 PR 开着、4 的 gh 失败；三个池位都还在，不删任何东西", () => withWorld("reclaim", {}, (w) => {
    integrationAhead(w);
    git(w.home, "fetch", "--quiet", "origin");
    for (const [n, b] of [[1, "feature/a"], [3, "feature/c"], [4, "feature/d"]]) {
      const c = pool(w, ["claim", String(n), b, "--no-prepare"]);
      assert.equal(c.code, 0, text(c));
    }
    w.gh.setPr("feature/a", [["7", "MERGED", "false", "feature/a", rev(slotDir(w, 1), "HEAD")]]);
    w.gh.setPr("feature/c", [["8", "OPEN", "false", "feature/c", rev(slotDir(w, 3), "HEAD")]]);
    w.gh.failPr("feature/d");
    const heads = git(w.home, "for-each-ref", "--format=%(refname)", "refs/heads/feature").trim();
    const r = sync(w);
    assert.equal(r.code, 0, text(r));
    assert.match(r.stdout, /可以回收：池位 1（确认会话都结束后运行 pool\.sh release <n>）/);
    assert.doesNotMatch(r.stdout, /池位 1、|池位 3|池位 4/);
    for (const n of [1, 3, 4]) assert.ok(existsSync(slotDir(w, n)), `池位 ${n} 不能被删`);
    assert.equal(git(w.home, "for-each-ref", "--format=%(refname)", "refs/heads/feature").trim(), heads, "本地分支一个不少");
    assert.ok(existsSync(path.join(w.home, ".git", "pool", "1.claim")), "领用记录不动");
    for (const call of w.gh.calls()) assert.match(call, /^pr list .*--head /);
    // 两个都可回收时用顿号列出
    w.gh.setPr("feature/c", [["8", "MERGED", "false", "feature/c", rev(slotDir(w, 3), "HEAD")]]);
    const r2 = sync(w);
    assert.match(r2.stdout, /可以回收：池位 1、3（/);
  }));

  test("在池位或执行副本里运行：只能在主副本根目录运行；不写日志、池位不动", () => withWorld("place", {}, (w) => {
    const c = pool(w, ["claim", "3", "feature/p", "--no-prepare"]);
    assert.equal(c.code, 0, text(c));
    const run = path.join(w.home, "local", "run");
    git(w.home, "clone", "--quiet", w.origin, run);
    for (const cwd of [slotDir(w, 3), run]) {
      const r = sync(w, [], { cwd });
      assert.equal(r.code, 1, text(r));
      assert.match(text(r), /只能在主副本根目录运行/);
    }
    assert.ok(!existsSync(logPath(w)));
    assert.ok(!existsSync(path.join(slotDir(w, 3), "local", "sync-home.log")));
    assert.ok(existsSync(slotDir(w, 3)));
    const sub = sync(w, [], { cwd: path.join(w.home, "src") });
    assert.equal(sub.code, 1, text(sub));
    assert.match(text(sub), /请在仓库（或工作树）的根目录运行本脚本。/);
  }));

  test("参数错：--follow 给错或缺值、多余参数都退出 2，不写日志、不留锁", () => withWorld("args", {}, (w) => {
    const before = snap(w);
    for (const args of [["--follow", "dev"], ["--follow"], ["--bogus"], ["extra"], ["--follow", "main", "extra"], ["--follow", ""]]) {
      const r = sync(w, args);
      assert.equal(r.code, 2, `${args.join(" ")}：${text(r)}`);
      assert.match(r.stderr, /sync-home \[--follow integration\|main\]/);
    }
    assert.ok(!existsSync(logPath(w)));
    assert.ok(!existsSync(lockDir(w)));
    assert.deepEqual(snap(w), before);
  }));

  test("锁：别的 pool.sh 在运行时退出 1，不写日志、不删别人的锁；删掉锁后重跑成功", () => withWorld("lock", {}, (w) => {
    mkdirSync(lockDir(w));
    writeFileSync(path.join(lockDir(w), "owner"), "pid=1 cmd=claim time=x\n", "utf8");
    const r = sync(w);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /另一个 pool\.sh 正在运行（pid=1 cmd=claim/);
    assert.ok(existsSync(lockDir(w)));
    assert.ok(!existsSync(logPath(w)));
    rmDir(lockDir(w));
    assert.equal(sync(w).code, 0);
    assert.ok(!existsSync(lockDir(w)));
  }));

  test("G1 试装在没有 integration 的仓库里走通：claim 起点落在 origin/main，sync-home 跟 main，release --abandon 回收", () => withWorld("g1", {}, (w) => {
    assert.ok(!hasRef(w.home, "refs/remotes/origin/integration"));
    const tier = fakeTier(w, "minimal");
    const c = pool(w, ["claim", "2", "skin/a", "--no-prepare"]);
    assert.equal(c.code, 0, text(c));
    const slot = slotDir(w, 2);
    assert.equal(rev(slot, "HEAD"), rev(w.home, "origin/main"));
    assert.equal(curBranch(slot), "skin/a");
    assert.doesNotMatch(text(c), /找不到起点|读不到档位/);
    writeFileSync(path.join(slot, "globals.css"), ":root { --brand: #123456; }\n", "utf8");
    git(slot, "add", "--", "globals.css");
    git(slot, "commit", "--quiet", "-m", "skin a");
    git(slot, "push", "--quiet", "origin", "skin/a");
    assert.notEqual(git(w.home, "ls-remote", "origin", "refs/heads/skin/a").trim(), "");
    const s = sync(w);
    assert.equal(s.code, 0, text(s));
    assert.equal(curBranch(w.home), "main");
    assert.match(s.stdout, /已是最新：main/);
    const rel = pool(w, ["release", "2", "--abandon"]);
    assert.equal(rel.code, 0, text(rel));
    assert.ok(!existsSync(slot));
    // 去掉假 tier.mjs（读不到档位）：起点同样落到 origin/main（没有 origin/integration 时回退）
    rmFile(tier);
    const c2 = pool(w, ["claim", "2", "skin/b", "--no-prepare"]);
    assert.equal(c2.code, 0, text(c2));
    assert.match(c2.stderr, /读不到档位，按两层处理/);
    assert.equal(rev(slotDir(w, 2), "HEAD"), rev(w.home, "origin/main"));
    assert.equal(curBranch(slotDir(w, 2)), "skin/b");
  }));
});
