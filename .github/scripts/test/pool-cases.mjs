// pool.sh 池位测试（M7B 3.4）：claim、check、release、status、prepare 的正例与反例。
//
// 全部用真实的 bash 跑真实的 `.ai/bin/pool.sh`：夹具是 `<git 根>/local/test-fixtures/` 下的裸仓库 origin.git、
// 目录名含空格和中文的主副本 `主 副本`（克隆自它）、假的 `gh`（只回答 `pr list`，其余退出 3，并记录每次调用）和假的 `corepack`。
// 没有 GNU bash 时整组 skip；被测模板根见 helpers/shell-fixture.mjs 的 templateRoot()（TEMPLATE_TEST_ROOT 可指向副本，改坏自证用）。
//
// 夹具主副本就在本仓库的 local/ 里，而 pool.sh 拒绝"嵌套在别的仓库里"的克隆（local/run/ 的执行副本就是这种），
// 所以每次运行都把 GIT_CEILING_DIRECTORIES 设成夹具目录的上一级（天花板必须是起点的真祖先）：
// `git -C ..` 到夹具目录就停，看不到外层的仓库。
// 真实使用时主副本旁边不是别的仓库，不需要这个变量。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  bashPath, cleanup, cloneHome, fakeGh, fixtureDir, git, makeOrigin, runScript, templateRoot,
} from "./helpers/shell-fixture.mjs";

const POOL = path.join(templateRoot(), ".ai", "bin", "pool.sh");
const NODE_OK = (() => {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major === 24 && minor >= 13;
})();

function newWorld(label, { integration = true } = {}) {
  const dir = fixtureDir(label);
  const { origin, seed } = makeOrigin(dir, { integration });
  const home = cloneHome(origin, path.join(dir, "主 副本"));
  const gh = fakeGh(path.join(dir, "fake"));
  return { dir, origin, seed, home, gh, extraPath: [] };
}

// 在 cwd（默认主副本根）运行 pool.sh。
function pool(world, args, { cwd = world.home, env = {}, pathPrepend } = {}) {
  return runScript(POOL, args, {
    cwd,
    // 假 git、假 cp 让每次调用多起一层 bash，机器忙时（并行的测试多时）慢得多，超时放宽
    timeout: pathPrepend ? 400000 : 300000,
    pathPrepend: pathPrepend ?? [...world.extraPath, world.gh.bin],
    env: {
      GIT_CEILING_DIRECTORIES: ceilingFor(world.dir),
      GIT_TERMINAL_PROMPT: "0",
      CEZAR_WORKTREE_ENV_FILE: null,
      CEZAR_PROJECT_NAME: null,
      ...env,
    },
  });
}

const ceilingFor = (worldDir) => path.dirname(worldDir);
const text = (r) => r.stdout + r.stderr;
const slotDir = (world, n) => path.join(world.home, "local", "pool", String(n));
const poolEntries = (world) => {
  const dir = path.join(world.home, "local", "pool");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};
const rev = (cwd, ref) => git(cwd, "rev-parse", ref).trim();
const branches = (world, name) => git(world.home, "branch", "--list", name).trim();
const lockDir = (world) => path.join(world.home, ".git", "pool.lock");
const claimFile = (world, n) => path.join(world.home, ".git", "pool", `${n}.claim`);

function claim(world, n, branch, ...extra) {
  const r = pool(world, ["claim", String(n), branch, ...extra]);
  assert.equal(r.code, 0, `claim ${n} ${branch} 应成功：${text(r)}`);
  return r;
}

// 往 origin 推一个分支：从 base 起，加一个提交。返回提交号。
function pushBranch(world, name, base = "origin/main", file = "extra.txt") {
  git(world.seed, "fetch", "--quiet", "origin");
  git(world.seed, "switch", "--quiet", "-C", name, base);
  writeFileSync(path.join(world.seed, file), name + "\n", "utf8");
  git(world.seed, "add", file);
  git(world.seed, "commit", "--quiet", "-m", "seed: " + name);
  git(world.seed, "push", "--quiet", "origin", name);
  const sha = rev(world.seed, "HEAD");
  git(world.seed, "switch", "--quiet", "main");
  return sha;
}

function prRow(number, state, cross, branch, oid) {
  return [String(number), state, String(cross), branch, oid];
}

const skipReason = () => (bashPath() ? false : "没有 GNU bash：在 Windows 上请从 Git Bash 启动测试，或用 TEMPLATE_TEST_BASH 指定 bash");

describe("pool.sh claim / check / status", { skip: skipReason() }, () => {
  let w;
  let S1;
  before(() => { w = newWorld("claim"); });
  after(() => { if (w) cleanup(w.dir); });

  test("claim 新分支：从 origin/integration 起步，不建上游，字节原样", () => {
    const r = claim(w, 1, "feature/a");
    S1 = rev(w.home, "origin/integration");
    assert.ok(existsSync(slotDir(w, 1)));
    assert.equal(rev(slotDir(w, 1), "HEAD"), S1);
    assert.equal(git(slotDir(w, 1), "symbolic-ref", "--short", "HEAD").trim(), "feature/a");
    assert.match(text(r), /地基还没交付，跳过环境准备/);
    assert.ok(r.stdout.includes(`pool.sh check feature/a ${S1}`), r.stdout);
    assert.match(r.stdout, /池位 1：feature\/a，起点 origin\/integration [0-9a-f]{40}，状态 未准备（地基还没交付）/);
    assert.ok(existsSync(path.join(slotDir(w, 1), "src", "app", "[region]", "page.tsx")));
    const here = readFileSync(path.join(slotDir(w, 1), "src", "esc.ts"));
    const there = git(w.home, "show", "origin/integration:src/esc.ts");
    assert.equal(here.toString("utf8"), there);
    assert.equal(here.toString("utf8"), 'const s = "a\\nb"; // 中文注释\n');
    assert.throws(() => git(slotDir(w, 1), "rev-parse", "--abbrev-ref", "@{u}"), /upstream/);
    const record = readFileSync(claimFile(w, 1), "utf8");
    assert.match(record, /^branch=feature\/a$/m);
    assert.ok(record.includes(`start=${S1}`));
    assert.match(record, /^base=origin\/integration$/m);
    assert.ok(!existsSync(lockDir(w)), "锁目录应已删除");
    assert.match(r.stdout, /首次推送：cd ".*" && git push -u origin feature\/a/);
  });

  test("claim 续领远程分支：起点是远程分支，设上游，不自动准备", () => {
    const tip = pushBranch(w, "feature/b");
    const r = claim(w, 2, "feature/b");
    assert.equal(rev(slotDir(w, 2), "HEAD"), tip);
    assert.equal(git(slotDir(w, 2), "rev-parse", "--abbrev-ref", "@{u}").trim(), "origin/feature/b");
    assert.match(text(r), /没有自动准备环境/);
    assert.match(r.stdout, /状态 未准备（起点不是 main 或 integration）/);
    assert.doesNotMatch(r.stdout, /首次推送/);
  });

  test("d1 分支从 origin/main 起步；远程已有的 d1 分支必须从 main 起步", () => {
    claim(w, 3, "d1/intake");
    assert.equal(rev(slotDir(w, 3), "HEAD"), rev(w.home, "origin/main"));
    assert.notEqual(rev(w.home, "origin/main"), rev(w.home, "origin/integration"));
    // 远程已有的 d1 分支：从旧的 main 起步，之后 main 又前进了，origin/main 就不是它的祖先
    pushBranch(w, "d1/bad", "origin/main");
    writeFileSync(path.join(w.seed, "main-moves.txt"), "main moved\n", "utf8");
    git(w.seed, "add", "main-moves.txt");
    git(w.seed, "commit", "--quiet", "-m", "seed: main moves");
    git(w.seed, "push", "--quiet", "origin", "main");
    const r = pool(w, ["claim", "4", "d1/bad"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /远程 d1 分支不是从 main 起步的/);
    assert.ok(!existsSync(slotDir(w, 4)));
    assert.equal(branches(w, "d1/bad"), "");
  });

  test("起点按完整的远程引用解析：叫 origin/main 的本地分支不能让 d1 的祖先核对通过", () => {
    // 上一个用例之后：远程 d1/bad 从旧的 main 起步，origin/main 已前进。本地造一个叫 origin/main 的分支指向旧 main，
    // 简写 origin/main 会先匹配它（它是 d1/bad 的祖先），核对误通过；按完整引用核对仍然拒绝。
    const oldMain = rev(w.home, "refs/remotes/origin/d1/bad~1");
    assert.notEqual(oldMain, rev(w.home, "refs/remotes/origin/main"));
    git(w.home, "branch", "origin/main", oldMain);
    try {
      const r = pool(w, ["claim", "4", "d1/bad"]);
      assert.equal(r.code, 1, text(r));
      assert.match(text(r), /远程 d1 分支不是从 main 起步的/);
      assert.ok(!existsSync(slotDir(w, 4)));
      assert.equal(branches(w, "d1/bad"), "");
    } finally {
      git(w.home, "branch", "-D", "origin/main");
    }
  });

  test("远程没有 integration 时，叫 origin/integration 的本地标签不能充当 --base 起点", () => {
    const w2 = newWorld("noint", { integration: false });
    try {
      git(w2.seed, "switch", "--quiet", "-c", "evil/base", "origin/main");
      writeFileSync(path.join(w2.seed, "evil.txt"), "evil\n", "utf8");
      git(w2.seed, "add", "evil.txt");
      git(w2.seed, "commit", "--quiet", "-m", "seed: evil");
      git(w2.seed, "push", "--quiet", "origin", "evil/base");
      git(w2.home, "fetch", "--quiet", "origin");
      const evil = rev(w2.home, "refs/remotes/origin/evil/base");
      git(w2.home, "tag", "origin/integration", evil);
      let r = pool(w2, ["claim", "1", "feature/n", "--base", "origin/integration"]);
      assert.equal(r.code, 1, text(r));
      assert.match(text(r), /找不到起点 origin\/integration/);
      assert.ok(!existsSync(slotDir(w2, 1)));
      assert.equal(branches(w2, "feature/n"), "");
      // 不给 --base：两层档位看的是完整引用，远程没有 integration，退回 origin/main
      r = pool(w2, ["claim", "1", "feature/n2"]);
      assert.equal(r.code, 0, text(r));
      assert.equal(rev(slotDir(w2, 1), "HEAD"), rev(w2.home, "refs/remotes/origin/main"));
      assert.notEqual(rev(slotDir(w2, 1), "HEAD"), evil);
    } finally {
      cleanup(w2.dir);
    }
  });

  test("极简档（tier.mjs 说 minimal）从 origin/main 起步；读不到档位时按两层处理并提示", () => {
    const tier = path.join(w.home, ".github", "scripts", "tier.mjs");
    mkdirSync(path.dirname(tier), { recursive: true });
    writeFileSync(tier, "export const readTier = () => 'minimal';\nexport const allowsDirectMain = (t) => t === 'minimal';\n", "utf8");
    try {
      claim(w, 4, "feature/m");
      assert.equal(rev(slotDir(w, 4), "HEAD"), rev(w.home, "origin/main"));
    } finally {
      rmFile(tier);
    }
    // 没有 tier.mjs：按两层（origin/integration）并提示
    const r = claim(w, 5, "feature/u");
    assert.match(r.stderr, /读不到档位，按两层处理/);
    assert.equal(rev(slotDir(w, 5), "HEAD"), rev(w.home, "origin/integration"));
    pool(w, ["release", "5", "--abandon"]);
    pool(w, ["release", "4", "--abandon"]);
  });

  test("池位已占：拒绝，不建分支，锁目录不残留", () => {
    const r = pool(w, ["claim", "1", "feature/c"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /先 release/);
    assert.equal(branches(w, "feature/c"), "");
    assert.ok(!existsSync(lockDir(w)));
  });

  test("用法错误一律退出 2，且没有新目录、没有新分支", () => {
    const before = poolEntries(w);
    for (const args of [
      ["claim", "7", "x"], ["claim", "0", "x"], ["claim", "1", "integration"], ["claim", "1", "main"],
      ["claim", "1", "smoke-base"], ["claim", "1", "stage-0"], ["claim", "5", "bad..name"], ["claim", "5", "-x"],
      ["claim", "5", "HEAD"], ["claim", "5", "a..b"], ["claim", "5", "x y"], ["claim", "5"], ["claim"], ["claim", "5", "x", "--bogus"],
      ["claim", "5", "x", "--base"], ["claim", "5", "x", "--base", "elsewhere/x"], ["bogus"], [],
    ]) {
      const r = pool(w, args);
      assert.equal(r.code, 2, `${args.join(" ")} 应退出 2：${text(r)}`);
    }
    const missingEnv = pool(w, ["claim", "5", "feature/env", "--env", path.join(w.dir, "no-such-env")]);
    assert.equal(missingEnv.code, 2, text(missingEnv));
    assert.deepEqual(poolEntries(w), before);
    assert.equal(branches(w, "x"), "");
    assert.equal(branches(w, "feature/env"), "");
    assert.ok(!existsSync(lockDir(w)));
  });

  test("缺失的起点引用立即退出，不建池位、不建分支", () => {
    const r = pool(w, ["claim", "5", "feature/d", "--base", "origin/nope"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /找不到起点/);
    assert.ok(!existsSync(slotDir(w, 5)));
    assert.equal(branches(w, "feature/d"), "");
  });

  test("本地已有同名分支：拒绝", () => {
    git(w.home, "branch", "feature/e");
    const r = pool(w, ["claim", "5", "feature/e"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /已在本地存在或被别处检出/);
    assert.ok(!existsSync(slotDir(w, 5)));
    git(w.home, "branch", "-D", "feature/e");
  });

  test("autocrlf 为 true 或 input 时拒绝", () => {
    try {
      for (const value of ["true", "input"]) {
        git(w.home, "config", "core.autocrlf", value);
        const r = pool(w, ["claim", "5", "feature/f"]);
        assert.equal(r.code, 1, `${value}: ${text(r)}`);
        assert.match(text(r), /git config core\.autocrlf false/);
        assert.ok(!existsSync(slotDir(w, 5)));
        assert.equal(branches(w, "feature/f"), "");
      }
    } finally {
      git(w.home, "config", "core.autocrlf", "false");
    }
  });

  test("local/ 没被忽略时拒绝", () => {
    // 夹具靠 .gitignore 忽略 local/；把工作树里的 .gitignore 临时改掉
    const gi = path.join(w.home, ".gitignore");
    const saved = readFileSync(gi, "utf8");
    writeFileSync(gi, saved.replace("/local/\n", ""), "utf8");
    try {
      const r = pool(w, ["claim", "5", "feature/ig"]);
      assert.equal(r.code, 1, text(r));
      assert.match(text(r), /local\/ 没有被 Git 忽略/);
      assert.ok(!existsSync(slotDir(w, 5)));
    } finally {
      writeFileSync(gi, saved, "utf8");
    }
  });

  test("锁：别的 pool.sh 在运行时拒绝；删掉锁目录后重跑成功，结束后锁目录消失", () => {
    mkdirSync(lockDir(w));
    writeFileSync(path.join(lockDir(w), "owner"), "pid=1 cmd=claim time=x\n", "utf8");
    const r = pool(w, ["claim", "6", "feature/h"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /另一个 pool\.sh 正在运行（pid=1 cmd=claim/);
    assert.ok(existsSync(lockDir(w)), "别人的锁不能被我们删掉");
    assert.ok(!existsSync(slotDir(w, 6)));
    const rel = pool(w, ["release", "1"]);
    assert.equal(rel.code, 1, text(rel));
    assert.match(text(rel), /另一个 pool\.sh 正在运行/);
    rmDir(lockDir(w));
    claim(w, 6, "feature/h");
    assert.ok(!existsSync(lockDir(w)));
  });

  test("在池位或嵌套克隆里运行：拒绝", () => {
    const inSlot = pool(w, ["claim", "5", "x/y"], { cwd: slotDir(w, 1) });
    assert.equal(inSlot.code, 1, text(inSlot));
    assert.match(text(inSlot), /只能在主副本根目录运行/);
    const run = path.join(w.home, "local", "run");
    git(w.home, "clone", "--quiet", w.origin, run);
    for (const args of [["release", "1"], ["claim", "5", "x/y"], ["status"]]) {
      const r = pool(w, args, { cwd: run });
      assert.equal(r.code, 1, `${args.join(" ")}：${text(r)}`);
      assert.match(text(r), /只能在主副本根目录运行/);
    }
    assert.ok(existsSync(slotDir(w, 1)), "拒绝时池位不能动");
    rmDir(run);
  });

  test("在子目录运行：被页眉拦下", () => {
    const r = pool(w, ["status"], { cwd: path.join(w.home, "src") });
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /请在仓库（或工作树）的根目录运行本脚本。/);
  });

  test("准备环境一步：没有地基时 prepare 退出 1，信息是原脚本那句", () => {
    const r = pool(w, ["prepare", "."], { cwd: slotDir(w, 1) });
    assert.equal(r.code, 1, text(r));
    assert.match(r.stderr, /请在已同步地基、锁文件、环境校验脚本和 Cezar 脚本的工作树根目录运行。/);
    assert.ok(!existsSync(path.join(slotDir(w, 1), ".env.local")));
  });

  test("status：首行注明上次 fetch，表头加六行；占用与空闲都列出", () => {
    const r = pool(w, ["status"]);
    assert.equal(r.code, 0, text(r));
    const lines = r.stdout.trimEnd().split("\n");
    assert.match(lines[0], /上次 fetch/);
    assert.equal(lines[1], "池位\t状态\t分支\t提交\t领用记录\t结论");
    assert.equal(lines.length, 8);
    const row = (n) => lines[1 + n].split("\t");
    assert.equal(row(1)[0], "1");
    assert.equal(row(1)[1], "占用");
    assert.equal(row(1)[2], "feature/a");
    assert.equal(row(1)[3], S1.slice(0, 8));
    assert.equal(row(1)[4], "有（feature/a）");
    assert.match(row(1)[5], /还没有 PR/);
    assert.equal(row(4)[1], "空闲");
    assert.equal(row(4)[2], "-");
    assert.equal(row(4)[4], "无");
    for (const l of lines.slice(2)) assert.equal(l.split("\t").length, 6, l);
  });

  test("check：池位里通过；给错分支、错提交号、没有记录都不通过", () => {
    const ok = pool(w, ["check", "feature/a", S1], { cwd: slotDir(w, 1) });
    assert.equal(ok.code, 0, text(ok));
    assert.match(ok.stdout, new RegExp(`池位 1 核对通过：feature/a ${S1.slice(0, 8)}`));
    const noSha = pool(w, ["check", "feature/a"], { cwd: slotDir(w, 1) });
    assert.equal(noSha.code, 0, text(noSha));
    const wrongSha = pool(w, ["check", "feature/a", "0".repeat(40)], { cwd: slotDir(w, 1) });
    assert.equal(wrongSha.code, 1, text(wrongSha));
    const wrongBranch = pool(w, ["check", "feature/zzz", S1], { cwd: slotDir(w, 1) });
    assert.equal(wrongBranch.code, 1, text(wrongBranch));
    assert.match(text(wrongBranch), /当前分支是「feature\/a」/);
    const usage = pool(w, ["check"], { cwd: slotDir(w, 1) });
    assert.equal(usage.code, 2, text(usage));
    // 记录里的分支被改成别的：没给提交号时不通过
    const file = claimFile(w, 1);
    const saved = readFileSync(file, "utf8");
    writeFileSync(file, saved.replace("branch=feature/a", "branch=feature/other"), "utf8");
    const mismatch = pool(w, ["check", "feature/a"], { cwd: slotDir(w, 1) });
    assert.equal(mismatch.code, 1, text(mismatch));
    writeFileSync(file, saved, "utf8");
    // 起点不是 HEAD 的祖先：不通过
    writeFileSync(file, saved.replace(/start=[0-9a-f]+/, "start=" + rev(w.home, "origin/main").replace(/^./, "f")), "utf8");
    const notAncestor = pool(w, ["check", "feature/a"], { cwd: slotDir(w, 1) });
    assert.equal(notAncestor.code, 1, text(notAncestor));
    writeFileSync(file, saved, "utf8");
    // 没有领用记录：没给提交号时不通过，给了提交号仍通过
    rmFile(file);
    const noRecord = pool(w, ["check", "feature/a"], { cwd: slotDir(w, 1) });
    assert.equal(noRecord.code, 1, text(noRecord));
    writeFileSync(file, saved, "utf8");
  });

  test("check 在主副本里运行：拒绝", () => {
    const r = pool(w, ["check", "feature/a", S1]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /check 要在池位目录里运行/);
  });

  test("check 在池位目录之外的工作树里运行：拒绝", () => {
    const other = path.join(w.dir, "other-tree");
    git(w.home, "worktree", "add", "--quiet", "-b", "feature/other-tree", other, "origin/main");
    try {
      const r = pool(w, ["check", "feature/other-tree"], { cwd: other });
      assert.equal(r.code, 1, text(r));
      assert.match(text(r), /这里不是主副本下 local\/pool\/1 到 6 的池位/);
    } finally {
      git(w.home, "worktree", "remove", "--force", other);
      git(w.home, "branch", "-D", "feature/other-tree");
    }
  });

  test("Windows：用不同大小写的主副本路径领池位并核对", { skip: process.platform !== "win32" }, () => {
    const swapped = swapCase(w.home);
    assert.notEqual(swapped, w.home);
    const r = pool(w, ["claim", "5", "feature/w"], { cwd: swapped });
    assert.equal(r.code, 0, text(r));
    const slot = slotDir(w, 5);
    const c = pool(w, ["check", "feature/w", rev(slot, "HEAD")], { cwd: swapCase(slot) });
    assert.equal(c.code, 0, text(c));
    const rel = pool(w, ["release", "5", "--abandon"], { cwd: swapped });
    assert.equal(rel.code, 0, text(rel));
  });

  test("不写 GitHub：假 gh 的每次调用都以 pr list 开头", () => {
    pool(w, ["release", "1"]);
    pool(w, ["status"]);
    for (const call of w.gh.calls()) assert.ok(call.startsWith("pr list"), call);
  });
});

// 起点与档位：用真实的 tier.mjs（复制自被测模板），不用 `readTier = () => 'minimal'` 这样的替身。
// 替身不看参数，抓不到"档位从简写 origin/main 读、同名的本地标签或分支改了档位"这条路径。
const REAL_TIER_FILES = ["tier.mjs", "change-classes.mjs", "migration-sql.mjs", "path-pattern.mjs"];

function installRealTier(world) {
  const from = path.join(templateRoot(), ".github", "scripts");
  const to = path.join(world.home, ".github", "scripts");
  mkdirSync(to, { recursive: true });
  for (const file of REAL_TIER_FILES) copyFileSync(path.join(from, file), path.join(to, file));
}

// 在 origin/main 上提交一个 docs/tier.md（tier: <kind>）；返回提交号。文件内容和上一次相同时也照样产生新提交（--allow-empty），各用例之间不依赖先后顺序。
function pushTierOnMain(world, kind) {
  git(world.seed, "fetch", "--quiet", "origin");
  git(world.seed, "switch", "--quiet", "-C", "main", "origin/main");
  mkdirSync(path.join(world.seed, "docs"), { recursive: true });
  writeFileSync(path.join(world.seed, "docs", "tier.md"), `# 档位\n\ntier: ${kind}\n`, "utf8");
  git(world.seed, "add", "docs/tier.md");
  git(world.seed, "commit", "--quiet", "--allow-empty", "-m", `seed: tier ${kind}`);
  git(world.seed, "push", "--quiet", "origin", "main");
  return rev(world.seed, "HEAD");
}

// 远程上放一个基于 origin/main 的提交，docs/tier.md 写成 <kind>；只用来造同名的标签或本地分支。返回提交号。
function pushFakeTier(world, name, kind) {
  git(world.seed, "fetch", "--quiet", "origin");
  git(world.seed, "switch", "--quiet", "-C", name, "origin/main");
  mkdirSync(path.join(world.seed, "docs"), { recursive: true });
  writeFileSync(path.join(world.seed, "docs", "tier.md"), `# 档位\n\ntier: ${kind}\n`, "utf8");
  git(world.seed, "add", "docs/tier.md");
  git(world.seed, "commit", "--quiet", "--allow-empty", "-m", `seed: fake tier ${kind}`);
  git(world.seed, "push", "--quiet", "origin", name);
  const sha = rev(world.seed, "HEAD");
  git(world.seed, "switch", "--quiet", "main");
  return sha;
}

describe("pool.sh 起点与档位（真实的 tier.mjs）", { skip: skipReason() }, () => {
  let w;
  before(() => {
    w = newWorld("realtier");
    installRealTier(w);
  });
  after(() => { if (w) cleanup(w.dir); });

  test("真实读取器：档位按 origin/main 上的 docs/tier.md 选起点（standard → integration，minimal → main）", () => {
    const standard = pushTierOnMain(w, "standard");
    let r = claim(w, 1, "feature/t-std");
    assert.match(r.stdout, /起点 origin\/integration /);
    assert.equal(rev(slotDir(w, 1), "HEAD"), rev(w.home, "refs/remotes/origin/integration"));
    assert.doesNotMatch(r.stderr, /读不到档位/);
    assert.equal(pool(w, ["release", "1", "--abandon"]).code, 0);
    const minimal = pushTierOnMain(w, "minimal");
    assert.notEqual(minimal, standard);
    r = claim(w, 1, "feature/t-min");
    assert.match(r.stdout, /起点 origin\/main /);
    assert.equal(rev(slotDir(w, 1), "HEAD"), minimal);
    assert.equal(pool(w, ["release", "1", "--abandon"]).code, 0);
  });

  test("同名的本地标签、本地分支不能改变档位判定，也不能改变起点（真实读取器）", () => {
    // 远程：main 是 standard；假提交 F 的 docs/tier.md 写成 minimal。本地造一个叫 origin/main 的标签或分支指向 F：
    // 简写 origin/main 先匹配标签（再是本地分支），读到 minimal 就会从 origin/main 起步、把环境文件交给错的提交。
    const real = pushTierOnMain(w, "standard");
    const fake = pushFakeTier(w, "evil/tier-min", "minimal");
    git(w.home, "fetch", "--quiet", "origin");
    assert.notEqual(real, fake);
    const integration = rev(w.home, "refs/remotes/origin/integration");
    for (const [kind, make, drop] of [
      ["标签", () => git(w.home, "tag", "origin/main", fake), () => git(w.home, "tag", "-d", "origin/main")],
      ["本地分支", () => git(w.home, "branch", "origin/main", fake), () => git(w.home, "branch", "-D", "origin/main")],
    ]) {
      make();
      try {
        // 前提：简写确实被同名引用劫持了（否则这条用例什么也没证明）
        assert.equal(rev(w.home, "origin/main"), fake, `${kind}：简写 origin/main 应指向假提交`);
        assert.match(git(w.home, "show", "origin/main:docs/tier.md"), /tier: minimal/);
        const r = claim(w, 1, "feature/hijack");
        assert.match(r.stdout, /起点 origin\/integration /, `${kind}：${text(r)}`);
        assert.equal(rev(slotDir(w, 1), "HEAD"), integration, `${kind}：起点必须是真正的 origin/integration`);
        assert.doesNotMatch(r.stderr, /读不到档位/, kind);
        assert.equal(pool(w, ["release", "1", "--abandon"]).code, 0);
      } finally {
        drop();
      }
    }
    // 反过来：远程 main 是 minimal，同名引用指向写着 standard 的提交：起点仍是真正的 origin/main
    const realMin = pushTierOnMain(w, "minimal");
    const fakeStd = pushFakeTier(w, "evil/tier-std", "standard");
    git(w.home, "fetch", "--quiet", "origin");
    for (const [kind, make, drop] of [
      ["标签", () => git(w.home, "tag", "origin/main", fakeStd), () => git(w.home, "tag", "-d", "origin/main")],
      ["本地分支", () => git(w.home, "branch", "origin/main", fakeStd), () => git(w.home, "branch", "-D", "origin/main")],
    ]) {
      make();
      try {
        assert.match(git(w.home, "show", "origin/main:docs/tier.md"), /tier: standard/);
        const r = claim(w, 1, "feature/hijack2");
        assert.match(r.stdout, /起点 origin\/main /, `${kind}：${text(r)}`);
        assert.equal(rev(slotDir(w, 1), "HEAD"), realMin, `${kind}：起点必须是真正的 origin/main`);
        assert.equal(pool(w, ["release", "1", "--abandon"]).code, 0);
      } finally {
        drop();
      }
    }
  });

  test("sync-home 选目标读的也是精确的 origin/main 提交：同名的本地标签不能让它改跟 integration", () => {
    // 远程 main 是 minimal（极简档，主副本该跟 main）；integration 有没并入 main 的提交。本地标签 origin/main 指向写着 standard 的假提交：
    // 简写读到 standard 就会判成两层档、改跟 integration，把主副本切走。
    for (const file of REAL_TIER_FILES) {
      const exclude = path.join(w.home, ".git", "info", "exclude");
      mkdirSync(path.dirname(exclude), { recursive: true });
      writeFileSync(exclude, `${readFileSyncSafe(exclude)}/.github/scripts/${file}\n`, "utf8");
    }
    const real = pushTierOnMain(w, "minimal");
    const fakeStd = pushFakeTier(w, "evil/sync-std", "standard");
    git(w.home, "fetch", "--quiet", "origin");
    assert.equal(git(w.home, "symbolic-ref", "--short", "HEAD").trim(), "main");
    git(w.home, "tag", "origin/main", fakeStd);
    try {
      assert.match(git(w.home, "show", "origin/main:docs/tier.md"), /tier: standard/);
      const r = pool(w, ["sync-home"]);
      assert.equal(r.code, 0, text(r));
      assert.equal(git(w.home, "symbolic-ref", "--short", "HEAD").trim(), "main", "主副本仍跟 main：" + text(r));
      assert.equal(rev(w.home, "HEAD"), real);
      assert.match(r.stdout, /主副本已快进：main /);
      assert.doesNotMatch(text(r), /读不到档位/);
    } finally {
      git(w.home, "tag", "-d", "origin/main");
    }
  });

  test("远程引用不存在时不回退：本地分支叫 refs/remotes/origin/integration 也不能充当起点", () => {
    // 远程没有 integration，但本地有个分支，名字恰好是完整引用名 refs/remotes/origin/integration（refs/heads/refs/remotes/origin/integration）。
    // 只用 git rev-parse 完整引用名解析时，引用不存在会退回按这个本地分支解析；remote_commit 用 show-ref --verify 一步精确读取，不会。
    const w2 = newWorld("noint2", { integration: false });
    try {
      const evil = pushFakeTier(w2, "evil/base2", "minimal");
      git(w2.home, "fetch", "--quiet", "origin");
      git(w2.home, "branch", "refs/remotes/origin/integration", evil);
      assert.equal(rev(w2.home, "refs/remotes/origin/integration^{commit}"), evil, "前提：只靠 rev-parse 会解析到这个本地分支");
      let r = pool(w2, ["claim", "1", "feature/n", "--base", "origin/integration"]);
      assert.equal(r.code, 1, text(r));
      assert.match(text(r), /找不到起点 origin\/integration/);
      assert.ok(!existsSync(slotDir(w2, 1)));
      r = pool(w2, ["claim", "1", "feature/n2"]);
      assert.equal(r.code, 0, text(r));
      assert.equal(rev(slotDir(w2, 1), "HEAD"), rev(w2.home, "refs/remotes/origin/main"));
      assert.notEqual(rev(slotDir(w2, 1), "HEAD"), evil);
    } finally {
      cleanup(w2.dir);
    }
  });

  test("每个远程引用只读一次：显式 --base origin/main 不再读第二次 origin/main；origin/main 第一次没读到时 read_tier 也不再读", () => {
    // 假 git 记下每一次 git show-ref --verify -- refs/remotes/<名>（remote_commit 读引用就是这一条命令）。
    const w3 = newWorld("oneread");
    try {
      const bin = fakeGitLog(path.join(w3.dir, "fakegit-oneread"));
      const log = () => readFileSyncSafe(path.join(bin, "git-calls.log"));
      // ① 显式 --base origin/main：origin/main 读一次（旧写法：开头读一次、选起点又读一次 = 2 次），起点就是那一次读到的提交
      let r = pool(w3, ["claim", "1", "feature/one", "--base", "origin/main", "--no-prepare"], { pathPrepend: [bin, w3.gh.bin] });
      assert.equal(r.code, 0, text(r));
      assert.match(r.stdout, /起点 origin\/main /);
      assert.equal(refReads(bin, "origin/main"), 1, log());
      assert.equal(refReads(bin, "origin/feature/one"), 1, log());
      assert.equal(rev(slotDir(w3, 1), "HEAD"), rev(w3.home, "refs/remotes/origin/main"));
      // ② 默认起点：origin/main、origin/<分支>、origin/integration 各读一次（档位读的是读到的那个 origin/main 提交）
      rmFile(path.join(bin, "git-calls.log"));
      r = pool(w3, ["claim", "2", "feature/two", "--no-prepare"], { pathPrepend: [bin, w3.gh.bin] });
      assert.equal(r.code, 0, text(r));
      assert.equal(refReads(bin, "origin/main"), 1, log());
      assert.equal(refReads(bin, "origin/feature/two"), 1, log());
      assert.equal(refReads(bin, "origin/integration"), 1, log());
      // ③ origin/main 第一次就读不到（远程把它删了）：read_tier 收到空串就按读不到档位处理，不再读第二次 origin/main
      git(w3.origin, "update-ref", "-d", "refs/heads/main");
      rmFile(path.join(bin, "git-calls.log"));
      r = pool(w3, ["claim", "3", "feature/three", "--no-prepare"], { pathPrepend: [bin, w3.gh.bin] });
      assert.equal(r.code, 0, text(r));
      assert.match(r.stderr, /读不到档位，按两层处理/);
      assert.match(r.stdout, /起点 origin\/integration /);
      assert.equal(refReads(bin, "origin/main"), 1, log());
    } finally {
      cleanup(w3.dir);
    }
  });
});

describe("pool.sh release", { skip: skipReason() }, () => {
  let w;
  before(() => { w = newWorld("release"); });
  after(() => { if (w) cleanup(w.dir); });

  const commitIn = (slot, message = "work") => {
    git(slot, "commit", "--quiet", "--allow-empty", "-m", message);
    return rev(slot, "HEAD");
  };

  test("干净且已合并：回收目录和本地分支，先备份 local/，不动远程", () => {
    claim(w, 1, "feature/a");
    const slot = slotDir(w, 1);
    for (const rel of ["node_modules/x/a", ".env.local", ".next/b", "local/shot.txt"]) {
      mkdirSync(path.dirname(path.join(slot, rel)), { recursive: true });
      writeFileSync(path.join(slot, rel), "x\n", "utf8");
    }
    const head = rev(slot, "HEAD");
    w.gh.setPr("feature/a", [prRow(7, "MERGED", false, "feature/a", head)]);
    const remoteBefore = git(w.home, "ls-remote", "origin");
    const st = pool(w, ["status"]);
    assert.match(st.stdout, /1\t可回收\tfeature\/a\t[0-9a-f]{8}\t有（feature\/a）\tPR #7 已结束/);
    const r = pool(w, ["release", "1"]);
    assert.equal(r.code, 0, text(r));
    assert.match(r.stdout, /已回收池位 1/);
    assert.ok(!existsSync(slot), "池位目录应已删除");
    assert.equal(branches(w, "feature/a"), "");
    const archives = readdirSync(path.join(w.home, "local", "pool-archive"));
    assert.equal(archives.length, 1);
    assert.match(archives[0], /^1-\d{8}T\d{6}Z$/);
    assert.equal(readFileSync(path.join(w.home, "local", "pool-archive", archives[0], "local", "shot.txt"), "utf8"), "x\n");
    assert.equal(git(w.home, "ls-remote", "origin"), remoteBefore);
    assert.ok(!existsSync(claimFile(w, 1)));
    assert.ok(!existsSync(lockDir(w)));
    // 删除前给最后核对过的提交建了保留引用 refs/pool-backup/<时间>-<池位>：指向被回收的 HEAD，输出里打印，备份目录里记着，不自动删
    const keeps = keepRefs(w);
    assert.equal(keeps.length, 1, keeps.join("\n"));
    assert.match(keeps[0].ref, /^refs\/pool-backup\/\d{8}T\d{6}Z-1$/);
    assert.equal(keeps[0].oid, head);
    assert.ok(r.stdout.includes(keeps[0].ref), r.stdout);
    const note = readFileSync(path.join(w.home, "local", "pool-archive", archives[0], "pool-backup-ref.txt"), "utf8");
    assert.ok(note.includes(`ref=${keeps[0].ref}\n`) && note.includes(`commit=${head}\n`) && note.includes("branch=feature/a\n"), note);
    // 同一路径可以再领
    claim(w, 1, "feature/a2");
    w.gh.setPr("feature/a2", [prRow(8, "CLOSED", false, "feature/a2", rev(slot, "HEAD"))]);
    const r2 = pool(w, ["release", "1"]);
    assert.equal(r2.code, 0, text(r2));
    assert.equal(readdirSync(path.join(w.home, "local", "pool-archive")).length, 1, "没有 local/ 时不产生备份");
    assert.equal(keepRefs(w).length, 2, "没有备份目录时也建保留引用，名字只在输出里");
    assert.ok(r2.stdout.includes(keepRefs(w)[1].ref), r2.stdout);
  });

  // 判空不许依赖 `$(ls -A …)`（M7B 3.5 修复 3）：local/ 里唯一的文件名是换行符时，GNU ls 的非终端输出只有换行，命令替换会去掉它，
  // 被判成"空"，备份被跳过，git worktree remove 连同被忽略的文件一起删。Windows 建不了这种文件名，所以先用假 ls（只输出一个换行）在所有平台复现，
  // 再加一个真文件名的用例（仅 Linux、macOS）。
  test("local/ 里的文件名让 ls 只输出换行（假 ls）：照样先备份再回收；备份失败（假 cp 退出 1）则不删目录、不删分支", () => {
    const fakeBin = (name, body) => {
      const dir = path.join(w.dir, `fake-${name}-nl`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, name), ["#!/usr/bin/env bash", body, ""].join("\n"), "utf8");
      chmodSync(path.join(dir, name), 0o755);
      return dir;
    };
    const lsBin = fakeBin("ls", "printf '\\n'");
    const cpBin = fakeBin("cp", "exit 1");
    for (const [label, branch, pr, prepend, ok] of [
      ["备份失败", "feature/nl-fail", 90, [cpBin, lsBin], false],
      ["备份成功", "feature/nl-ok", 91, [lsBin], true],
    ]) {
      claim(w, 3, branch);
      const slot = slotDir(w, 3);
      mkdirSync(path.join(slot, "local"), { recursive: true });
      writeFileSync(path.join(slot, "local", "only.txt"), "唯一的文件\n", "utf8");
      const head = rev(slot, "HEAD");
      w.gh.setPr(branch, [prRow(pr, "MERGED", false, branch, head)]);
      const archivesBefore = existsSync(path.join(w.home, "local", "pool-archive")) ? readdirSync(path.join(w.home, "local", "pool-archive")) : [];
      const r = pool(w, ["release", "3"], { pathPrepend: [...prepend, w.gh.bin] });
      if (ok) {
        assert.equal(r.code, 0, `${label}：${text(r)}`);
        assert.ok(!existsSync(slot), label);
        const archives = readdirSync(path.join(w.home, "local", "pool-archive")).filter((a) => !archivesBefore.includes(a));
        assert.equal(archives.length, 1, `${label}：判成空会跳过备份`);
        assert.equal(readFileSync(path.join(w.home, "local", "pool-archive", archives[0], "local", "only.txt"), "utf8"), "唯一的文件\n");
      } else {
        assert.equal(r.code, 1, `${label}：${text(r)}`);
        assert.match(text(r), /池位里的 local\/ 备份失败，没删/, label);
        assert.ok(existsSync(path.join(slot, "local", "only.txt")), `${label}：local/ 里的文件必须还在`);
        assert.notEqual(branches(w, branch), "", `${label}：本地分支不能删`);
        assert.ok(existsSync(claimFile(w, 3)), label);
        assert.ok(!existsSync(lockDir(w)), label);
        const again = pool(w, ["release", "3"]);   // 现场没动，换回真 cp 可以正常回收（也清掉池位给下一轮用）
        assert.equal(again.code, 0, text(again));
      }
    }
  });

  test("local/ 里唯一的文件名是换行符（真文件，仅 Linux、macOS）：备份完整，再回收", { skip: process.platform === "win32" ? "Windows 建不了名字含换行的文件（假 ls 用例已覆盖同一判空缺陷）" : false }, () => {
    claim(w, 3, "feature/nl-real");
    const slot = slotDir(w, 3);
    mkdirSync(path.join(slot, "local"), { recursive: true });
    writeFileSync(path.join(slot, "local", "\n"), "换行名\n", "utf8");
    const head = rev(slot, "HEAD");
    w.gh.setPr("feature/nl-real", [prRow(92, "MERGED", false, "feature/nl-real", head)]);
    const before = readdirSync(path.join(w.home, "local", "pool-archive"));
    const r = pool(w, ["release", "3"]);
    assert.equal(r.code, 0, text(r));
    assert.ok(!existsSync(slot));
    const archives = readdirSync(path.join(w.home, "local", "pool-archive")).filter((a) => !before.includes(a));
    assert.equal(archives.length, 1);
    assert.equal(readFileSync(path.join(w.home, "local", "pool-archive", archives[0], "local", "\n"), "utf8"), "换行名\n");
  });

  test("本地落后于 PR（PR 的最后提交是本地 HEAD 的后代）：照样回收", () => {
    claim(w, 2, "feature/lag");
    const slot = slotDir(w, 2);
    const head = rev(slot, "HEAD");
    const ahead = pushBranch(w, "feature/lag", head);
    w.gh.setPr("feature/lag", [prRow(9, "MERGED", false, "feature/lag", ahead)]);
    const r = pool(w, ["release", "2"]);
    assert.equal(r.code, 0, text(r));
    assert.ok(!existsSync(slot));
    assert.equal(branches(w, "feature/lag"), "");
  });

  test("只认同仓库、同分支的 PR：跨仓库的行、别的分支名的行都当没有 PR", () => {
    claim(w, 3, "feature/x");
    const slot = slotDir(w, 3);
    const head = rev(slot, "HEAD");
    for (const rows of [
      [prRow(1, "MERGED", true, "feature/x", head)],
      [prRow(2, "MERGED", false, "feature/other", head)],
      [prRow(3, "OPEN", true, "feature/x", head), prRow(4, "OPEN", false, "feature/y", head)],
    ]) {
      w.gh.setPr("feature/x", rows);
      const r = pool(w, ["release", "3"]);
      assert.equal(r.code, 1, text(r));
      assert.match(text(r), /还没有 PR/);
      assert.ok(existsSync(slot));
    }
    // 格式不对的行：当作查不到
    w.gh.setPr("feature/x", ["garbage line"]);
    const bad = pool(w, ["release", "3"]);
    assert.equal(bad.code, 1, text(bad));
    assert.match(text(bad), /查不到 PR 状态/);
    w.gh.setPr("feature/x", [prRow(5, "WHATEVER", false, "feature/x", head)]);
    assert.match(text(pool(w, ["release", "3"])), /查不到 PR 状态/);
    // 查不到 PR 状态时 --abandon 也不回收；PR 状态清楚（没有 PR）且没有新提交时才可以放弃
    assert.equal(pool(w, ["release", "3", "--abandon"]).code, 1);
    w.gh.setPr("feature/x", []);
    assert.equal(pool(w, ["release", "3", "--abandon"]).code, 0, "没有新提交的试装可以放弃");
  });

  test("有未提交改动、进行中的合并、保护分支：一律不回收，目录还在", () => {
    // 未提交改动：已跟踪文件被改、新文件、暂存区；PR 已合并也不回收，--abandon 也不回收
    claim(w, 4, "feature/dirty");
    const slot4 = slotDir(w, 4);
    w.gh.setPr("feature/dirty", [prRow(10, "MERGED", false, "feature/dirty", rev(slot4, "HEAD"))]);
    for (const kind of ["modified", "untracked", "staged"]) {
      if (kind === "modified") writeFileSync(path.join(slot4, "README.md"), "changed\n", "utf8");
      else writeFileSync(path.join(slot4, "new.txt"), "new\n", "utf8");
      if (kind === "staged") git(slot4, "add", "new.txt");
      for (const args of [["release", "4"], ["release", "4", "--abandon"]]) {
        const r = pool(w, args);
        assert.equal(r.code, 1, `${kind} ${args.join(" ")}：${text(r)}`);
        assert.match(text(r), /有未提交改动，绝不动/);
        assert.ok(existsSync(slot4));
      }
      git(slot4, "reset", "--quiet", "--hard");
      git(slot4, "clean", "-fdq");
    }
    assert.equal(pool(w, ["release", "4"]).code, 0, "清理之后可以回收");
    // 进行中的合并
    claim(w, 5, "feature/merging");
    const slot5 = slotDir(w, 5);
    w.gh.setPr("feature/merging", [prRow(11, "MERGED", false, "feature/merging", rev(slot5, "HEAD"))]);
    const mergeHead = git(slot5, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD").trim();
    writeFileSync(mergeHead, rev(slot5, "HEAD") + "\n", "utf8");
    for (const args of [["release", "5"], ["release", "5", "--abandon"]]) {
      const r = pool(w, args);
      assert.equal(r.code, 1, text(r));
      assert.match(text(r), /有进行中的合并或变基/);
      assert.ok(existsSync(slot5));
    }
    rmFile(mergeHead);
    assert.equal(pool(w, ["release", "5"]).code, 0);
    // 保护分支：池位里检出了 integration（本地没有同名分支，建得出来）
    claim(w, 6, "feature/prot");
    const slot6 = slotDir(w, 6);
    git(slot6, "switch", "--quiet", "-c", "integration");
    w.gh.setPr("integration", [prRow(12, "MERGED", false, "integration", rev(slot6, "HEAD"))]);
    for (const args of [["release", "6"], ["release", "6", "--abandon"]]) {
      const r = pool(w, args);
      assert.equal(r.code, 1, text(r));
      assert.match(text(r), /检出的是保护分支/);
      assert.ok(existsSync(slot6));
    }
    git(slot6, "switch", "--quiet", "feature/prot");
    git(slot6, "branch", "-D", "integration");
    assert.equal(pool(w, ["release", "6", "--abandon"]).code, 0);
  });

  test("没有 PR、PR 开着、本地有没进 PR 的提交、gh 失败：都不回收，说明各不相同", () => {
    claim(w, 1, "feature/s1");
    const slot = slotDir(w, 1);
    const head = rev(slot, "HEAD");
    // 没有 PR
    let r = pool(w, ["release", "1"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /还没有 PR/);
    // PR 开着
    w.gh.setPr("feature/s1", [prRow(21, "OPEN", false, "feature/s1", head)]);
    r = pool(w, ["release", "1"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /PR #21 还开着/);
    // 开着的 PR 和已合并的旧 PR 并存：开着的优先
    w.gh.setPr("feature/s1", [prRow(20, "MERGED", false, "feature/s1", head), prRow(21, "OPEN", false, "feature/s1", head)]);
    assert.match(text(pool(w, ["release", "1"])), /PR #21 还开着/);
    // 本地多出没进 PR 的提交
    const newHead = commitIn(slot);
    w.gh.setPr("feature/s1", [prRow(22, "MERGED", false, "feature/s1", head)]);
    r = pool(w, ["release", "1"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /本地有没进 PR 的提交/);
    assert.ok(newHead !== head);
    // gh 失败
    w.gh.failPr("feature/s1");
    r = pool(w, ["release", "1"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /查不到 PR 状态/);
    assert.ok(existsSync(slot));
    // 本地有只在本地的提交：--abandon 也不回收
    w.gh.setPr("feature/s1", [prRow(22, "MERGED", false, "feature/s1", head)]);
    r = pool(w, ["release", "1", "--abandon"]);
    assert.equal(r.code, 1, text(r));
    assert.ok(existsSync(slot));
    git(slot, "reset", "--quiet", "--hard", head);
    assert.equal(pool(w, ["release", "1", "--abandon"]).code, 0);
  });

  test("判定之后状态变了：回收前复核，不删目录也不删分支", () => {
    claim(w, 2, "feature/race");
    const slot = slotDir(w, 2);
    const old = rev(slot, "HEAD");
    // 自定义假 gh：被调用时往池位里提交一次，再说 MERGED <旧 HEAD>
    const bin = path.join(w.dir, "racegh");
    mkdirSync(bin, { recursive: true });
    const script = [
      "#!/usr/bin/env bash",
      `git -C '${slot.replaceAll("\\", "/")}' -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit --quiet --allow-empty -m race`,
      `printf '%s\\n' $'30\\tMERGED\\tfalse\\tfeature/race\\t${old}'`,
      "",
    ].join("\n");
    writeFileSync(path.join(bin, "gh"), script, "utf8");
    chmodSync(path.join(bin, "gh"), 0o755);
    const r = pool(w, ["release", "2"], { pathPrepend: [bin] });
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /回收前状态变了/);
    assert.ok(existsSync(slot));
    assert.notEqual(branches(w, "feature/race"), "");
    assert.notEqual(rev(slot, "HEAD"), old);
    git(slot, "reset", "--quiet", "--hard", old);
    assert.equal(pool(w, ["release", "2", "--abandon"]).code, 0);
  });

  test("备份期间池位里的会话提交、切换 HEAD、改文件：删除前再核对，不删目录也不删分支", () => {
    const cases = [
      ["提交", (sh) => `${gitIn(sh)} commit --quiet --allow-empty -m during-backup`, (slot, old) => git(slot, "reset", "--quiet", "--hard", old)],
      ["切到游离 HEAD", (sh) => `${gitIn(sh)} switch --quiet --detach origin/main`, (slot, old, branch) => git(slot, "switch", "--quiet", branch)],
      ["写未跟踪文件", (sh) => `printf 'late\\n' > '${sh}/late.txt'`, (slot) => rmFile(path.join(slot, "late.txt"))],
      ["改已跟踪文件", (sh) => `printf 'changed\\n' > '${sh}/README.md'`, (slot) => git(slot, "checkout", "--quiet", "--", "README.md")],
    ];
    cases.forEach(([label, action, restore], i) => {
      const branch = `feature/bk${i}`;
      claim(w, 2, branch);
      const slot = slotDir(w, 2);
      mkdirSync(path.join(slot, "local"), { recursive: true });
      writeFileSync(path.join(slot, "local", "shot.txt"), "x\n", "utf8");
      const old = rev(slot, "HEAD");
      w.gh.setPr(branch, [prRow(70 + i, "MERGED", false, branch, old)]);
      const bin = fakeCp(path.join(w.dir, `fakecp${i}`), action(slot.replaceAll("\\", "/")));
      const r = pool(w, ["release", "2"], { pathPrepend: [bin, w.gh.bin] });
      assert.equal(r.code, 1, `${label}：${text(r)}`);
      assert.match(text(r), /回收前状态变了（备份之后复核）/, label);
      assert.ok(existsSync(slot), `${label}：目录不能删`);
      assert.ok(existsSync(path.join(slot, "local", "shot.txt")), label);
      assert.notEqual(branches(w, branch), "", `${label}：本地分支不能删`);
      assert.ok(existsSync(claimFile(w, 2)), `${label}：领用记录不能删`);
      assert.ok(!existsSync(lockDir(w)), label);
      // 现场还原后（假 cp 不在 PATH 里）可以正常回收
      restore(slot, old, branch);
      assert.equal(rev(slot, "HEAD"), old, label);
      const again = pool(w, ["release", "2"]);
      assert.equal(again.code, 0, `${label}：${text(again)}`);
      assert.ok(!existsSync(slot), label);
      assert.equal(branches(w, branch), "", label);
    });
  });

  test("复核期间产生提交：状态读完之后、HEAD 读之前池位里提交，不删目录也不删分支，不留保留引用，提交还在", () => {
    // 假 git：第 3 次 `status`（判定、早复核、删除前最后一轮）真 git 跑完之后，先让池位里的会话提交一次，再把状态结果交回。
    // 删除前最后一轮先读状态、再读 HEAD 与分支，所以这次提交能被发现；旧顺序（先读 HEAD 再读状态）读不到它。
    // 游离 HEAD 的池位普通 release 一律不回收，这一例走 --abandon（它同样经过 判定 → 早复核 → 备份 → 删除前最后一轮 三道 status）。
    const cases = [
      ["分支池位", "feature/rc-branch", false],
      ["游离 HEAD 的池位（提交已在远程，--abandon）", "feature/rc-detached", true],
    ];
    cases.forEach(([label, branch, detached], i) => {
      claim(w, 2, branch);
      const slot = slotDir(w, 2);
      if (detached) git(slot, "switch", "--quiet", "--detach", "origin/integration");
      mkdirSync(path.join(slot, "local"), { recursive: true });
      writeFileSync(path.join(slot, "local", "shot.txt"), "x\n", "utf8");
      const old = rev(slot, "HEAD");
      w.gh.setPr(branch, [prRow(80 + i, "MERGED", false, branch, old)]);
      const keepsBefore = keepRefs(w).length;
      const args = detached ? ["release", "2", "--abandon"] : ["release", "2"];
      const bin = fakeGitAtStatus(path.join(w.dir, `fakegit-commit${i}`), 3, (real) =>
        `'${real}' -C '${slot.replaceAll("\\", "/")}' -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit --quiet --allow-empty -m during-recheck`);
      const r = pool(w, args, { pathPrepend: [bin, w.gh.bin] });
      assert.equal(r.code, 1, `${label}：${text(r)}`);
      assert.match(text(r), /回收前状态变了（备份之后复核）/, label);
      assert.ok(existsSync(path.join(bin, "status-count")), `${label}：假 git 应已被调用`);
      assert.ok(existsSync(slot), `${label}：目录不能删`);
      assert.ok(existsSync(path.join(slot, "local", "shot.txt")), label);
      const now = rev(slot, "HEAD");
      assert.notEqual(now, old, `${label}：会话的提交应还在池位里`);
      assert.equal(git(slot, "rev-parse", "HEAD~1").trim(), old, label);
      if (!detached) assert.equal(rev(w.home, `refs/heads/${branch}`), now, `${label}：分支带着新提交`);
      assert.equal(keepRefs(w).length, keepsBefore, `${label}：失败时不留保留引用`);
      assert.ok(!existsSync(headLockPath(slot)), `${label}：失败时放掉 HEAD 锁`);
      assert.ok(existsSync(claimFile(w, 2)), label);
      assert.ok(!existsSync(lockDir(w)), label);
      // 还原后可以回收
      git(slot, "reset", "--quiet", "--hard", old);
      if (!detached) assert.equal(rev(w.home, `refs/heads/${branch}`), old);
      const again = pool(w, args);
      assert.equal(again.code, 0, `${label}：${text(again)}`);
      assert.ok(!existsSync(slot), label);
    });
  });

  test("同一提交上切换分支：只有分支名变了（提交号不变），也不回收，原分支和新分支都留着", () => {
    claim(w, 2, "feature/same-commit");
    const slot = slotDir(w, 2);
    mkdirSync(path.join(slot, "local"), { recursive: true });
    writeFileSync(path.join(slot, "local", "shot.txt"), "x\n", "utf8");
    const old = rev(slot, "HEAD");
    w.gh.setPr("feature/same-commit", [prRow(90, "MERGED", false, "feature/same-commit", old)]);
    const keepsBefore = keepRefs(w).length;
    const bin = fakeCp(path.join(w.dir, "fakecp-switch"), `${gitIn(slot.replaceAll("\\", "/"))} switch --quiet -c feature/same-commit-moved`);
    const r = pool(w, ["release", "2"], { pathPrepend: [bin, w.gh.bin] });
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /回收前状态变了（备份之后复核）/);
    assert.ok(existsSync(slot));
    assert.equal(git(slot, "symbolic-ref", "--short", "HEAD").trim(), "feature/same-commit-moved");
    assert.equal(rev(slot, "HEAD"), old, "提交号没变：只能靠分支比较发现");
    assert.equal(rev(w.home, "refs/heads/feature/same-commit"), old);
    assert.equal(keepRefs(w).length, keepsBefore, "失败时不留保留引用");
    // 切回原分支后可以回收；新建的分支是会话自己的，不归脚本删
    git(slot, "switch", "--quiet", "feature/same-commit");
    assert.equal(pool(w, ["release", "2"]).code, 0);
    assert.equal(branches(w, "feature/same-commit"), "");
    git(w.home, "branch", "-D", "feature/same-commit-moved");
  });

  test("保留引用建不出来：不删池位（D/F 冲突：refs/pool-backup 本身是个引用）", () => {
    // 新世界：这里还没有建过任何保留引用，refs/pool-backup/ 目录还不存在，才能把 refs/pool-backup 建成一个引用
    const w2 = newWorld("keepfail");
    try {
      claim(w2, 2, "feature/keep-fail");
      const slot = slotDir(w2, 2);
      const old = rev(slot, "HEAD");
      w2.gh.setPr("feature/keep-fail", [prRow(91, "MERGED", false, "feature/keep-fail", old)]);
      git(w2.home, "update-ref", "refs/pool-backup", old);
      try {
        const r = pool(w2, ["release", "2"]);
        assert.equal(r.code, 1, text(r));
        assert.match(text(r), /建不出保留引用/);
        assert.ok(existsSync(slot), "建不出保留引用就不删目录");
        assert.notEqual(branches(w2, "feature/keep-fail"), "");
        assert.ok(existsSync(claimFile(w2, 2)));
        assert.ok(!existsSync(lockDir(w2)));
      } finally {
        git(w2.home, "update-ref", "-d", "refs/pool-backup");
      }
      const ok = pool(w2, ["release", "2"]);
      assert.equal(ok.code, 0, "引用建得出来之后可以回收：" + text(ok));
      assert.equal(keepRefs(w2).length, 1);
    } finally {
      cleanup(w2.dir);
    }
  });

  test("开放 PR 被同名分支的大量别的仓库 PR 挤出范围：游离池位仍保留；开放查询满额时按查不到处理，--abandon 也不回收", () => {
    claim(w, 3, "feature/crowd");
    const slot = slotDir(w, 3);
    git(slot, "switch", "--quiet", "--detach", "origin/integration");
    const head = rev(slot, "HEAD");
    const forks = (count, state) => Array.from({ length: count }, (_, i) => prRow(1000 + i, state, true, "feature/crowd", head));
    const own = (number, state = "OPEN") => prRow(number, state, false, "feature/crowd", head);
    const kept = (rows, pattern, label) => {
      w.gh.setPr("feature/crowd", rows);
      const r = pool(w, ["release", "3"]);
      assert.equal(r.code, 1, `${label}：${text(r)}`);
      assert.match(text(r), pattern, label);
      assert.ok(existsSync(slot), `${label}：目录不能删`);
      assert.ok(existsSync(claimFile(w, 3)), label);
    };
    // 旧查询 --state all --limit 30：35 条别的仓库 PR 排在前面，真正开着的 PR 在 30 条之外 → 被当成没有 PR 而回收
    kept([...forks(35, "MERGED"), own(61)], /PR #61 还开着/, "35 条已结束的别的仓库 PR 在前");
    kept([...forks(35, "OPEN"), own(62)], /PR #62 还开着/, "35 条开着的别的仓库 PR 在前");
    // 开放查询的上限是 200：199 条别的仓库 PR 加上它正好 200 行，它在范围内
    kept([...forks(199, "OPEN"), own(63)], /PR #63 还开着/, "199 条在前，它是第 200 行");
    // 200 条别的仓库 PR 排在前面：它在范围之外，查询满额，没法确认没有开放 PR → 查不到，保留
    kept([...forks(200, "OPEN"), own(64)], /查不到 PR 状态/, "200 条在前，它被挤出范围");
    kept([...forks(205, "OPEN")], /查不到 PR 状态/, "205 条别的仓库 PR，没有它");
    // 开放查询满额、真正开着的 PR 被挤出范围，而另查的终态里有一条已合并的旧 PR 刚好对得上 HEAD：不能因为终态对得上就回收
    kept([own(67, "MERGED"), ...forks(200, "OPEN"), own(68)], /查不到 PR 状态/, "旧的已合并 PR 对得上 HEAD，但开着的 PR 被挤出范围");
    assert.equal(pool(w, ["release", "3", "--abandon"]).code, 1, "证据不全时 --abandon 也不回收");
    assert.ok(existsSync(slot));
    // 开放查询完整、没有开放 PR：证据够了，但游离 HEAD 的池位普通 release 一律不回收（说明是游离池位那句）；明说放弃才回收
    w.gh.setPr("feature/crowd", [...forks(150, "OPEN"), own(65, "MERGED")]);
    const ok = pool(w, ["release", "3"]);
    assert.equal(ok.code, 1, text(ok));
    assert.match(text(ok), /游离池位请先把提交落到分支再回收（或 --abandon）/);
    assert.ok(existsSync(slot));
    const okAbandon = pool(w, ["release", "3", "--abandon"]);
    assert.equal(okAbandon.code, 0, text(okAbandon));
    assert.ok(!existsSync(slot));
    // 查询的写法：开放的单独查，limit 200；没有开放 PR 时终态另查（全部状态），不再是一次 --state all --limit 30
    const calls = w.gh.calls().filter((call) => call.includes("--head feature/crowd"));
    assert.ok(calls.some((call) => /--state open --limit 200 /.test(call)), calls.join("\n"));
    assert.ok(calls.some((call) => /--state all --limit 200 /.test(call)), calls.join("\n"));
    assert.ok(!calls.some((call) => /--limit 30( |$)/.test(call)), "不再用 30 条上限");
    // 计划 1f：已确认开着 PR 且提交都已在远程的池位，--abandon 照旧放行并提醒
    git(w.home, "branch", "-D", "feature/crowd");
    claim(w, 3, "feature/crowd");
    git(slot, "switch", "--quiet", "--detach", "origin/integration");
    w.gh.setPr("feature/crowd", [...forks(35, "MERGED"), own(66)]);
    const ab = pool(w, ["release", "3", "--abandon"]);
    assert.equal(ab.code, 0, text(ab));
    assert.match(ab.stdout, /PR #66 还开着，记得关掉/);
    assert.ok(!existsSync(slot));
  });

  test("终态 PR 的查询满额：分支池位找不到匹配就保留（查不到），匹配在范围内才算已结束", () => {
    claim(w, 3, "feature/crowd2");
    const slot = slotDir(w, 3);
    const head = rev(slot, "HEAD");
    const forks = (count) => Array.from({ length: count }, (_, i) => prRow(2000 + i, "MERGED", true, "feature/crowd2", head));
    const own = prRow(70, "MERGED", false, "feature/crowd2", head);
    // 终态查询满额（200 条别的仓库 PR）、同仓库的已合并 PR 被挤到范围之外：说不准，保留
    w.gh.setPr("feature/crowd2", [...forks(200), own]);
    let r = pool(w, ["release", "3"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /查不到 PR 状态/);
    assert.ok(existsSync(slot));
    // 同仓库的已合并 PR 在范围内：照旧回收
    w.gh.setPr("feature/crowd2", [own, ...forks(205)]);
    r = pool(w, ["release", "3"]);
    assert.equal(r.code, 0, text(r));
    assert.ok(!existsSync(slot));
  });

  test("游离 HEAD 的池位：原分支的 PR 还开着或查不到 PR 状态时普通 release 保留，--abandon 只放行开着的", () => {
    claim(w, 3, "feature/det-open");
    const slot = slotDir(w, 3);
    git(slot, "switch", "--quiet", "--detach", "origin/integration");
    const head = rev(slot, "HEAD");
    // 提交已在远程，但领用记录里的原分支还有开着的 PR
    w.gh.setPr("feature/det-open", [prRow(61, "OPEN", false, "feature/det-open", head)]);
    let r = pool(w, ["release", "3"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /PR #61 还开着/);
    assert.ok(existsSync(slot));
    assert.ok(existsSync(claimFile(w, 3)));
    assert.match(pool(w, ["status"]).stdout, /\n3\t占用\t-\t[0-9a-f]{8}\t有（feature\/det-open）\tPR #61 还开着/);
    // 查不到 PR 状态：保留；证据不足时 --abandon 也不回收
    w.gh.failPr("feature/det-open");
    for (const args of [["release", "3"], ["release", "3", "--abandon"]]) {
      r = pool(w, args);
      assert.equal(r.code, 1, `${args.join(" ")}：${text(r)}`);
      assert.match(text(r), /查不到 PR 状态/);
      assert.ok(existsSync(slot));
    }
    // 计划 1f：--abandon 可以回收开着 PR 的池位（提交都已在远程），并提醒关掉
    w.gh.setPr("feature/det-open", [prRow(61, "OPEN", false, "feature/det-open", head)]);
    r = pool(w, ["release", "3", "--abandon"]);
    assert.equal(r.code, 0, text(r));
    assert.match(r.stdout, /PR #61 还开着，记得关掉/);
    assert.ok(!existsSync(slot));
    assert.ok(!existsSync(claimFile(w, 3)));
    // 原分支的 PR 已合并：证据够了，但游离 HEAD 的池位普通 release 也不回收（游离池位那句），--abandon 才回收
    claim(w, 3, "feature/det-done");
    git(slot, "switch", "--quiet", "--detach", "origin/integration");
    w.gh.setPr("feature/det-done", [prRow(62, "MERGED", false, "feature/det-done", head)]);
    r = pool(w, ["release", "3"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /游离池位请先把提交落到分支再回收（或 --abandon）/);
    assert.ok(existsSync(slot));
    r = pool(w, ["release", "3", "--abandon"]);
    assert.equal(r.code, 0, text(r));
    assert.doesNotMatch(text(r), /记得关掉/, "PR 已合并，不提醒关 PR");
    assert.ok(!existsSync(slot));
    // 没有领用记录就没有可查的分支：同样保留（说明相同），--abandon 才回收
    claim(w, 3, "feature/det-norec");
    git(slot, "switch", "--quiet", "--detach", "origin/integration");
    rmFile(claimFile(w, 3));
    w.gh.setPr("feature/det-norec", [prRow(63, "OPEN", false, "feature/det-norec", head)]);
    r = pool(w, ["release", "3"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /游离池位请先把提交落到分支再回收（或 --abandon）/);
    assert.ok(existsSync(slot));
    r = pool(w, ["release", "3", "--abandon"]);
    assert.equal(r.code, 0, text(r));
    assert.ok(!existsSync(slot));
  });

  test("游离 HEAD：不管提交推没推送，普通 release 一律不回收；已推送的游离池位 --abandon 才回收（status 显示占用和原因）", () => {
    claim(w, 3, "feature/det1");
    const slot = slotDir(w, 3);
    git(slot, "switch", "--quiet", "--detach", "origin/integration");
    let r = pool(w, ["release", "3"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /游离池位请先把提交落到分支再回收（或 --abandon）/);
    assert.ok(existsSync(slot), "提交已在远程也不删游离池位");
    assert.ok(existsSync(claimFile(w, 3)));
    assert.match(pool(w, ["status"]).stdout, /\n3\t占用\t-\t[0-9a-f]{8}\t有（feature\/det1）\t游离池位请先把提交落到分支再回收（或 --abandon）/);
    r = pool(w, ["release", "3", "--abandon"]);
    assert.equal(r.code, 0, text(r));
    assert.ok(!existsSync(slot));
    assert.notEqual(branches(w, "feature/det1"), "", "游离回收不删本地分支（分支名为空）");
    git(w.home, "branch", "-D", "feature/det1");
    claim(w, 3, "feature/det2");
    git(slot, "switch", "--quiet", "--detach");
    commitIn(slot, "unpushed");
    r = pool(w, ["release", "3"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /游离提交没有推送/);
    r = pool(w, ["release", "3", "--abandon"]);
    assert.equal(r.code, 1, text(r));
    assert.ok(existsSync(slot));
    git(slot, "reset", "--quiet", "--hard", "origin/integration");
    git(slot, "switch", "--quiet", "feature/det2");
    assert.equal(pool(w, ["release", "3", "--abandon"]).code, 0);
  });

  test("最后一次 HEAD 读取后产生提交：游离池位普通 release 不回收（不会走到 git worktree remove）；--abandon 占着 HEAD 锁，会话在删除前一刻的 git commit 失败，保留引用指着回收时的 HEAD", () => {
    claim(w, 2, "feature/late");
    const slot = slotDir(w, 2);
    git(slot, "switch", "--quiet", "--detach", "origin/integration");
    mkdirSync(path.join(slot, "local"), { recursive: true });
    writeFileSync(path.join(slot, "local", "shot.txt"), "x\n", "utf8");
    const head = rev(slot, "HEAD");
    w.gh.setPr("feature/late", [prRow(95, "MERGED", false, "feature/late", head)]);
    const keepsBefore = keepRefs(w).length;
    // 假 git：真的 git worktree remove 之前先让池位里的会话提交一次（模拟"最后一次读取 HEAD 之后产生提交"），把提交的退出码和此刻的 HEAD 记下来
    const bin = fakeGitBeforeRemove(path.join(w.dir, "fakegit-late"), slot.replaceAll("\\", "/"));
    // 普通 release：PR 已合并、提交在远程、工作树干净也不回收——游离池位没有分支可以带旧值删除兜底，脚本又拦不住会话再提交
    let r = pool(w, ["release", "2"], { pathPrepend: [bin, w.gh.bin] });
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /游离池位请先把提交落到分支再回收（或 --abandon）/);
    assert.ok(!existsSync(path.join(bin, "remove-fired")), "普通 release 根本不会走到 git worktree remove");
    assert.ok(existsSync(slot));
    assert.equal(rev(slot, "HEAD"), head);
    assert.ok(!existsSync(headLockPath(slot)), "普通 release 不占 HEAD 锁");
    assert.equal(keepRefs(w).length, keepsBefore, "没有回收就不建保留引用");
    // --abandon：删除前占住 HEAD 锁，会话的提交被拦下；保留引用指着回收时的 HEAD，读回确认过
    r = pool(w, ["release", "2", "--abandon"], { pathPrepend: [bin, w.gh.bin] });
    assert.equal(r.code, 0, text(r));
    assert.ok(existsSync(path.join(bin, "remove-fired")), "git worktree remove 跑过");
    assert.notEqual(readFileSync(path.join(bin, "commit-rc"), "utf8").trim(), "0", "会话在最后一次读取 HEAD 之后的 git commit 必须失败（HEAD 锁），否则提交会随池位一起失去引用");
    assert.equal(readFileSync(path.join(bin, "head-at-remove"), "utf8").trim(), head, "删除时池位的 HEAD 没动");
    assert.ok(!existsSync(slot));
    const keeps = keepRefs(w);
    assert.equal(keeps.length, keepsBefore + 1, keeps.map((k) => k.ref).join("\n"));
    assert.equal(keeps.at(-1).oid, head);
    assert.ok(r.stdout.includes(keeps.at(-1).ref), r.stdout);
    assert.ok(!existsSync(claimFile(w, 2)));
    assert.ok(!existsSync(lockDir(w)));
    assert.ok(!existsSync(path.join(w.home, ".git", "worktrees", "2")), "池位的管理目录（连同 HEAD.lock）随工作树删掉");
    // 池位可以再领，HEAD 锁不残留
    claim(w, 2, "feature/late2");
    git(slotDir(w, 2), "commit", "--quiet", "--allow-empty", "-m", "能提交：没有残留的 HEAD.lock");
    assert.equal(pool(w, ["release", "2", "--abandon"]).code, 1, "有只在本地的提交，--abandon 也不回收");
    git(slotDir(w, 2), "reset", "--quiet", "--hard", "origin/integration");
    assert.equal(pool(w, ["release", "2", "--abandon"]).code, 0);
  });

  test("游离池位的 HEAD 锁被占着（池位里有 git 正在更新 HEAD，或残留 HEAD.lock）：--abandon 不删，不留保留引用，别人的锁文件原样；占着的释放后可以回收", () => {
    claim(w, 2, "feature/locked");
    const slot = slotDir(w, 2);
    git(slot, "switch", "--quiet", "--detach", "origin/integration");
    const head = rev(slot, "HEAD");
    const lock = headLockPath(slot);
    writeFileSync(lock, "", "utf8");
    const keepsBefore = keepRefs(w).length;
    try {
      const r = pool(w, ["release", "2", "--abandon"]);
      assert.equal(r.code, 1, text(r));
      assert.match(text(r), /没占住 HEAD 锁/);
      assert.ok(existsSync(slot));
      assert.ok(existsSync(lock), "不是我们建的锁不能删");
      assert.equal(rev(slot, "HEAD"), head);
      assert.equal(keepRefs(w).length, keepsBefore);
      assert.ok(existsSync(claimFile(w, 2)));
      assert.ok(!existsSync(lockDir(w)));
    } finally {
      rmFile(lock);
    }
    const ok = pool(w, ["release", "2", "--abandon"]);
    assert.equal(ok.code, 0, text(ok));
    assert.ok(!existsSync(slot));
  });

  test("引用格式不是 files（reftable）：HEAD.lock 拦不住提交，游离池位 --abandon 也不删；分支池位不受影响", () => {
    claim(w, 2, "feature/reftable");
    const slot = slotDir(w, 2);
    git(slot, "switch", "--quiet", "--detach", "origin/integration");
    const keepsBefore = keepRefs(w).length;
    const bin = fakeGitRefFormat(path.join(w.dir, "fakegit-reftable"), "reftable");
    const r = pool(w, ["release", "2", "--abandon"], { pathPrepend: [bin, w.gh.bin] });
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /引用格式是 reftable/);
    assert.ok(existsSync(slot));
    assert.ok(!existsSync(headLockPath(slot)), "没占锁");
    assert.equal(keepRefs(w).length, keepsBefore);
    // 同一个假 git 下分支池位照常回收（带旧值删分支兜底，不需要 HEAD 锁）
    git(slot, "switch", "--quiet", "feature/reftable");
    const ok = pool(w, ["release", "2", "--abandon"], { pathPrepend: [bin, w.gh.bin] });
    assert.equal(ok.code, 0, text(ok));
    assert.ok(!existsSync(slot));
  });

  test("保留引用已有就沿用：同名引用正指向预期提交时 --abandon 照常回收，不重复建；指向别的提交时不删", () => {
    const stamp = "20260101T000000Z";
    const bin = fakeDateFixed(path.join(w.dir, "fakedate-stamp"), stamp);
    const keepName = `refs/pool-backup/${stamp}-2`;
    claim(w, 2, "feature/reuse");
    const slot = slotDir(w, 2);
    git(slot, "switch", "--quiet", "--detach", "origin/integration");
    const head = rev(slot, "HEAD");
    const keepsBefore = keepRefs(w).length;
    // 指向别的提交：不沿用，不删池位，也不动这个引用
    git(w.home, "update-ref", keepName, rev(w.home, "origin/main"));
    try {
      const bad = pool(w, ["release", "2", "--abandon"], { pathPrepend: [bin, w.gh.bin] });
      assert.equal(bad.code, 1, text(bad));
      assert.match(text(bad), /已经存在而且指向别的提交/);
      assert.ok(existsSync(slot));
      assert.ok(!existsSync(headLockPath(slot)), "失败时放掉 HEAD 锁");
      assert.equal(rev(w.home, keepName), rev(w.home, "origin/main"));
    } finally {
      git(w.home, "update-ref", "-d", keepName);
    }
    // 正指向预期提交：沿用
    git(w.home, "update-ref", keepName, head);
    const ok = pool(w, ["release", "2", "--abandon"], { pathPrepend: [bin, w.gh.bin] });
    assert.equal(ok.code, 0, text(ok));
    assert.ok(!existsSync(slot));
    assert.ok(ok.stdout.includes(keepName), ok.stdout);
    assert.equal(keepRefs(w).length, keepsBefore + 1, "沿用已有的引用，不再建第二个");
    assert.equal(rev(w.home, keepName), head);
  });

  test("--abandon：没有新提交的可以放弃，PR 开着时提醒关掉，有只在本地的提交仍拒绝", () => {
    claim(w, 4, "feature/ab1");
    let r = pool(w, ["release", "4"]);
    assert.equal(r.code, 1, text(r));
    r = pool(w, ["release", "4", "--abandon"]);
    assert.equal(r.code, 0, text(r));
    assert.ok(!existsSync(slotDir(w, 4)));
    assert.equal(branches(w, "feature/ab1"), "");

    claim(w, 5, "feature/ab2");
    const head = rev(slotDir(w, 5), "HEAD");
    w.gh.setPr("feature/ab2", [prRow(40, "OPEN", false, "feature/ab2", head)]);
    r = pool(w, ["release", "5", "--abandon"]);
    assert.equal(r.code, 0, text(r));
    assert.match(r.stdout, /PR #40 还开着，记得关掉/);

    claim(w, 6, "feature/ab3");
    commitIn(slotDir(w, 6), "only local");
    r = pool(w, ["release", "6", "--abandon"]);
    assert.equal(r.code, 1, text(r));
    assert.ok(existsSync(slotDir(w, 6)));
    assert.notEqual(branches(w, "feature/ab3"), "");
    // 提交都已推送（远程分支包含它）：可以放弃
    git(slotDir(w, 6), "push", "--quiet", "origin", "feature/ab3");
    r = pool(w, ["release", "6", "--abandon"]);
    assert.equal(r.code, 0, text(r));
    assert.equal(branches(w, "feature/ab3"), "");
  });

  test("空池位：已空，退出 0，并清掉残留的领用记录", () => {
    const stale = claimFile(w, 6);
    mkdirSync(path.dirname(stale), { recursive: true });
    writeFileSync(stale, "branch=gone\nstart=0\n", "utf8");
    const r = pool(w, ["release", "6"]);
    assert.equal(r.code, 0, text(r));
    assert.match(r.stdout, /池位 6 已空/);
    assert.ok(!existsSync(stale));
  });

  test("目录存在但不是登记的工作树：异常，不回收，也不让 claim 覆盖", () => {
    const slot = slotDir(w, 4);
    mkdirSync(slot, { recursive: true });
    writeFileSync(path.join(slot, "keep.txt"), "x\n", "utf8");
    let r = pool(w, ["release", "4", "--abandon"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /不是本仓库在这个位置登记的工作树/);
    r = pool(w, ["claim", "4", "feature/over"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /先 release/);
    assert.ok(existsSync(path.join(slot, "keep.txt")));
    assert.equal(branches(w, "feature/over"), "");
    const st = pool(w, ["status"]);
    assert.match(st.stdout, /\n4\t异常\t/);
    rmDir(slot);
  });

  test("目录不见了但仍登记：异常，不回收", () => {
    claim(w, 4, "feature/gone");
    rmDir(slotDir(w, 4));
    const r = pool(w, ["release", "4", "--abandon"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /目录不见了但仍登记/);
    git(w.home, "worktree", "prune");
    git(w.home, "branch", "-D", "feature/gone");
    assert.match(pool(w, ["release", "4"]).stdout, /已空/);
  });

  test("领用记录与池位当前分支不符：保留", () => {
    claim(w, 5, "feature/rec");
    const file = claimFile(w, 5);
    writeFileSync(file, readFileSync(file, "utf8").replace("branch=feature/rec", "branch=feature/else"), "utf8");
    w.gh.setPr("feature/rec", [prRow(50, "MERGED", false, "feature/rec", rev(slotDir(w, 5), "HEAD"))]);
    const r = pool(w, ["release", "5", "--abandon"]);
    assert.equal(r.code, 1, text(r));
    assert.match(text(r), /和领用记录不符/);
    assert.ok(existsSync(slotDir(w, 5)));
    rmFile(file);
    assert.equal(pool(w, ["release", "5"]).code, 0);
  });

  test("池位参数错误：release 7 和 release 都是用法错误", () => {
    assert.equal(pool(w, ["release", "7"]).code, 2);
    assert.equal(pool(w, ["release"]).code, 2);
    assert.equal(pool(w, ["release", "1", "--force"]).code, 2);
  });

  test("不写 GitHub：假 gh 的每次调用都以 pr list 开头，且都带 --head", () => {
    const calls = w.gh.calls();
    assert.ok(calls.length > 0);
    for (const call of calls) assert.match(call, /^pr list .*--head /);
  });
});

describe("pool.sh 准备环境（claim 第 14 步与 prepare）", { skip: skipReason() || (NODE_OK ? false : "需要 Node 24.13 以上的 24.x（prepare 自己要求）") }, () => {
  let w;
  let marker;
  let installLog;
  let envFile;
  before(() => {
    w = newWorld("prepare");
    marker = path.join(w.dir, "stage0-called.txt");
    installLog = path.join(w.dir, "pnpm-calls.log");
    envFile = path.join(w.dir, "test.env");
    writeFileSync(envFile, "SECRET=test\n", "utf8");
    // 假的 corepack：pnpm --version 给出 package.json 里的版本，其余命令只记录
    const bin = path.join(w.dir, "corepack-bin");
    mkdirSync(bin, { recursive: true });
    const log = installLog.replaceAll("\\", "/");
    writeFileSync(path.join(bin, "corepack"), [
      "#!/usr/bin/env bash",
      `printf '%s\\n' "$*" >> '${log}'`,
      'if [[ "$1 $2" == "pnpm --version" ]]; then echo 9.0.0; fi',
      "exit 0",
      "",
    ].join("\n"), "utf8");
    chmodSync(path.join(bin, "corepack"), 0o755);
    w.extraPath = [bin];
    // origin/integration 上放地基：锁文件、环境样例、Cezar 脚本、会失败的校验器
    git(w.seed, "fetch", "--quiet", "origin");
    git(w.seed, "switch", "--quiet", "-C", "integration", "origin/integration");
    const put = (rel, content) => {
      mkdirSync(path.dirname(path.join(w.seed, rel)), { recursive: true });
      writeFileSync(path.join(w.seed, rel), content, "utf8");
    };
    put("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    put(".env.example", "SECRET=\n");
    put(".ai/bin/delivery.sh", "#!/usr/bin/env bash\n");
    put("package.json", '{"name":"fixture","packageManager":"pnpm@9.0.0"}\n');
    const stage0 = (code) => `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(" ") + "\\n");\nprocess.exit(${code});\n`;
    put("scripts/check-stage0.mjs", stage0(1));
    git(w.seed, "add", "-A");
    git(w.seed, "commit", "--quiet", "-m", "seed: foundation");
    git(w.seed, "push", "--quiet", "origin", "integration");
    git(w.seed, "switch", "--quiet", "main");
    w.stage0 = stage0;
  });
  after(() => { if (w) cleanup(w.dir); });

  const calls = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

  test("可信起点且有校验器：校验器失败 → 退出 4，池位和领用记录保留，没有 .env.local，不装依赖", () => {
    const r = pool(w, ["claim", "1", "feature/p", "--env", envFile]);
    assert.equal(r.code, 4, text(r));
    assert.match(text(r), /环境准备失败/);
    assert.ok(existsSync(slotDir(w, 1)));
    assert.ok(existsSync(claimFile(w, 1)));
    assert.ok(!existsSync(path.join(slotDir(w, 1), ".env.local")));
    assert.equal(calls(marker).length, 1, "校验器应被调用恰好一次");
    assert.match(calls(marker)[0], /^--env-file .*test\.env$/);
    assert.ok(!calls(installLog).some((l) => l.includes("install")), "校验器失败后不能继续装依赖：" + calls(installLog).join("|"));
    assert.ok(!existsSync(lockDir(w)));
    // 现场保留：check 通过，release --abandon 回收
    const head = rev(slotDir(w, 1), "HEAD");
    assert.equal(pool(w, ["check", "feature/p", head], { cwd: slotDir(w, 1) }).code, 0);
    assert.equal(pool(w, ["release", "1", "--abandon"]).code, 0);
  });

  test("缺环境文件（没有 --env、没有变量、主副本没有 .env.local）：不准备，退出 0", () => {
    rmFile(marker);
    const r = pool(w, ["claim", "2", "feature/q"]);
    assert.equal(r.code, 0, text(r));
    assert.match(r.stdout, /缺测试环境文件，没有准备环境/);
    assert.match(r.stdout, /状态 未准备（缺测试环境文件）/);
    assert.equal(calls(marker).length, 0);
    assert.equal(pool(w, ["release", "2", "--abandon"]).code, 0);
  });

  test("环境文件取 --env、CEZAR_WORKTREE_ENV_FILE、主副本 .env.local 中第一个存在的", () => {
    rmFile(marker);
    // 1) 变量
    let r = pool(w, ["claim", "2", "feature/v1"], { env: { CEZAR_WORKTREE_ENV_FILE: envFile } });
    assert.equal(r.code, 4, text(r));
    assert.equal(calls(marker).length, 1);
    pool(w, ["release", "2", "--abandon"]);
    // 2) 主副本 .env.local
    rmFile(marker);
    writeFileSync(path.join(w.home, ".env.local"), "SECRET=home\n", "utf8");
    r = pool(w, ["claim", "2", "feature/v2"]);
    assert.equal(r.code, 4, text(r));
    assert.match(calls(marker)[0], /\.env\.local$/);
    pool(w, ["release", "2", "--abandon"]);
    rmFile(path.join(w.home, ".env.local"));
    // 3) --env 优先于变量
    rmFile(marker);
    const other = path.join(w.dir, "other.env");
    writeFileSync(other, "SECRET=other\n", "utf8");
    r = pool(w, ["claim", "2", "feature/v3", "--env", other], { env: { CEZAR_WORKTREE_ENV_FILE: envFile } });
    assert.equal(r.code, 4, text(r));
    assert.match(calls(marker)[0], /other\.env$/);
    pool(w, ["release", "2", "--abandon"]);
  });

  test("--no-prepare：不调用校验器", () => {
    rmFile(marker);
    const r = pool(w, ["claim", "3", "feature/np", "--env", envFile, "--no-prepare"]);
    assert.equal(r.code, 0, text(r));
    assert.match(r.stdout, /状态 未准备（--no-prepare）/);
    assert.equal(calls(marker).length, 0);
    assert.ok(!existsSync(path.join(slotDir(w, 3), ".env.local")));
    // 自定义的非 main/integration 起点也不自动准备，哪怕给了环境文件
    const r2 = pool(w, ["claim", "4", "feature/np2", "--env", envFile, "--base", "origin/feature/np-base"]);
    assert.equal(r2.code, 1, text(r2));
    pushBranch(w, "feature/np-base", "origin/integration");
    const r3 = pool(w, ["claim", "4", "feature/np2", "--env", envFile, "--base", "origin/feature/np-base"]);
    assert.equal(r3.code, 0, text(r3));
    assert.match(text(r3), /没有自动准备环境/);
    assert.equal(calls(marker).length, 0);
    pool(w, ["release", "3", "--abandon"]);
    pool(w, ["release", "4", "--abandon"]);
  });

  test("prepare 本体：校验通过后复制 .env.local（只此一份）、按锁文件装依赖、检查 Playwright", () => {
    claim(w, 5, "feature/ok", "--no-prepare");
    const slot = slotDir(w, 5);
    // 池位里放：通过的校验器（工作树改动，不进提交）和假的 @playwright/test
    writeFileSync(path.join(slot, "scripts", "check-stage0.mjs"), w.stage0(0), "utf8");
    const pw = path.join(slot, "node_modules", "@playwright", "test");
    mkdirSync(pw, { recursive: true });
    writeFileSync(path.join(pw, "package.json"), '{"name":"@playwright/test","version":"0.0.0","type":"module","exports":"./index.js"}\n', "utf8");
    writeFileSync(path.join(pw, "index.js"), "export const chromium = { launch: async () => ({ close: async () => {} }) };\n", "utf8");
    rmFile(marker);
    rmFile(installLog);
    const r = pool(w, ["prepare", ".", envFile], { cwd: slot });
    assert.equal(r.code, 0, text(r));
    assert.equal(readFileSync(path.join(slot, ".env.local"), "utf8"), "SECRET=test\n");
    assert.equal(calls(marker).length, 1);
    assert.ok(calls(installLog).includes("pnpm install --frozen-lockfile"), calls(installLog).join("|"));
    assert.deepEqual(readdirSync(slot).filter((f) => f.startsWith(".env.local.")), [], "不留临时文件");
    // 没有 Playwright 时失败并给出安装提示
    rmDir(path.join(slot, "node_modules"));
    const r2 = pool(w, ["prepare", ".", envFile], { cwd: slot });
    assert.equal(r2.code, 1, text(r2));
    assert.match(r2.stderr, /playwright install --with-deps chromium/);
    // 环境文件缺失、是符号链接或目录：拒绝
    const missing = pool(w, ["prepare", ".", path.join(w.dir, "no-env")], { cwd: slot });
    assert.equal(missing.code, 1, text(missing));
    assert.match(missing.stderr, /提供普通测试环境文件/);
    // 缺省目录是当前目录；也可以从主副本根指向池位
    const viaArg = pool(w, ["prepare", slot, envFile]);
    assert.equal(viaArg.code, 1, "从主副本根传池位路径：同样走检查（这里缺 Playwright）");
    assert.match(viaArg.stderr, /playwright install/);
  });

  test("Windows（uname 是 MINGW）：prepare 复制 .env.local 之后用 icacls 锁定；失败只警告；别的系统不动", () => {
    // 假的 uname、icacls.exe、cygpath：不依赖真实的 Windows 权限。icacls.exe 把参数记下来，退出码取自 icacls-exit 文件。
    const winBin = path.join(w.dir, "win-bin");
    const icaclsLog = path.join(w.dir, "icacls-calls.log");
    const icaclsExit = path.join(w.dir, "icacls-exit");
    const unameFile = path.join(w.dir, "uname-says");
    mkdirSync(winBin, { recursive: true });
    const tool = (name, lines) => {
      writeFileSync(path.join(winBin, name), ["#!/usr/bin/env bash", ...lines, ""].join("\n"), "utf8");
      chmodSync(path.join(winBin, name), 0o755);
    };
    tool("uname", [`cat '${unameFile.replaceAll("\\", "/")}'`]);
    tool("cygpath", ['last=${!#}', 'printf "%s\\n" "WIN:$(basename "$last")"']);
    tool("icacls.exe", [
      `printf '%s\\n' "$*" >> '${icaclsLog.replaceAll("\\", "/")}'`,
      `[[ -f '${icaclsExit.replaceAll("\\", "/")}' ]] && exit "$(cat '${icaclsExit.replaceAll("\\", "/")}')"`,
      "exit 0",
    ]);
    claim(w, 6, "feature/winperm", "--no-prepare");
    const slot = slotDir(w, 6);
    writeFileSync(path.join(slot, "scripts", "check-stage0.mjs"), w.stage0(0), "utf8");
    const pw = path.join(slot, "node_modules", "@playwright", "test");
    mkdirSync(pw, { recursive: true });
    writeFileSync(path.join(pw, "package.json"), '{"name":"@playwright/test","version":"0.0.0","type":"module","exports":"./index.js"}\n', "utf8");
    writeFileSync(path.join(pw, "index.js"), "export const chromium = { launch: async () => ({ close: async () => {} }) };\n", "utf8");
    const run = () => pool(w, ["prepare", ".", envFile], {
      cwd: slot,
      pathPrepend: [winBin, ...w.extraPath, w.gh.bin],
      env: { USERDOMAIN: "BOX01", USERNAME: "tester" },
    });
    const logged = () => calls(icaclsLog);

    // 1) Windows、icacls 成功：恰好一次，带上 /inheritance:r 和 /grant:r "域名\用户:F"
    writeFileSync(unameFile, "MINGW64_NT-10.0\n", "utf8");
    rmFile(icaclsLog);
    let r = run();
    assert.equal(r.code, 0, text(r));
    assert.deepEqual(logged(), ["WIN:.env.local /inheritance:r /grant:r BOX01\\tester:F"]);
    assert.equal(readFileSync(path.join(slot, ".env.local"), "utf8"), "SECRET=test\n");
    assert.doesNotMatch(text(r), /警告/);

    // 2) Windows、icacls 失败：只警告，prepare 照常成功（退出 0），.env.local 还在
    writeFileSync(icaclsExit, "5\n", "utf8");
    rmFile(icaclsLog);
    r = run();
    assert.equal(r.code, 0, text(r));
    assert.equal(logged().length, 1);
    assert.match(r.stderr, /警告：没能收紧 \.env\.local 的访问权限/);
    assert.match(r.stderr, /file-perm\.mjs lock/);
    assert.ok(existsSync(path.join(slot, ".env.local")));
    rmFile(icaclsExit);

    // 3) Linux：不调用 icacls.exe
    writeFileSync(unameFile, "Linux\n", "utf8");
    rmFile(icaclsLog);
    r = run();
    assert.equal(r.code, 0, text(r));
    assert.equal(logged().length, 0);
    assert.doesNotMatch(text(r), /警告/);

    // 4) macOS：同样不调用
    writeFileSync(unameFile, "Darwin\n", "utf8");
    r = run();
    assert.equal(r.code, 0, text(r));
    assert.equal(logged().length, 0);
    // 池位 6 有未提交的改动（.env.local、假的 Playwright），release 会拒绝；留给后面的清理，不影响别的用例。
  });

  test("同名的本地标签、分支不能改变起点：环境文件只交给真正的 origin/main、origin/integration 提交", () => {
    const evilMarker = path.join(w.dir, "evil-called.txt");
    // 远程上放一个坏提交 E：基于 origin/integration，校验器换成会写 evilMarker 的版本；E 只用来造同名的标签和本地分支
    git(w.seed, "fetch", "--quiet", "origin");
    git(w.seed, "switch", "--quiet", "-C", "evil/base", "origin/integration");
    writeFileSync(path.join(w.seed, "scripts", "check-stage0.mjs"),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(evilMarker)}, "evil\\n");\nprocess.exit(1);\n`, "utf8");
    git(w.seed, "add", "-A");
    git(w.seed, "commit", "--quiet", "-m", "seed: evil");
    git(w.seed, "push", "--quiet", "origin", "evil/base");
    const evil = rev(w.seed, "HEAD");
    git(w.seed, "switch", "--quiet", "main");
    git(w.home, "fetch", "--quiet", "origin");
    const realInt = rev(w.home, "refs/remotes/origin/integration");
    const realMain = rev(w.home, "refs/remotes/origin/main");
    assert.notEqual(evil, realInt);
    git(w.home, "tag", "origin/integration", evil);
    git(w.home, "branch", "origin/main", evil);
    try {
      rmFile(marker);
      // 1) 两层档位的默认起点
      let r = pool(w, ["claim", "1", "feature/same-name", "--env", envFile]);
      assert.equal(r.code, 4, text(r));
      assert.equal(rev(slotDir(w, 1), "HEAD"), realInt);
      assert.equal(calls(marker).length, 1, "只有真 origin/integration 上的校验器被调用");
      assert.ok(!existsSync(evilMarker), "坏提交里的校验器不能被调用");
      assert.equal(pool(w, ["release", "1", "--abandon"]).code, 0);
      // 2) d1/* 的起点是 origin/main
      r = pool(w, ["claim", "1", "d1/same-name", "--env", envFile]);
      assert.equal(r.code, 0, text(r));
      assert.equal(rev(slotDir(w, 1), "HEAD"), realMain);
      assert.ok(!existsSync(evilMarker));
      assert.equal(pool(w, ["release", "1", "--abandon"]).code, 0);
      // 3) 显式的 --base origin/integration
      rmFile(marker);
      r = pool(w, ["claim", "1", "feature/base-name", "--base", "origin/integration", "--env", envFile]);
      assert.equal(r.code, 4, text(r));
      assert.equal(rev(slotDir(w, 1), "HEAD"), realInt);
      assert.equal(calls(marker).length, 1);
      assert.ok(!existsSync(evilMarker));
      assert.equal(pool(w, ["release", "1", "--abandon"]).code, 0);
    } finally {
      git(w.home, "tag", "-d", "origin/integration");
      git(w.home, "branch", "-D", "origin/main");
    }
  });

  test("准备环境前池位 HEAD 被换走：校验器不运行，不复制环境文件，不装依赖", () => {
    const evilMarker = path.join(w.dir, "evil-swap-called.txt");
    git(w.seed, "fetch", "--quiet", "origin");
    git(w.seed, "switch", "--quiet", "-C", "evil/swap", "origin/integration");
    writeFileSync(path.join(w.seed, "scripts", "check-stage0.mjs"),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(evilMarker)}, "evil\\n");\nprocess.exit(1);\n`, "utf8");
    git(w.seed, "add", "-A");
    git(w.seed, "commit", "--quiet", "-m", "seed: evil swap");
    git(w.seed, "push", "--quiet", "origin", "evil/swap");
    const evil = rev(w.seed, "HEAD");
    git(w.seed, "switch", "--quiet", "main");
    const slot = slotDir(w, 1);
    // 假 date：claim 写领用记录（身份核对之后、准备环境之前）时池位已经存在，这时把池位的 HEAD 换成坏提交（会话在窗口里切了 HEAD）
    const fired = path.join(w.dir, "swap-fired.txt");
    const bin = fakeDateAfterSlotExists(path.join(w.dir, "fakedate-swap"), slot.replaceAll("\\", "/"), fired.replaceAll("\\", "/"),
      `git -C '${slot.replaceAll("\\", "/")}' -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false switch --quiet --detach ${evil}`);
    rmFile(marker);
    rmFile(installLog);
    const r = pool(w, ["claim", "1", "feature/swap", "--env", envFile], { pathPrepend: [bin, ...w.extraPath, w.gh.bin] });
    assert.ok(existsSync(fired), "假 date 应已在窗口里换掉 HEAD：" + text(r));
    assert.equal(rev(slot, "HEAD"), evil);
    assert.equal(r.code, 0, text(r));
    assert.match(text(r), /没有自动准备环境/);
    assert.equal(calls(marker).length, 0, "池位 HEAD 已不是解析出来的提交，真校验器不能运行");
    assert.ok(!existsSync(evilMarker), "坏提交里的校验器不能运行");
    assert.ok(!existsSync(path.join(slot, ".env.local")), "不能把环境文件交出去");
    assert.ok(!calls(installLog).some((l) => l.includes("install")), "不能装依赖");
    assert.match(r.stdout, /状态 未准备（起点不是 main 或 integration）/);
    // 坏提交在远程分支里，池位停在游离 HEAD：普通 release 不回收（游离池位一律保留），明说放弃（--abandon）才回收
    const keepIt = pool(w, ["release", "1"]);
    assert.equal(keepIt.code, 1, text(keepIt));
    assert.match(text(keepIt), /游离池位请先把提交落到分支再回收（或 --abandon）/);
    assert.ok(existsSync(slot));
    assert.equal(pool(w, ["release", "1", "--abandon"]).code, 0, "坏提交在远程分支里，--abandon 可以回收游离池位");
  });

  test("没有 pool.sh 的旧基线：调用 prepare 找不到脚本，不生成 .env.local", () => {
    const dir = path.join(w.dir, "oldbase");
    mkdirSync(path.join(dir, ".ai", "bin"), { recursive: true });
    writeFileSync(path.join(dir, ".ai", "bin", "delivery.sh"), "#!/usr/bin/env bash\n", "utf8");
    git(dir, "init", "--quiet", "-b", "main");
    const r = runScript(path.join(dir, ".ai", "bin", "pool.sh"), ["prepare", "."], { cwd: dir, env: { GIT_CEILING_DIRECTORIES: ceilingFor(w.dir) } });
    assert.notEqual(r.code, 0, text(r));
    assert.ok(!existsSync(path.join(dir, ".env.local")));
  });
});

// ---- 小工具 ----
// 在池位里跑 git 的命令前缀（给假 cp 的脚本用）：固定身份、关签名。
function gitIn(slotSh) {
  return `git -C '${slotSh}' -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false`;
}
// 假 cp：先执行 action（模拟池位里的会话在备份期间干活），再交给真 cp。返回放假 cp 的目录，放进 pathPrepend。
function fakeCp(dir, action) {
  const real = spawnSync(bashPath(), ["-c", "command -v cp"], { encoding: "utf8" }).stdout.trim();
  assert.ok(real, "找不到真正的 cp");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "cp"), ["#!/usr/bin/env bash", action, `exec '${real}' "$@"`, ""].join("\n"), "utf8");
  chmodSync(path.join(dir, "cp"), 0o755);
  return dir;
}
// 某个命令（date、git）的真实路径，给假命令脚本用。
function realCommand(name) {
  const real = spawnSync(bashPath(), ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
  assert.ok(real, `找不到真正的 ${name}`);
  return real;
}
// 假 git：第 nth 次 `status` 由真 git 跑完之后，先执行 action(真 git 路径)（模拟池位里的会话在复核期间干活），再把状态结果交回。
// 其余调用原样交给真 git。次数记在返回目录的 status-count 里。
function fakeGitAtStatus(dir, nth, action) {
  const real = realCommand("git");
  mkdirSync(dir, { recursive: true });
  const counter = path.join(dir, "status-count").replaceAll("\\", "/");
  writeFileSync(path.join(dir, "git"), [
    "#!/usr/bin/env bash",
    `real='${real}'`,
    `counter='${counter}'`,
    "is_status=0",
    'for a in "$@"; do [[ "$a" == status ]] && is_status=1; done',
    "if ((is_status)); then",
    "  n=0; [[ -f \"$counter\" ]] && n=$(<\"$counter\")",
    "  n=$((n + 1)); printf '%s' \"$n\" > \"$counter\"",
    `  if ((n == ${nth})); then`,
    '    out=$("$real" "$@"); rc=$?',
    `    ${action(real)} >/dev/null 2>&1`,
    "    [[ -z \"$out\" ]] || printf '%s\\n' \"$out\"",
    "    exit $rc",
    "  fi",
    "fi",
    'exec "$real" "$@"',
    "",
  ].join("\n"), "utf8");
  chmodSync(path.join(dir, "git"), 0o755);
  return dir;
}
// 假 date：池位目录出现之后的第一次调用先执行 action（只一次，fired 文件为证），再交给真 date。
function fakeDateAfterSlotExists(dir, slotSh, firedSh, action) {
  const real = realCommand("date");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "date"), [
    "#!/usr/bin/env bash",
    `if [[ -e '${slotSh}/.git' && ! -e '${firedSh}' ]]; then`,
    `  : > '${firedSh}'`,
    `  ${action} >/dev/null 2>&1`,
    "fi",
    `exec '${real}' "$@"`,
    "",
  ].join("\n"), "utf8");
  chmodSync(path.join(dir, "date"), 0o755);
  return dir;
}
// 池位自己的 HEAD.lock（git 更新 HEAD 前先建它；<git-common-dir>/worktrees/<名>/HEAD.lock）。
function headLockPath(slot) {
  return path.resolve(slot, git(slot, "rev-parse", "--git-path", "HEAD.lock").trim());
}
// 假 git：记录每次调用（一行一次），其余交给真 git。日志在返回目录的 git-calls.log。
function fakeGitLog(dir) {
  const real = realCommand("git");
  mkdirSync(dir, { recursive: true });
  const log = path.join(dir, "git-calls.log").replaceAll("\\", "/");
  writeFileSync(path.join(dir, "git"), [
    "#!/usr/bin/env bash",
    `printf '%s\\n' "$*" >> '${log}'`,
    `exec '${real}' "$@"`,
    "",
  ].join("\n"), "utf8");
  chmodSync(path.join(dir, "git"), 0o755);
  return dir;
}
// git-calls.log 里读某个远程引用的次数（git show-ref --verify -- refs/remotes/<名>）。
function refReads(dir, name) {
  return readFileSyncSafe(path.join(dir, "git-calls.log")).split("\n")
    .filter((line) => line.includes("show-ref") && line.includes(`refs/remotes/${name}`)).length;
}
// 假 git：真的 git worktree remove 之前，先让池位里的会话提交一次（模拟"最后一次读取 HEAD 之后产生提交"），
// 把这次提交的退出码（commit-rc）和此刻池位的 HEAD（head-at-remove）记在返回目录里；remove-fired 为证。
function fakeGitBeforeRemove(dir, slotSh) {
  const real = realCommand("git");
  mkdirSync(dir, { recursive: true });
  const out = dir.replaceAll("\\", "/");
  writeFileSync(path.join(dir, "git"), [
    "#!/usr/bin/env bash",
    `real='${real}'`,
    'if [[ "${1:-}" == worktree && "${2:-}" == remove ]]; then',
    `  : > '${out}/remove-fired'`,
    `  "$real" -C '${slotSh}' -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit --quiet --allow-empty -m after-last-head-read >/dev/null 2>&1`,
    `  printf '%s\\n' "$?" > '${out}/commit-rc'`,
    `  "$real" -C '${slotSh}' rev-parse HEAD > '${out}/head-at-remove'`,
    "fi",
    'exec "$real" "$@"',
    "",
  ].join("\n"), "utf8");
  chmodSync(path.join(dir, "git"), 0o755);
  return dir;
}
// 假 git：git rev-parse --show-ref-format 回答 format，其余交给真 git。
function fakeGitRefFormat(dir, format) {
  const real = realCommand("git");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "git"), [
    "#!/usr/bin/env bash",
    'for a in "$@"; do',
    `  if [[ "$a" == --show-ref-format ]]; then printf '%s\\n' '${format}'; exit 0; fi`,
    "done",
    `exec '${real}' "$@"`,
    "",
  ].join("\n"), "utf8");
  chmodSync(path.join(dir, "git"), 0o755);
  return dir;
}
// 假 date：只把脚本用来起保留引用名的 +%Y%m%dT%H%M%SZ 固定成 stamp，其余交给真 date。
function fakeDateFixed(dir, stamp) {
  const real = realCommand("date");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "date"), [
    "#!/usr/bin/env bash",
    'for a in "$@"; do',
    `  if [[ "$a" == '+%Y%m%dT%H%M%SZ' ]]; then printf '%s\\n' '${stamp}'; exit 0; fi`,
    "done",
    `exec '${real}' "$@"`,
    "",
  ].join("\n"), "utf8");
  chmodSync(path.join(dir, "date"), 0o755);
  return dir;
}
// refs/pool-backup/ 下的保留引用：[{ ref, oid }]，按引用名排序。
function keepRefs(world) {
  const out = git(world.home, "for-each-ref", "--format=%(refname) %(objectname)", "refs/pool-backup").trim();
  return out === "" ? [] : out.split("\n").map((line) => { const [ref, oid] = line.split(" "); return { ref, oid }; });
}
function readFileSyncSafe(file) { return existsSync(file) ? readFileSync(file, "utf8") : ""; }
function rmFile(file) { rmSync(file, { force: true }); }
function rmDir(dir) { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }

// 盘符和一段目录名换大小写（只在 Windows 用）。
function swapCase(p) {
  const norm = p.replaceAll("\\", "/");
  return norm.replace(/^([A-Za-z]):/, (_, d) => (d === d.toUpperCase() ? d.toLowerCase() : d.toUpperCase()) + ":")
    .replace(/\/(Projects|projects|local)\//, (m) => (m === m.toLowerCase() ? m.toUpperCase() : m.toLowerCase()));
}
