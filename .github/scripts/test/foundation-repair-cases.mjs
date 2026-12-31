// 驾驶舱里的地基返修（手册 E1b"地基返修任务卡"）：Cezar 每次运行都开新分支，已有 stage-0 时起成 stage-0-<后缀>。
// delivery.sh 的 scope 把新开的返修分支挪到 origin/stage-0 上（main 有新提交就合进来），同一时间只许一个地基运行占着没推回的提交；
// land 把 GitHub 上的 stage-0 快进到已推送的返修头（不强推）再删掉返修分支；pr 找到或开出唯一一个头是 stage-0 的草稿 PR，只打印编号。
// 在 local/test-fixtures/ 下的离线临时仓库里用 bash 运行真实脚本（Windows 上是 Git Bash）；gh 是假的：改引用、删分支直接改裸库。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const script = fileURLToPath(new URL("../../../.ai/bin/delivery.sh", import.meta.url)).replace(/\\/g, "/");
const GIT = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];

function probe(commands) {
  const result = spawnSync("bash", ["-c", commands.map((name) => "command -v " + name + " >/dev/null || { echo missing " + name + "; exit 1; }").join("; ") + "; echo ok"], { encoding: "utf8" });
  if (result.error) return "找不到 bash（" + result.error.code + "）";
  return result.status === 0 && result.stdout.trim() === "ok" ? false : "bash 缺少需要的命令（" + (result.stdout || result.stderr).trim() + "）";
}
const skip = probe(["git", "node", "jq", "timeout", "awk"]);
if (skip) console.log("# 跳过 foundation-repair-cases：" + skip);

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
let counter = 0;

// 假 gh：pr view 按环境变量回一个 PR；pr list 回 $FAKE_PR_LIST；pr create 记下参数、回一个地址；
// api PATCH 只做快进（不是快进就失败），api DELETE 删裸库里的分支。每次调用记进 $GH_CALLS。
const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_CALLS"
case "$1 $2" in
  "pr view") printf '{"baseRefName":"main","headRefName":"%s","state":"OPEN","isCrossRepository":false,"isDraft":true,"autoMergeRequest":null}\\n' "\${FAKE_HEAD:-stage-0}" ;;
  "pr list") printf '%s\\n' "\${FAKE_PR_LIST:-none}" ;;
  "pr create") printf 'https://github.com/example/demo/pull/43\\n' ;;
  "pr edit") ;;
  "api -X")
    ref=\${4#repos/\\{owner\\}/\\{repo\\}/git/}
    if [[ "$3" == DELETE ]]; then git --git-dir="$FAKE_ORIGIN" update-ref -d "$ref"; exit $?; fi
    sha=\${6#sha=}
    old=$(git --git-dir="$FAKE_ORIGIN" rev-parse "$ref") || exit 1
    git --git-dir="$FAKE_ORIGIN" merge-base --is-ancestor "$old" "$sha" || { echo "not a fast forward" >&2; exit 1; }
    git --git-dir="$FAKE_ORIGIN" update-ref "$ref" "$sha" "$old"
    ;;
  *) echo "fake gh: unsupported call: $*" >&2; exit 1 ;;
esac
`;

// origin.git（裸库）和 work（服务器上的项目副本）；main 上有 README.md 和 docs/tier.md，stage-0 在 main 之上多一个地基提交并已推送。
function server() {
  const dir = makeFixtureDir("foundation-repair-" + process.pid + "-" + counter++);
  dirs.push(dir);
  const origin = join(dir, "origin.git");
  const work = join(dir, "work");
  const bin = join(dir, "bin");
  const calls = join(dir, "gh-calls.txt");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(calls, "");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
  const gitIn = (where) => (...args) => execFileSync("git", [...GIT, "-C", where, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = gitIn(work);
  const write = (where, path, text) => {
    mkdirSync(join(where, path, ".."), { recursive: true });
    writeFileSync(join(where, path), text);
  };
  const s = {
    dir, origin, work, git, gitIn, write,
    commit(where, message) {
      gitIn(where)("add", "-A");
      gitIn(where)("commit", "-q", "-m", message);
      return gitIn(where)("rev-parse", "HEAD");
    },
    remote: (ref) => execFileSync("git", ["--git-dir", origin, "rev-parse", "--verify", "-q", ref], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(),
    hasRemote: (ref) => spawnSync("git", ["--git-dir", origin, "rev-parse", "--verify", "-q", ref], { stdio: "ignore" }).status === 0,
    calls: () => readFileSync(calls, "utf8").split("\n").filter(Boolean),
    // 像驾驶舱那样从 origin/main 开一个新工作树和新分支。
    cockpit(name) {
      const path = join(dir, "wt-" + name.replace(/[^A-Za-z0-9-]/g, "-"));
      git("worktree", "add", "-q", "-b", name, path, "origin/main");
      return path;
    },
    run(where, branch, args, env = {}) {
      const base = { ...process.env };
      const pathKey = Object.keys(base).find((key) => key.toLowerCase() === "path") ?? "PATH";
      base[pathKey] = bin.replace(/\\/g, "/") + delimiter + (base[pathKey] ?? "");
      const result = spawnSync("bash", [script, ...args], {
        cwd: where, encoding: "utf8", timeout: 120000,
        env: { ...base, CEZ_BRANCH: branch, CEZ_BASE: "main", GH_CALLS: calls.replace(/\\/g, "/"), FAKE_ORIGIN: origin.replace(/\\/g, "/"), GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid",
          GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "false", ...env },
      });
      return { code: result.status, out: result.stdout, err: result.stderr };
    },
  };
  write(work, "README.md", "readme\n");
  write(work, "docs/tier.md", "tier: high\n");
  s.commit(work, "init");
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "stage-0");
  write(work, "src/ledger.ts", "export const ledger = 1;\n");
  write(work, "docs/stage0-report.md", "# 地基报告\n");
  s.commit(work, "chore: deliver stage 0");
  git("push", "-q", "origin", "stage-0");
  git("checkout", "-q", "main");
  git("fetch", "-q", "origin");
  return s;
}

const REPAIR = "stage-0-81ab164f";

describe("scope：返修分支挪到 origin/stage-0 上，一次只许一个", { skip }, () => {
  test("FR-01 驾驶舱从 main 开的新分支 stage-0-<后缀>：scope 把它挪到 origin/stage-0；第一次交地基（还没有 origin/stage-0）照旧只认 stage-0", () => {
    const s = server();
    const wt = s.cockpit(REPAIR);
    const r = s.run(wt, REPAIR, ["scope", "foundation"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(s.gitIn(wt)("rev-parse", "HEAD"), s.remote("refs/heads/stage-0"));
    assert.match(r.err, /now starts at origin\/stage-0/);
    assert.equal(s.run(wt, REPAIR, ["scope", "foundation"]).code, 0, "再跑一次不改什么");
    const fresh = server();
    execFileSync("git", ["--git-dir", fresh.origin, "update-ref", "-d", "refs/heads/stage-0"]);
    fresh.git("branch", "-D", "stage-0");
    fresh.git("fetch", "-q", "--prune", "origin");
    const first = fresh.cockpit("stage-0");
    assert.equal(fresh.run(first, "stage-0", ["scope", "foundation"]).code, 0);
    const odd = fresh.cockpit("stage-0-x1");
    const refused = fresh.run(odd, "stage-0-x1", ["scope", "foundation"]);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /needs origin\/stage-0/);
  });
  test("FR-02 main 有新提交：合进返修分支；和 stage-0 冲突时撤掉合并、停下，工作区干净", () => {
    const s = server();
    s.write(s.work, "docs/new.md", "new\n");
    s.commit(s.work, "docs: new main commit");
    s.git("push", "-q", "origin", "main");
    s.git("fetch", "-q", "origin");
    const wt = s.cockpit(REPAIR);
    const r = s.run(wt, REPAIR, ["scope", "foundation"]);
    assert.equal(r.code, 0, r.err);
    const g = s.gitIn(wt);
    assert.equal(spawnSync("git", ["-C", wt, "merge-base", "--is-ancestor", "origin/main", "HEAD"]).status, 0);
    assert.equal(spawnSync("git", ["-C", wt, "merge-base", "--is-ancestor", "origin/stage-0", "HEAD"]).status, 0);
    assert.match(g("log", "-1", "--format=%s"), /^Merge /);
    const c = server();
    c.write(c.work, "docs/stage0-report.md", "# main 上也改了这份\n");
    c.commit(c.work, "docs: conflicting");
    c.git("push", "-q", "origin", "main");
    c.git("fetch", "-q", "origin");
    const wc = c.cockpit(REPAIR);
    const bad = c.run(wc, REPAIR, ["scope", "foundation"]);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /conflict with stage-0/);
    assert.equal(c.gitIn(wc)("status", "--porcelain"), "");
  });
  test("FR-03 另一个地基工作树占着没推回的提交：拒绝；它的头已经在 origin/stage-0 上（推回过的旧运行）就不算", () => {
    const s = server();
    const old = s.cockpit("stage-0-aaaa1111");
    assert.equal(s.run(old, "stage-0-aaaa1111", ["scope", "foundation"]).code, 0);
    const wt = s.cockpit(REPAIR);
    assert.equal(s.run(wt, REPAIR, ["scope", "foundation"]).code, 0, "旧运行的头就是 origin/stage-0");
    s.write(old, "src/x.ts", "x\n");
    s.commit(old, "wip");
    const r = s.run(wt, REPAIR, ["scope", "foundation"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /Another foundation run holds work that is not on origin\/stage-0: branch stage-0-aaaa1111/);
    assert.match(r.err, /git worktree remove --force/);
  });
  test("FR-04 分支名：stage-0 和 stage-0-<后缀> 之外的都拒绝", () => {
    const s = server();
    const wt = s.cockpit("stage-1");
    const r = s.run(wt, "stage-1", ["scope", "foundation"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /Foundation must use stage-0 or a stage-0-<suffix> repair branch/);
  });
});

describe("land：快进推回 stage-0，删掉返修分支", { skip }, () => {
  const repaired = () => {
    const s = server();
    const wt = s.cockpit(REPAIR);
    assert.equal(s.run(wt, REPAIR, ["scope", "foundation"]).code, 0);
    s.write(wt, "src/ledger.ts", "export const ledger = 2;\n");
    const head = s.commit(wt, "fix: repair");
    s.gitIn(wt)("push", "-q", "origin", REPAIR);
    return { s, wt, head };
  };
  test("FR-05 已推送的返修头：stage-0 快进到它，返修分支删掉；只用 gh api 改引用（force=false），不强推", () => {
    const { s, wt, head } = repaired();
    const r = s.run(wt, REPAIR, ["land", "foundation"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(s.remote("refs/heads/stage-0"), head);
    assert.equal(s.hasRemote("refs/heads/" + REPAIR), false);
    assert.ok(s.calls().some((line) => line === `api -X PATCH repos/{owner}/{repo}/git/refs/heads/stage-0 -f sha=${head} -F force=false`), s.calls().join("\n"));
    assert.equal(s.gitIn(wt)("rev-parse", "origin/stage-0"), head, "本地的 origin/stage-0 也跟上");
  });
  test("FR-06 返修期间 stage-0 变了：停下，stage-0 不动，返修分支留着；返修分支没推送也停下；在 stage-0 上（第一次交付）什么也不做", () => {
    const { s, wt } = repaired();
    const other = s.cockpit("stage-0-bbbb2222");
    s.gitIn(other)("reset", "-q", "--hard", "origin/stage-0");
    s.write(other, "docs/other.md", "o\n");
    const moved = s.commit(other, "other");
    s.gitIn(other)("push", "-q", "origin", "HEAD:refs/heads/stage-0");
    const r = s.run(wt, REPAIR, ["land", "foundation"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /stage-0 moved while this repair ran/);
    assert.equal(s.remote("refs/heads/stage-0"), moved);
    assert.equal(s.hasRemote("refs/heads/" + REPAIR), true);
    const unpushed = server();
    const wu = unpushed.cockpit(REPAIR);
    assert.equal(unpushed.run(wu, REPAIR, ["scope", "foundation"]).code, 0);
    unpushed.write(wu, "a.txt", "a\n");
    unpushed.commit(wu, "fix");
    const u = unpushed.run(wu, REPAIR, ["land", "foundation"]);
    assert.equal(u.code, 1);
    assert.match(u.err, /not this repair head/);
    const first = server();
    first.git("checkout", "-q", "stage-0");
    assert.equal(first.run(first.work, "stage-0", ["land", "foundation"]).code, 0);
    assert.deepEqual(first.calls(), []);
  });
});

describe("pr 与正文：一直用头是 stage-0 的那一个草稿 PR", { skip }, () => {
  test("FR-07 已有 PR：只打印编号（不带换行）；没有就开一个草稿（失败路径用失败标题）；不止一个就停下", () => {
    const s = server();
    const wt = s.cockpit(REPAIR);
    const found = s.run(wt, REPAIR, ["pr", "foundation"], { FAKE_PR_LIST: "17" });
    assert.equal(found.code, 0, found.err);
    assert.equal(found.out, "17");
    assert.ok(s.calls().at(-1).startsWith("pr list --head stage-0 --base main --state open"));
    const created = s.run(wt, REPAIR, ["pr", "foundation", "failure"], { FAKE_PR_LIST: "none" });
    assert.equal(created.out, "43");
    assert.ok(s.calls().at(-1).startsWith("pr create --draft --base main --head stage-0 --title [未通过] 地基交付受阻（正文更新中）"), s.calls().at(-1));
    assert.equal(s.run(wt, REPAIR, ["pr", "foundation"], { FAKE_PR_LIST: "ambiguous" }).code, 1);
  });
  test("FR-08 返修分支上：收起草稿、写正文都认头是 stage-0 的 PR；正文的 PR 编号带换行也认", () => {
    const s = server();
    const wt = s.cockpit(REPAIR);
    assert.equal(s.run(wt, REPAIR, ["scope", "foundation"]).code, 0);
    assert.equal(s.run(wt, REPAIR, ["draft", "foundation"], { FAKE_PR_LIST: "17" }).code, 0);
    const body = s.run(wt, REPAIR, ["body", "foundation", "17\n", "handoff"]);
    assert.equal(body.code, 0, body.err);
    assert.ok(s.calls().some((line) => line.startsWith("pr edit 17 --title [待验收] foundation")), s.calls().join("\n"));
    const wrong = s.run(wt, REPAIR, ["body", "foundation", "17", "handoff"], { FAKE_HEAD: REPAIR });
    assert.equal(wrong.code, 1, "PR 的头不是 stage-0 就不认");
  });
});
