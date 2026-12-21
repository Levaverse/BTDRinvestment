// pool.sh audit 测试（M7B 3.5）：只读盘点——全部工作树和 module/*、fix/* 本地分支，标结论、给建议命令，自己不删、不写。
//
// 用真实的 bash 跑真实的 `.ai/bin/pool.sh audit`：夹具是 `<git 根>/local/test-fixtures/` 下的裸仓库 origin.git、
// 目录名含空格和中文的主副本 `主 副本`（克隆自它）、假的 `gh`（只回答 `pr list`，并记录每次调用）。
// 没有 GNU bash 时整组 skip；被测模板根见 helpers/shell-fixture.mjs 的 templateRoot()（TEMPLATE_TEST_ROOT 可指向副本，改坏自证用）。
//
// 夹具主副本就在本仓库的 local/ 里，而 pool.sh 拒绝"嵌套在别的仓库里"的克隆，所以每次运行都把 GIT_CEILING_DIRECTORIES
// 设成夹具目录的上一级（天花板必须是起点的真祖先）；真实使用时主副本旁边不是别的仓库，不需要这个变量。
//
// 主场景（只跑一次 audit，各用例核对同一份输出）：
//   池位 1 feature/a（MERGED）→ 可回收；2 module/inwt（PR 开着）→ 保留；3 游离 HEAD、原分支无 PR → 保留（游离池位一律不由 release 回收，M7B 3.4 修复 3）；
//   4 游离 HEAD、原分支 PR 开着 → 保留；5 有未提交改动 → 保留；6 空闲（不出现）。
//   池外：`外部 'wt'`（路径含空格和单引号，MERGED，有 local/）→ 候选；`游离 wt`（游离 HEAD）→ 保留；`外部 gone`（登记着但目录删了）→ 异常。
//   本地分支：module/old（MERGED）与 module/it's$x&y（MERGED，名字里有 shell 特殊字符）→ 可删；module/admin（无 PR）、fix/a-1（CLOSED 在别的提交）、
//   module/flaky（gh 失败）、module/open（PR 开着）→ 保留；module/inwt 被池位 2 检出、ext/x 与 feature/a 不属于 module/fix → 不出现。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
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
const rmFile = (file) => rmSync(file, { force: true });
const rmDir = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
const prRow = (number, state, cross, branch, oid) => [String(number), state, String(cross), branch, oid];
// 建议命令里的日期目录是 pool.sh 的 date +%Y-%m-%d（本地时间），不能用 toISOString（UTC）：UTC 与本地换日的那几个小时（美国时区的傍晚）两边会对不上。
const localDay = () => {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
};

function newWorld(label, { integration = true } = {}) {
  const dir = fixtureDir(label);
  const { origin, seed } = makeOrigin(dir, { integration });
  const home = cloneHome(origin, path.join(dir, "主 副本"));
  const gh = fakeGh(path.join(dir, "fake"));
  return { dir, origin, seed, home, gh };
}

// 在 cwd（默认主副本根）运行 pool.sh。
function pool(w, args, { cwd = w.home, env = {}, pathPrepend } = {}) {
  return runScript(POOL, args, {
    cwd,
    pathPrepend: pathPrepend ?? [w.gh.bin],
    env: { GIT_CEILING_DIRECTORIES: ceilingFor(w.dir), GIT_TERMINAL_PROMPT: "0", CEZAR_WORKTREE_ENV_FILE: null, CEZAR_PROJECT_NAME: null, ...env },
  });
}

function claim(w, n, branch, ...extra) {
  const r = pool(w, ["claim", String(n), branch, ...extra]);
  assert.equal(r.code, 0, `claim ${n} ${branch} 应成功：${text(r)}`);
  return r;
}

// 把输出拆成三段：note（首行）、trees（每行按制表符拆）、branches（同）、cmds（整行）。
function parseAudit(stdout) {
  const lines = stdout.split("\n").filter((line) => line !== "");
  const parsed = { note: lines[0], trees: [], branches: [], cmds: [], headers: [] };
  let cur = null;
  for (const line of lines.slice(1)) {
    if (line.startsWith("# ")) {
      parsed.headers.push(line);
      cur = line.startsWith("# 工作树") ? "trees" : line.startsWith("# module/*") ? "branches" : line.startsWith("# 建议命令") ? "cmds" : null;
      assert.ok(cur, "不认识的段标题：" + line);
    } else {
      assert.ok(cur, "段标题之前出现了内容：" + line);
      parsed[cur].push(cur === "cmds" ? line : line.split("\t"));
    }
  }
  return parsed;
}
const base = (row) => row[0].split("/").at(-1);
const treeRow = (parsed, name) => {
  const rows = parsed.trees.filter((row) => base(row) === name);
  assert.equal(rows.length, 1, `工作树段应恰有一行 ${name}：${JSON.stringify(parsed.trees)}`);
  return rows[0];
};
const branchRow = (parsed, name) => parsed.branches.find((row) => row[0] === name);

// 一个目录下所有文件的 "相对路径:大小:修改时间" 清单（跳过 skip 里的顶层目录名）。
function listing(dir, skip = []) {
  const out = [];
  const walk = (cur, rel) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (rel === "" && skip.includes(entry.name)) continue;
      const full = path.join(cur, entry.name);
      const r = rel === "" ? entry.name : rel + "/" + entry.name;
      if (entry.isDirectory()) walk(full, r);
      else {
        const st = statSync(full);
        out.push(`${r}:${st.size}:${st.mtimeMs}`);
      }
    }
  };
  walk(dir, "");
  return out.sort();
}
// 现场快照：登记表、全部引用、主副本 .git（含每个工作树的索引，跳过 objects）、主副本 local/（池位和日志）、外部工作树目录。
function snapshot(w, externals) {
  return {
    worktrees: git(w.home, "worktree", "list", "--porcelain"),
    refs: git(w.home, "for-each-ref"),
    dotGit: listing(path.join(w.home, ".git"), ["objects"]),
    local: listing(path.join(w.home, "local")),
    externals: externals.map((dir) => listing(dir)),
  };
}
// 把已跟踪文件的修改时间拨到一小时前：之后普通的 git status 会发现"统计信息变了"并刷新（写）索引，带 --no-optional-locks 就不会。
function staleStat(dir) {
  const old = new Date(Date.now() - 3600 * 1000);
  utimesSync(path.join(dir, "README.md"), old, old);
}
const indexPath = (dir) => path.resolve(dir, git(dir, "rev-parse", "--git-path", "index").trim());

describe("pool.sh audit：只读盘点", { skip: skipReason() }, () => {
  let w;
  let parsed;
  let run;
  let before1;
  let after1;
  let externalDirs;
  const ext = {};   // 外部工作树目录
  const sha = {};   // 分支末端
  const WEIRD = "module/it's$x&y";

  before(() => {
    w = newWorld("audit");
    const gone = path.join(w.dir, "外部 gone");
    ext.x = path.join(w.dir, "外部 'wt'");
    ext.det = path.join(w.dir, "游离 wt");
    ext.gone = gone;

    // 池位
    claim(w, 1, "feature/a");
    w.gh.setPr("feature/a", [prRow(11, "MERGED", false, "feature/a", rev(slotDir(w, 1), "HEAD"))]);
    claim(w, 2, "module/inwt");
    w.gh.setPr("module/inwt", [prRow(12, "OPEN", false, "module/inwt", rev(slotDir(w, 2), "HEAD"))]);
    claim(w, 3, "feature/c");
    git(slotDir(w, 3), "switch", "--quiet", "--detach", "origin/main");
    claim(w, 4, "feature/d");
    git(slotDir(w, 4), "switch", "--quiet", "--detach", "origin/main");
    w.gh.setPr("feature/d", [prRow(14, "OPEN", false, "feature/d", rev(slotDir(w, 4), "HEAD"))]);
    claim(w, 5, "feature/e");
    writeFileSync(path.join(slotDir(w, 5), "dirty.txt"), "uncommitted\n", "utf8");

    // 池外工作树
    git(w.home, "worktree", "add", "--quiet", "-b", "ext/x", ext.x, "origin/main");
    w.gh.setPr("ext/x", [prRow(21, "MERGED", false, "ext/x", rev(ext.x, "HEAD"))]);
    mkdirSync(path.join(ext.x, "local", "run"), { recursive: true });
    writeFileSync(path.join(ext.x, "local", "run", "log.txt"), "运行日志\n", "utf8");
    git(w.home, "worktree", "add", "--quiet", "--detach", ext.det, "origin/main");
    git(w.home, "worktree", "add", "--quiet", "-b", "ext/gone", gone, "origin/main");
    rmDir(gone);

    // 本地分支
    const main = rev(w.home, "origin/main");
    for (const name of ["module/old", "module/admin", "fix/a-1", "module/flaky", "module/open", WEIRD, "modules/near", "fix-it", "feature/zzz"]) {
      git(w.home, "branch", name, "origin/main");
      sha[name] = main;
    }
    w.gh.setPr("module/old", [prRow(31, "MERGED", false, "module/old", main)]);
    w.gh.setPr("fix/a-1", [prRow(32, "CLOSED", false, "fix/a-1", "b".repeat(40))]);
    w.gh.failPr("module/flaky");
    w.gh.setPr("module/open", [prRow(34, "OPEN", false, "module/open", main)]);
    // 名字里有 $ 和引号的分支：假 gh 的 setPr 不收，直接写它的应答文件（文件名规则见 shell-fixture.mjs 的假 gh）
    writeFileSync(path.join(w.dir, "fake", "pr", WEIRD.replaceAll("/", "__")), prRow(35, "MERGED", false, WEIRD, main).join("\t") + "\n", "utf8");

    // 让已跟踪文件的统计信息过期，检验 audit 不刷新索引
    for (const dir of [slotDir(w, 1), slotDir(w, 2), ext.x, ext.det]) staleStat(dir);
    externalDirs = [ext.x, ext.det];
    before1 = snapshot(w, externalDirs);
    rmFile(path.join(w.dir, "fake", "gh-calls.log"));
    run = pool(w, ["audit"]);
    after1 = snapshot(w, externalDirs);
    parsed = run.code === 0 ? parseAudit(run.stdout) : null;
  });
  after(() => { if (w) cleanup(w.dir); });

  test("退出 0；首行注明用的是上次 fetch 的远程状态；三段标题齐全；不留锁", () => {
    assert.equal(run.code, 0, text(run));
    assert.equal(parsed.note, "注：用的是上次 fetch 的远程状态；先 git fetch origin --prune 再看更准");
    assert.deepEqual(parsed.headers, [
      "# 工作树（不含主副本）",
      "# module/* 与 fix/* 本地分支（没有被任何工作树检出的）",
      "# 建议命令（只列\"可回收\"\"候选\"\"可删\"；本脚本没有执行，也没有删除任何东西）",
    ]);
    assert.ok(!existsSync(lockDir(w)), "audit 不加锁，也不能留下锁目录");
  });

  test("工作树段：池位按 3.4 的判定表；池外最高给候选；游离一律保留；不含主副本", () => {
    // 池位 1：已结束 → 可回收
    const s1 = treeRow(parsed, "1");
    assert.equal(s1.length, 7, JSON.stringify(s1));
    assert.equal(s1[1], "feature/a");
    assert.equal(s1[2], rev(slotDir(w, 1), "HEAD").slice(0, 8));
    assert.match(s1[3], /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(s1[4], "可回收");
    assert.match(s1[5], /PR #11 已结束/);
    assert.equal(s1[6], "-");
    // 池位 2：PR 开着 → 保留
    const s2 = treeRow(parsed, "2");
    assert.equal(s2[4], "保留");
    assert.match(s2[5], /PR #12 还开着/);
    // 池位 3：游离 HEAD、提交已在远程、原分支没有 PR → 池位也保留（游离池位一律不由 release 回收：说明是"先把提交落到分支再回收"）
    const s3 = treeRow(parsed, "3");
    assert.equal(s3[1], "(游离)");
    assert.equal(s3[4], "保留");
    assert.equal(s3[5], "游离池位请先把提交落到分支再回收（或 --abandon）");
    // 池位 4：游离 HEAD，原分支 PR 开着 → 保留
    const s4 = treeRow(parsed, "4");
    assert.equal(s4[1], "(游离)");
    assert.equal(s4[4], "保留");
    assert.match(s4[5], /PR #14 还开着/);
    // 池位 5：有未提交改动 → 保留
    const s5 = treeRow(parsed, "5");
    assert.equal(s5[4], "保留");
    assert.match(s5[5], /未提交改动/);
    // 池位 6 空闲：不出现
    assert.ok(!parsed.trees.some((row) => base(row) === "6"));

    // 池外：reclaim 降为候选，并写明缺的证据
    const x = treeRow(parsed, "外部 'wt'");
    assert.equal(x[1], "ext/x");
    assert.match(x[3], /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(x[4], "候选");
    assert.match(x[5], /PR #21 已结束/);
    assert.match(x[6], /是否仍被运行引用：未知，删前对照驾驶舱的运行中与等待中列表和台账/);
    // 池外的游离 HEAD：一律保留（说明里写明可能是运行中的任务）；即使提交已在远程、没有未提交改动
    const d = treeRow(parsed, "游离 wt");
    assert.equal(d[1], "(游离)");
    assert.equal(d[4], "保留");
    assert.match(d[5], /游离：可能是运行中或等待中的任务/);
    // 登记着但目录不见了 → 异常（日期列是 -）
    const g = treeRow(parsed, "外部 gone");
    assert.equal(g[4], "异常");
    assert.equal(g[3], "-");
    assert.match(g[5], /目录不见了但仍登记/);
    // 不含主副本；除这 8 行之外没有别的行
    assert.ok(!parsed.trees.some((row) => base(row) === "主 副本"), "不含主副本");
    assert.equal(parsed.trees.length, 8, JSON.stringify(parsed.trees.map(base)));
    // 池外的行里绝不出现"可回收"
    for (const row of parsed.trees) {
      if (!/^[1-6]$/.test(base(row))) assert.notEqual(row[4], "可回收", row.join("\t"));
    }
  });

  test("分支段：可删/保留及原因；被工作树检出的、不属于 module/fix 的不出现", () => {
    const names = parsed.branches.map((row) => row[0]).sort();
    assert.deepEqual(names, [WEIRD, "fix/a-1", "module/admin", "module/flaky", "module/old", "module/open"].sort());
    const old = branchRow(parsed, "module/old");
    assert.equal(old.length, 4);
    assert.equal(old[1], sha["module/old"].slice(0, 8));
    assert.equal(old[2], "可删");
    assert.match(old[3], /PR #31 已结束，提交都在 PR 里/);
    assert.equal(branchRow(parsed, WEIRD)[2], "可删");
    assert.equal(branchRow(parsed, "module/admin")[2], "保留");
    assert.match(branchRow(parsed, "module/admin")[3], /没有 PR/);
    assert.equal(branchRow(parsed, "fix/a-1")[2], "保留");
    assert.match(branchRow(parsed, "fix/a-1")[3], /没进 PR/);
    assert.equal(branchRow(parsed, "module/flaky")[2], "保留");
    assert.match(branchRow(parsed, "module/flaky")[3], /查不到/);
    assert.equal(branchRow(parsed, "module/open")[2], "保留");
    assert.match(branchRow(parsed, "module/open")[3], /PR #34 还开着；失败留下的草稿 PR 按账本重做流程处理/);
    for (const absent of ["feature/a", "ext/x", "module/inwt", "modules/near", "fix-it", "feature/zzz", "ext/gone"]) {
      assert.ok(!branchRow(parsed, absent), `${absent} 不应出现在分支段`);
    }
  });

  test("建议命令段：只列可回收、候选、可删；其余一条都不给", () => {
    const cmds = parsed.cmds;
    assert.ok(cmds.includes("bash .ai/bin/pool.sh release 1"), cmds.join("\n"));
    for (const n of [2, 3, 4, 5, 6]) assert.ok(!cmds.includes(`bash .ai/bin/pool.sh release ${n}`), `池位 ${n} 不该有回收命令`);
    // 候选工作树：备份和删除是同一行命令，用 && 串联（备份失败、盘点之后有变化都不会走到 git worktree remove）
    const removes = cmds.filter((c) => c.includes("git worktree remove"));
    assert.equal(removes.length, 1, cmds.join("\n"));
    assert.ok(!cmds.some((c) => c.startsWith("mkdir -p ~/cezar-archive/")), "备份不再是单独一行：" + cmds.join("\n"));
    assert.ok(removes[0].startsWith("(p="), removes[0]);
    assert.ok(removes[0].includes("\\ \\'wt\\'"), removes[0]);   // 路径按 printf %q 转义：空格和单引号前有反斜杠
    assert.ok(removes[0].includes(rev(ext.x, "HEAD")), "命令里带完整提交号");
    assert.ok(removes[0].includes("cp -R") && removes[0].includes("&& bk &&"), removes[0]);
    assert.ok(removes[0].endsWith('git worktree remove -- "$p")'), removes[0]);
    assert.ok(!/--force|worktree remove -f/.test(removes[0]), "不加 --force");
    for (const c of cmds) {
      assert.ok(!c.includes("游离"), "游离 wt 不给命令：" + c);
      assert.ok(!c.includes("gone"), "异常的不给命令：" + c);
    }
    // 分支：可删的各一条，带完整提交号
    const refMain = sha["module/old"];
    assert.ok(cmds.includes(`git update-ref -d refs/heads/module/old ${refMain}`), cmds.join("\n"));
    const weird = cmds.filter((c) => c.startsWith("git update-ref -d ") && c.includes("\\$x\\&y"));   // 名字里的 ' $ & 都被转义
    assert.equal(weird.length, 1, cmds.join("\n"));
    assert.ok(weird[0].endsWith(" " + refMain), weird[0]);
    for (const keep of ["module/admin", "fix/a-1", "module/flaky", "module/open"]) {
      assert.ok(!cmds.some((c) => c.includes(keep)), `${keep} 不该有删除命令`);
    }
    assert.equal(cmds.length, 1 + 1 + 2, cmds.join("\n"));   // 池位 1 的 release、池外候选的备份并删除、两个可删分支（游离的池位 3 不再给 release）
    // 把 git worktree remove 那一行原样交给 bash -n -c：必须能解析
    for (const c of cmds) {
      const r = spawnSync(bashPath(), ["-n", "-c", c], { encoding: "utf8", timeout: 30000 });
      assert.equal(r.status, 0, `bash -n -c 解析失败：${c}\n${r.stderr}`);
    }
  });

  test("什么都没写：登记表、引用、.git（含每个工作树的索引）、local/、外部工作树目录运行前后一样；GitHub 只读", () => {
    assert.equal(run.code, 0, text(run));
    assert.equal(after1.worktrees, before1.worktrees);
    assert.equal(after1.refs, before1.refs);
    assert.deepEqual(after1.dotGit, before1.dotGit, ".git 里有文件变了（含 index）");
    assert.deepEqual(after1.local, before1.local, "主副本 local/ 里有文件变了");
    assert.deepEqual(after1.externals, before1.externals);
    const calls = w.gh.calls();
    assert.ok(calls.length > 0);
    for (const call of calls) assert.ok(call.startsWith("pr list"), call);
  });

  test("自证这套快照拦得住索引刷新：不带 --no-optional-locks 的 git status 会改索引", () => {
    const idx = indexPath(slotDir(w, 1));
    const m1 = statSync(idx).mtimeMs;
    git(slotDir(w, 1), "status", "--porcelain");
    assert.notEqual(statSync(idx).mtimeMs, m1, "普通 git status 应当刷新索引；否则上一条用例证明不了什么");
  });

  test("不加锁、不 fetch：别人持锁时照样能列；远程新增的分支不会被拉下来；别人的锁不被删", () => {
    mkdirSync(lockDir(w));
    try {
      git(w.seed, "switch", "--quiet", "-c", "newbranch", "origin/main");
      writeFileSync(path.join(w.seed, "nb.txt"), "n\n", "utf8");
      git(w.seed, "add", "nb.txt");
      git(w.seed, "commit", "--quiet", "-m", "seed: newbranch");
      git(w.seed, "push", "--quiet", "origin", "newbranch");
      git(w.seed, "switch", "--quiet", "main");
      const remotesBefore = git(w.home, "for-each-ref", "refs/remotes");
      const r = pool(w, ["audit"]);
      assert.equal(r.code, 0, text(r));
      assert.ok(existsSync(lockDir(w)), "别人持有的锁不能被 audit 删掉");
      assert.equal(git(w.home, "for-each-ref", "refs/remotes"), remotesBefore, "audit 不 fetch");
      assert.equal(git(w.home, "ls-remote", "origin", "refs/heads/newbranch").includes("refs/heads/newbranch"), true);
    } finally {
      rmDir(lockDir(w));
    }
  });

  test("参数错退出 2（--precheck 后面不接别的参数）；在池位里运行退出 1", () => {
    let r = pool(w, ["audit", "x"]);
    assert.equal(r.code, 2, text(r));
    assert.match(r.stderr, /pool\.sh audit/);
    assert.equal(r.stdout, "");
    r = pool(w, ["audit", "--precheck", "x"]);
    assert.equal(r.code, 2, text(r));
    assert.equal(r.stdout, "");
    r = pool(w, ["audit", "--follow", "main"]);
    assert.equal(r.code, 2, text(r));
    r = pool(w, ["audit"], { cwd: slotDir(w, 1) });
    assert.equal(r.code, 1, text(r));
    assert.match(r.stderr, /只能在主副本根目录运行/);
    assert.equal(r.stdout, "");
    r = pool(w, ["audit"], { cwd: ext.x });
    assert.equal(r.code, 1, text(r));
    assert.match(r.stderr, /只能在主副本根目录运行/);
  });

  test("建议命令能照抄执行：备份落到 ~/cezar-archive，删工作树，删分支（含名字里有 $ 和引号的）", () => {
    const home = path.join(w.dir, "假家目录").replaceAll("\\", "/");
    mkdirSync(home, { recursive: true });
    const exec = (cmd) => spawnSync(bashPath(), ["-c", cmd], {
      cwd: w.home, encoding: "utf8", timeout: 120000,
      env: { ...process.env, HOME: home, GIT_CEILING_DIRECTORIES: ceilingFor(w.dir), GIT_TERMINAL_PROMPT: "0" },
    });
    let r = exec(parsed.cmds.find((c) => c.includes("git worktree remove")));
    assert.equal(r.status, 0, text(r));
    const archived = path.join(home, "cezar-archive", "主 副本");
    const dates = readdirSync(archived);
    assert.equal(dates.length, 1);
    assert.match(dates[0], /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(readFileSync(path.join(archived, dates[0], "外部 'wt'-local", "run", "log.txt"), "utf8"), "运行日志\n");
    assert.ok(!existsSync(ext.x), "工作树目录应已删");
    assert.doesNotMatch(git(w.home, "worktree", "list", "--porcelain"), /外部 'wt'/);
    assert.notEqual(git(w.home, "branch", "--list", "ext/x").trim(), "", "命令只删工作树，不删分支");
    for (const c of parsed.cmds.filter((cmd) => cmd.startsWith("git update-ref -d "))) {
      r = exec(c);
      assert.equal(r.status, 0, `${c}\n${text(r)}`);
    }
    assert.equal(git(w.home, "branch", "--list", "module/old").trim(), "");
    assert.equal(git(w.home, "branch", "--list", WEIRD).trim(), "");
    assert.notEqual(git(w.home, "branch", "--list", "module/admin").trim(), "", "保留的分支还在");
  });
});

describe("pool.sh audit：边角", { skip: skipReason() }, () => {
  test("什么都没有：只有三个标题，退出 0；池位没有领用过也不报错", () => {
    const w = newWorld("audit-empty");
    try {
      const r = pool(w, ["audit"]);
      assert.equal(r.code, 0, text(r));
      const parsed = parseAudit(r.stdout);
      assert.equal(parsed.headers.length, 3);
      assert.deepEqual([parsed.trees, parsed.branches, parsed.cmds], [[], [], []]);
      assert.deepEqual(w.gh.calls(), [], "没有分支要查就不调 gh");
    } finally {
      cleanup(w.dir);
    }
  });

  test("git worktree list 读不出：退出 1、不输出盘点；其余照常", () => {
    const w = newWorld("audit-wtfail");
    try {
      const probe = spawnSync(bashPath(), ["-c", "command -v git"], { encoding: "utf8", timeout: 30000 });
      const realGit = probe.stdout.trim();
      assert.notEqual(realGit, "");
      const bin = path.join(w.dir, "gitbin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, "git"), [
        "#!/usr/bin/env bash",
        'for a in "$@"; do if [[ "$a" == worktree ]]; then echo "fatal: simulated worktree failure" >&2; exit 1; fi; done',
        `exec '${realGit}' "$@"`,
        "",
      ].join("\n"), "utf8");
      chmodSync(path.join(bin, "git"), 0o755);
      const r = pool(w, ["audit"], { pathPrepend: [bin, w.gh.bin] });
      assert.equal(r.code, 1, text(r));
      assert.match(r.stderr, /读不到 git worktree list/);
      assert.equal(r.stdout, "");
      assert.ok(!existsSync(lockDir(w)));
      // 同一个夹具不带假 git 照常列
      assert.equal(pool(w, ["audit"]).code, 0);
    } finally {
      cleanup(w.dir);
    }
  });

  test("gh 全部失败：池位和分支都保留，没有任何建议命令；退出仍是 0", () => {
    const w = newWorld("audit-ghdown");
    try {
      claim(w, 1, "feature/a");
      git(w.home, "branch", "module/m1", "origin/main");
      w.gh.failPr("feature/a");
      w.gh.failPr("module/m1");
      const r = pool(w, ["audit"]);
      assert.equal(r.code, 0, text(r));
      const parsed = parseAudit(r.stdout);
      assert.equal(treeRow(parsed, "1")[4], "保留");
      assert.match(treeRow(parsed, "1")[5], /查不到 PR 状态/);
      assert.equal(branchRow(parsed, "module/m1")[2], "保留");
      assert.deepEqual(parsed.cmds, []);
    } finally {
      cleanup(w.dir);
    }
  });

  test("池外工作树没有 local/ 目录：只给一条命令（执行时才看 local/）；池外检出保护分支的保留、不给命令", () => {
    const w = newWorld("audit-nolocal");
    try {
      const x = path.join(w.dir, "ext-plain");
      git(w.home, "worktree", "add", "--quiet", "-b", "ext/plain", x, "origin/main");
      w.gh.setPr("ext/plain", [prRow(41, "MERGED", false, "ext/plain", rev(x, "HEAD"))]);
      const prot = path.join(w.dir, "ext-prot");
      git(w.home, "worktree", "add", "--quiet", "-b", "smoke-base", prot, "origin/main");
      const r = pool(w, ["audit"]);
      assert.equal(r.code, 0, text(r));
      const parsed = parseAudit(r.stdout);
      assert.equal(treeRow(parsed, "ext-plain")[4], "候选");
      assert.equal(parsed.cmds.length, 1, parsed.cmds.join("\n"));
      assert.match(parsed.cmds[0], /^\(p=.*git worktree remove -- "\$p"\)$/);
      assert.equal(treeRow(parsed, "ext-prot")[4], "保留");
      assert.match(treeRow(parsed, "ext-prot")[5], /检出的是保护分支/);
    } finally {
      cleanup(w.dir);
    }
  });
});

// 候选工作树的建议命令（M7B 3.5 修复 1）：备份成功和删除前复核是 git worktree remove 的前置条件。
// 命令是整行粘贴执行的；失败时工作树和它的 local/ 都必须还在。
describe("pool.sh audit：候选工作树的建议命令是 && 串起来的", { skip: skipReason() }, () => {
  let w;
  let fakeHome;
  let seq = 0;
  before(() => {
    w = newWorld("audit-cmd");
    fakeHome = path.join(w.dir, "假家目录").replaceAll("\\", "/");
    mkdirSync(fakeHome, { recursive: true });
  });
  after(() => { if (w) cleanup(w.dir); });

  // 建一个池外候选工作树（PR 已合并），可选带 local/ 文件；跑一次 audit，返回 { dir, cmd, head }。
  function candidate({ local = true } = {}) {
    const name = `ext-c${++seq}`;
    const dir = path.join(w.dir, name);
    git(w.home, "worktree", "add", "--quiet", "-b", `ext/c${seq}`, dir, "origin/main");
    if (local) {
      mkdirSync(path.join(dir, "local", "run"), { recursive: true });
      writeFileSync(path.join(dir, "local", "run", "log.txt"), "日志\n", "utf8");
    }
    const head = rev(dir, "HEAD");
    w.gh.setPr(`ext/c${seq}`, [prRow(100 + seq, "MERGED", false, `ext/c${seq}`, head)]);
    const r = pool(w, ["audit"]);
    assert.equal(r.code, 0, text(r));
    const parsed = parseAudit(r.stdout);
    assert.equal(treeRow(parsed, name)[4], "候选");
    const cmds = parsed.cmds.filter((c) => c.includes(name));
    assert.equal(cmds.length, 1, parsed.cmds.join("\n"));
    return { dir, name, cmd: cmds[0], head };
  }
  const exec = (cmd, env = {}) => spawnSync(bashPath(), ["-c", cmd], {
    cwd: w.home, encoding: "utf8", timeout: 120000,
    env: { ...process.env, HOME: fakeHome, GIT_CEILING_DIRECTORIES: ceilingFor(w.dir), GIT_TERMINAL_PROMPT: "0", ...env },
  });
  const archiveRoot = () => path.join(fakeHome, "cezar-archive");
  const commitIn = (dir) => git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "盘点之后的提交");
  const stillThere = (c, why) => {
    assert.ok(existsSync(c.dir), why + "：工作树目录必须还在");
    assert.match(git(w.home, "worktree", "list", "--porcelain"), new RegExp(c.name));
  };

  test("对照：什么都没变时，整行命令备份 local/ 并删掉工作树（不删分支）", () => {
    const c = candidate();
    const r = exec(c.cmd);
    assert.equal(r.status, 0, text(r));
    assert.ok(!existsSync(c.dir));
    const dates = readdirSync(path.join(archiveRoot(), "主 副本"));
    assert.equal(readFileSync(path.join(archiveRoot(), "主 副本", dates[0], `${c.name}-local`, "run", "log.txt"), "utf8"), "日志\n");
    assert.notEqual(git(w.home, "branch", "--list", `ext/c${seq}`).trim(), "");
  });

  test("备份的 cp 失败（目标位置已被一个文件占着）：不删工作树，local/ 原样，报备份失败，退出非 0", () => {
    const c = candidate();
    const day = localDay();
    const dest = path.join(archiveRoot(), "主 副本", day);
    mkdirSync(dest, { recursive: true });
    writeFileSync(path.join(dest, `${c.name}-local`), "占位\n", "utf8");
    const r = exec(c.cmd);
    assert.notEqual(r.status, 0, text(r));
    assert.match(r.stderr, /local\/ 备份失败，没删/);
    stillThere(c, "cp 失败");
    assert.equal(readFileSync(path.join(c.dir, "local", "run", "log.txt"), "utf8"), "日志\n");
  });

  test("备份的 mkdir 失败（~/cezar-archive 是个文件）：不删工作树，退出非 0", () => {
    const c = candidate();
    mkdirSync(fakeHome, { recursive: true });
    rmDir(archiveRoot());
    writeFileSync(archiveRoot(), "我是文件\n", "utf8");
    try {
      const r = exec(c.cmd);
      assert.notEqual(r.status, 0, text(r));
      assert.match(r.stderr, /local\/ 备份失败，没删/);
      stillThere(c, "mkdir 失败");
      assert.equal(readFileSync(path.join(c.dir, "local", "run", "log.txt"), "utf8"), "日志\n");
    } finally {
      rmFile(archiveRoot());
    }
  });

  test("盘点时没有 local/、之后新建了：命令照样先备份再删，新文件进了备份", () => {
    const c = candidate({ local: false });
    mkdirSync(path.join(c.dir, "local"), { recursive: true });
    writeFileSync(path.join(c.dir, "local", "later.txt"), "盘点之后写的\n", "utf8");
    const r = exec(c.cmd);
    assert.equal(r.status, 0, text(r));
    assert.ok(!existsSync(c.dir));
    const day = readdirSync(path.join(archiveRoot(), "主 副本")).sort().at(-1);
    assert.equal(readFileSync(path.join(archiveRoot(), "主 副本", day, `${c.name}-local`, "later.txt"), "utf8"), "盘点之后写的\n");
  });

  test("盘点时没有 local/、之后新建了、而备份又失败：不删（local/ 里的文件不会被 git worktree remove 悄悄带走）", () => {
    const c = candidate({ local: false });
    mkdirSync(path.join(c.dir, "local"), { recursive: true });
    writeFileSync(path.join(c.dir, "local", "later.txt"), "盘点之后写的\n", "utf8");
    rmDir(archiveRoot());
    writeFileSync(archiveRoot(), "我是文件\n", "utf8");
    try {
      const r = exec(c.cmd);
      assert.notEqual(r.status, 0, text(r));
      stillThere(c, "盘点后新建 local/ 且备份失败");
      assert.equal(readFileSync(path.join(c.dir, "local", "later.txt"), "utf8"), "盘点之后写的\n");
    } finally {
      rmFile(archiveRoot());
    }
  });

  test("盘点之后 HEAD 变了（备份之前）：不备份、不删，说明原因", () => {
    const c = candidate();
    commitIn(c.dir);
    const before = existsSync(archiveRoot()) ? readdirSync(archiveRoot()).length : 0;
    const r = exec(c.cmd);
    assert.notEqual(r.status, 0, text(r));
    assert.match(r.stderr, /盘点之后这个工作树变了/);
    stillThere(c, "HEAD 变了");
    assert.equal(existsSync(archiveRoot()) ? readdirSync(archiveRoot()).length : 0, before);
  });

  test("盘点之后有了未提交改动、或切到了别的分支：不删", () => {
    const dirty = candidate();
    writeFileSync(path.join(dirty.dir, "新文件.txt"), "改动\n", "utf8");
    let r = exec(dirty.cmd);
    assert.notEqual(r.status, 0, text(r));
    assert.match(r.stderr, /盘点之后这个工作树变了/);
    stillThere(dirty, "有未提交改动");
    const moved = candidate();
    git(moved.dir, "switch", "--quiet", "-c", "other/branch");
    r = exec(moved.cmd);
    assert.notEqual(r.status, 0, text(r));
    assert.match(r.stderr, /盘点之后这个工作树变了/);
    stillThere(moved, "分支变了");
  });

  test("备份期间 HEAD 变了（假 cp 在拷完之后提交一次）：不删，提示已备份的位置，退出非 0", () => {
    const c = candidate();
    const probe = spawnSync(bashPath(), ["-c", "command -v cp"], { encoding: "utf8", timeout: 30000 });
    const realCp = probe.stdout.trim();
    assert.notEqual(realCp, "");
    const bin = path.join(w.dir, "cpbin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "cp"), [
      "#!/usr/bin/env bash",
      `'${realCp}' "$@" || exit $?`,
      `git -C '${c.dir.replaceAll("\\", "/")}' -c user.name=t -c user.email=t@t commit --quiet --allow-empty -m 备份期间的提交`,
      "",
    ].join("\n"), "utf8");
    chmodSync(path.join(bin, "cp"), 0o755);
    const r = exec(c.cmd, { PATH: bin + path.delimiter + process.env.PATH });
    assert.notEqual(r.status, 0, text(r));
    assert.match(r.stderr, /备份期间这个工作树变了，没删；已备份的 local\/ 在 /);
    stillThere(c, "备份期间 HEAD 变了");
    assert.notEqual(rev(c.dir, "HEAD"), c.head);
    const day = readdirSync(path.join(archiveRoot(), "主 副本")).sort().at(-1);
    assert.ok(existsSync(path.join(archiveRoot(), "主 副本", day, `${c.name}-local`, "run", "log.txt")), "备份已经拷好，留给人");
  });

  // 假 cp：真 cp 拷完之后再执行一段 bash（模拟仍有进程在写被忽略的 local/）。
  function cpThen(extra) {
    const probe = spawnSync(bashPath(), ["-c", "command -v cp"], { encoding: "utf8", timeout: 30000 });
    const realCp = probe.stdout.trim();
    assert.notEqual(realCp, "");
    const bin = path.join(w.dir, `cpbin-${++seq}`);
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "cp"), ["#!/usr/bin/env bash", `'${realCp}' "$@" || exit $?`, extra, ""].join("\n"), "utf8");
    chmodSync(path.join(bin, "cp"), 0o755);
    return { PATH: bin + path.delimiter + process.env.PATH };
  }
  const dirFwd = (c) => c.dir.replaceAll("\\", "/");

  test("复制之后只改了被忽略的 local/ 里的一个文件（HEAD、分支、git status 都没变）：不删，提示先停写入者，文件和工作树都在", () => {
    const c = candidate();
    const env = cpThen(`printf '%s\\n' '复制之后又写的' >> '${dirFwd(c)}/local/run/log.txt'`);
    const r = exec(c.cmd, env);
    assert.notEqual(r.status, 0, text(r));
    assert.match(r.stderr, /备份之后 local\/ 又变了或没法核对/);
    assert.match(r.stderr, /先停掉这个工作树里的写入者/);
    stillThere(c, "复制后改了被忽略文件");
    assert.equal(readFileSync(path.join(c.dir, "local", "run", "log.txt"), "utf8"), "日志\n复制之后又写的\n");
    assert.equal(git(c.dir, "status", "--porcelain").trim(), "", "确认这是 chk 看不见的改动");
  });

  test("复制之后 local/ 里多出一个新文件：不删，新文件还在", () => {
    const c = candidate();
    const env = cpThen(`printf '%s\\n' '新来的' > '${dirFwd(c)}/local/run/new.txt'`);
    const r = exec(c.cmd, env);
    assert.notEqual(r.status, 0, text(r));
    assert.match(r.stderr, /备份之后 local\/ 又变了或没法核对/);
    stillThere(c, "复制后多了新文件");
    assert.equal(readFileSync(path.join(c.dir, "local", "run", "new.txt"), "utf8"), "新来的\n");
  });

  test("核对读不了（备份拷完后被拿走）：当作对不上，不删", () => {
    const c = candidate();
    const day = localDay();
    const env = cpThen(`rm -rf '${path.join(archiveRoot(), "主 副本", day, `${c.name}-local`).replaceAll("\\", "/")}'`);
    const r = exec(c.cmd, env);
    assert.notEqual(r.status, 0, text(r));
    assert.match(r.stderr, /备份之后 local\/ 又变了或没法核对/);
    stillThere(c, "核对读不了");
    assert.equal(readFileSync(path.join(c.dir, "local", "run", "log.txt"), "utf8"), "日志\n");
  });

  // 判空不许依赖 `$(ls -A …)`：local/ 里唯一的文件名是换行符时，GNU ls 的非终端输出只有换行，命令替换会去掉它，被判成"空"，
  // 备份和删除前复核都跳过，git worktree remove 连同被忽略的文件一起删（M7B 3.5 修复 3）。
  // Windows 建不了名字含换行的文件，所以两组：① 在 PATH 前面放一个假 ls（不管参数，只输出一个换行），所有平台都跑，旧写法（ls -A 判空）在这里必然判空；
  // ② 真的建一个名为换行符的文件，只在能建出来的平台（Linux、macOS）跑，建不出来就 skip 并说明。
  function fakeTool(name, body) {
    const bin = path.join(w.dir, `fake-${name}-${++seq}`);
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, name), ["#!/usr/bin/env bash", body, ""].join("\n"), "utf8");
    chmodSync(path.join(bin, name), 0o755);
    return { PATH: bin + path.delimiter + process.env.PATH };
  }
  const newlineLs = () => fakeTool("ls", "printf '\\n'");
  const archivedLocal = (c) => {
    const root = path.join(archiveRoot(), "主 副本");
    const day = readdirSync(root).sort().at(-1);
    return path.join(root, day, `${c.name}-local`);
  };

  test("ls 只输出一个换行（等价于 local/ 里唯一的文件名是换行符）：照样备份，备份完整，再删工作树", () => {
    const c = candidate();
    const r = exec(c.cmd, newlineLs());
    assert.equal(r.status, 0, text(r));
    assert.ok(!existsSync(c.dir), "备份和核对都过了，工作树该删");
    assert.equal(readFileSync(path.join(archivedLocal(c), "run", "log.txt"), "utf8"), "日志\n", "判成空会跳过备份");
  });

  test("ls 只输出一个换行、而备份失败：不删工作树，local/ 原样（不会被当成空放行）", () => {
    const c = candidate();
    rmDir(archiveRoot());
    writeFileSync(archiveRoot(), "我是文件\n", "utf8");
    try {
      const r = exec(c.cmd, newlineLs());
      assert.notEqual(r.status, 0, text(r));
      assert.match(r.stderr, /local\/ 备份失败，没删/);
      stillThere(c, "ls 假输出换行且备份失败");
      assert.equal(readFileSync(path.join(c.dir, "local", "run", "log.txt"), "utf8"), "日志\n");
    } finally {
      rmFile(archiveRoot());
    }
  });

  test("读 local/ 失败（find 退出非 0 且没有输出）：按\"有东西\"处理，先备份；备份失败就不删", () => {
    const c = candidate();
    const env = fakeTool("find", "exit 3");
    const ok = exec(c.cmd, env);
    assert.equal(ok.status, 0, text(ok));
    assert.equal(readFileSync(path.join(archivedLocal(c), "run", "log.txt"), "utf8"), "日志\n", "读不了不能回退成当作空");
    const c2 = candidate();
    rmDir(archiveRoot());
    writeFileSync(archiveRoot(), "我是文件\n", "utf8");
    try {
      const r = exec(c2.cmd, env);
      assert.notEqual(r.status, 0, text(r));
      stillThere(c2, "读不了且备份失败");
      assert.equal(readFileSync(path.join(c2.dir, "local", "run", "log.txt"), "utf8"), "日志\n");
    } finally {
      rmFile(archiveRoot());
    }
  });

  test("local/ 是空目录：不备份，照常删工作树（find 判空没有把空目录当成有东西）", () => {
    const c = candidate({ local: false });
    mkdirSync(path.join(c.dir, "local"), { recursive: true });
    rmDir(archiveRoot());
    const r = exec(c.cmd);
    assert.equal(r.status, 0, text(r));
    assert.ok(!existsSync(c.dir));
    assert.ok(!existsSync(archiveRoot()), "空 local/ 不产生备份");
  });

  // 真文件名含换行：Windows 的文件系统建不出来，只在 Linux、macOS 上跑。
  const nl = (() => {
    if (process.platform === "win32") return "Windows 建不了名字含换行的文件（假 ls 用例已覆盖同一判空缺陷）";
    return false;
  })();
  test("local/ 里唯一的文件名是换行符（真文件，仅 Linux、macOS）：备份完整，不判空；备份失败时工作树仍在", { skip: nl }, () => {
    const c = candidate({ local: false });
    mkdirSync(path.join(c.dir, "local"), { recursive: true });
    writeFileSync(path.join(c.dir, "local", "\n"), "只有这一个文件\n", "utf8");
    const bad = candidate({ local: false });
    mkdirSync(path.join(bad.dir, "local"), { recursive: true });
    writeFileSync(path.join(bad.dir, "local", "\n"), "只有这一个文件\n", "utf8");
    rmDir(archiveRoot());
    writeFileSync(archiveRoot(), "我是文件\n", "utf8");
    try {
      const r = exec(bad.cmd);
      assert.notEqual(r.status, 0, text(r));
      stillThere(bad, "只有换行名文件且备份失败");
      assert.equal(readFileSync(path.join(bad.dir, "local", "\n"), "utf8"), "只有这一个文件\n");
    } finally {
      rmFile(archiveRoot());
    }
    const r2 = exec(c.cmd);
    assert.equal(r2.status, 0, text(r2));
    assert.ok(!existsSync(c.dir));
    assert.equal(readFileSync(path.join(archivedLocal(c), "\n"), "utf8"), "只有这一个文件\n");
  });
});

// audit --precheck（M7B 3.7）：开跑前按 origin/main 上 docs/modules.json 核对会撞名的本地分支。
describe("pool.sh audit --precheck：开跑前核对会撞名的本地分支", { skip: skipReason() }, () => {
  let w;
  const PLAN = { modules: [{ id: "foundation", dependsOn: [] }, { id: "admin", dependsOn: ["foundation"] }, { id: "auth", dependsOn: ["foundation"] }] };

  function pushPlan(world, content) {
    const file = path.join(world.seed, "docs", "modules.json");
    if (content === null) {
      git(world.seed, "rm", "--quiet", "--ignore-unmatch", "docs/modules.json");
    } else {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n", "utf8");
      git(world.seed, "add", "docs/modules.json");
    }
    git(world.seed, "commit", "--quiet", "--allow-empty", "-m", "seed: modules.json");
    git(world.seed, "push", "--quiet", "origin", "main");
    git(world.home, "fetch", "--quiet", "origin");
  }
  // 建一个本地分支，跑 --precheck，删掉分支，返回运行结果。
  function withBranches(names, fn) {
    for (const name of names) git(w.home, "branch", name, "origin/main");
    try {
      return fn();
    } finally {
      for (const name of names) git(w.home, "branch", "-D", name);
    }
  }
  const rows = (r) => r.stdout.split("\n").filter((line) => line.includes("\t")).map((line) => line.split("\t"));

  before(() => {
    w = newWorld("audit-precheck");
    pushPlan(w, PLAN);
  });
  after(() => { if (w) cleanup(w.dir); });

  test("没有撞名：本地只有 module/old 和不相干的分支 → 退出 0；foundation 不检查；名字只是前缀相近的不算", () => {
    const r = withBranches(["module/old", "module/foundation", "module/administrators", "module/authx", "fix/other-1", "feature/admin"], () => pool(w, ["audit", "--precheck"]));
    assert.equal(r.code, 0, text(r));
    assert.equal(r.stdout, "没有会撞名的本地分支\n");
    assert.equal(r.stderr, "");
    assert.doesNotMatch(r.stdout, /工作树|# /, "不出三段盘点");
  });

  test("同名分支 module/admin → 退出 1，列出分支和原因，给下一步", () => {
    const r = withBranches(["module/admin", "module/old"], () => pool(w, ["audit", "--precheck"]));
    assert.equal(r.code, 1, text(r));
    assert.deepEqual(rows(r).map((row) => row[0]), ["module/admin"]);
    assert.match(rows(r)[0][1], /板块 admin/);
    assert.match(r.stdout, /先按 3\.5\.3"残留分支"处理：运行 bash \.ai\/bin\/pool\.sh audit 看哪些可删/);
  });

  test("已撞过名 module/auth-run7 → 退出 1；返修撞名 fix/auth-1 → 退出 1；两个一起各一行", () => {
    let r = withBranches(["module/auth-run7"], () => pool(w, ["audit", "--precheck"]));
    assert.equal(r.code, 1, text(r));
    assert.match(rows(r)[0][1], /疑似已经撞过名/);
    r = withBranches(["fix/auth-1"], () => pool(w, ["audit", "--precheck"]));
    assert.equal(r.code, 1, text(r));
    assert.match(rows(r)[0][1], /返修/);
    r = withBranches(["fix/auth-1", "module/auth-run7", "module/admin"], () => pool(w, ["audit", "--precheck"]));
    assert.equal(r.code, 1, text(r));
    assert.deepEqual(rows(r).map((row) => row[0]).sort(), ["fix/auth-1", "module/admin", "module/auth-run7"]);
  });

  test("只读：运行前后分支、登记表、.git（含各文件修改时间）都一样；不 fetch、不加锁、不调 gh", () => {
    const snap = () => ({ refs: git(w.home, "for-each-ref"), wt: git(w.home, "worktree", "list", "--porcelain"), dotGit: listing(path.join(w.home, ".git"), ["objects"]) });
    let before1;
    let after1;
    const r = withBranches(["module/admin"], () => {
      before1 = snap();
      const run = pool(w, ["audit", "--precheck"]);
      after1 = snap();
      return run;
    });
    assert.equal(r.code, 1, text(r));
    assert.ok(!existsSync(lockDir(w)));
    assert.deepEqual(after1, before1);
    assert.deepEqual(w.gh.calls(), []);
  });

  test("计划读不到或形状不对：一律退出 1、含\"读不到\"，不当成没有撞名（即使本地没有任何可疑分支）", () => {
    try {
      for (const bad of ['{"modules": {}}', "不是 JSON", '{"modules":[{"name":"x"}]}', '{"modules":[{"id":"a b"}]}', "[]", '{"other":1}']) {
        pushPlan(w, bad);
        const r = pool(w, ["audit", "--precheck"]);
        assert.equal(r.code, 1, `${bad}\n${text(r)}`);
        assert.match(r.stderr, /读不到/, bad);
        assert.equal(r.stdout, "", bad);
      }
      pushPlan(w, null);
      const r = pool(w, ["audit", "--precheck"]);
      assert.equal(r.code, 1, text(r));
      assert.match(r.stderr, /读不到/);
    } finally {
      pushPlan(w, PLAN);
    }
    // 对照：恢复后又能判
    assert.equal(pool(w, ["audit", "--precheck"]).code, 0);
  });

  test("origin/main 上没有 docs/modules.json 也是读不到；在池位里运行、带多余参数都按 audit 的规矩拒绝", () => {
    const w2 = newWorld("audit-precheck-noplan");
    try {
      const r = pool(w2, ["audit", "--precheck"]);
      assert.equal(r.code, 1, text(r));
      assert.match(r.stderr, /读不到 origin\/main 上的 docs\/modules\.json/);
      claim(w, 1, "feature/pre");
      const inSlot = pool(w, ["audit", "--precheck"], { cwd: slotDir(w, 1) });
      assert.equal(inSlot.code, 1, text(inSlot));
      assert.match(inSlot.stderr, /只能在主副本根目录运行/);
    } finally {
      cleanup(w2.dir);
    }
  });

  test("计划里只有 foundation：没有会撞名的分支，退出 0；板块 ID 带点和连字符也按字面比较（不当通配符）", () => {
    try {
      pushPlan(w, { modules: [{ id: "foundation" }, { id: "a.b" }, { id: "x-y" }] });
      let r = withBranches(["module/axb", "module/a.b"], () => pool(w, ["audit", "--precheck"]));
      assert.equal(r.code, 1, text(r));
      assert.deepEqual(rows(r).map((row) => row[0]), ["module/a.b"], "module/axb 不是 module/a.b");
      r = withBranches(["module/x-y-2"], () => pool(w, ["audit", "--precheck"]));
      assert.equal(r.code, 1, text(r));
      pushPlan(w, { modules: [{ id: "foundation" }] });
      r = withBranches(["module/admin", "fix/auth-1"], () => pool(w, ["audit", "--precheck"]));
      assert.equal(r.code, 0, text(r));
    } finally {
      pushPlan(w, PLAN);
    }
  });
});
