// delivery.sh 的 validate / mode / body 在离线临时仓库里的用例（M4A 2.29）：
// 失败落盘的顺序是"提交 → 校验"，所以 validate 必须认 HEAD 里已记录且工作树一致的说明文件，不能只看索引。
// 用 bash 运行真实脚本（Windows 上是 Git Bash）；缺 bash、git、node、jq、timeout 时 B-10 两例 skip，其余需要 bash、git、node。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const script = fileURLToPath(new URL("../../../.ai/bin/delivery.sh", import.meta.url)).replace(/\\/g, "/");
const GIT = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
const NOTE = "docs/stage0-report.md";

function probe(commands) {
  const result = spawnSync("bash", ["-c", commands.map((name) => "command -v " + name + " >/dev/null || { echo missing " + name + "; exit 1; }").join("; ") + "; echo ok"], { encoding: "utf8" });
  if (result.error) return "找不到 bash（" + result.error.code + "）";
  return result.status === 0 && result.stdout.trim() === "ok" ? false : "bash 缺少需要的命令（" + (result.stdout || result.stderr).trim() + "）";
}
const baseReason = probe(["git", "node"]);
const toolsReason = baseReason || probe(["jq", "timeout"]);
if (baseReason) console.log("# 跳过 delivery-blocker-cases：" + baseReason);
else if (toolsReason) console.log("# 跳过 B-10：" + toolsReason + "（需要 jq 与 timeout）");

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
let counter = 0;

const FAKE_GH = `#!/usr/bin/env bash
case "$1 $2" in
  "pr view")
    printf '{"baseRefName":"%s","headRefName":"%s","state":"OPEN","isCrossRepository":false,"isDraft":true,"autoMergeRequest":null}\\n' "$FAKE_BASE" "$FAKE_HEAD"
    ;;
  "pr list")
    printf '%s\n' "\${FAKE_OPEN:-0}"
    ;;
  "pr edit")
    printf '%s\\n' "$@" >> "$GH_CALLS"
    prev=""; for arg in "$@"; do [[ "$prev" == --body-file ]] && cat "$arg" >> "$GH_CALLS"; prev=$arg; done
    ;;
  *) echo "fake gh: unsupported call: $*" >&2; exit 1 ;;
esac
`;

// origin.git（裸库）、work（工作副本）：main 与 integration 都有 README.md 和 docs/tier.md（标准档，delivery-base.mjs 只从 origin/main 读档位）。
function repo() {
  const dir = makeFixtureDir("m4a-delivery-" + process.pid + "-" + counter++);
  dirs.push(dir);
  const work = join(dir, "work");
  const bin = join(dir, "bin");
  const calls = join(dir, "gh-calls.txt");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(calls, "");
  const git = (...args) => execFileSync("git", [...GIT, "-C", work, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "origin.git")]);
  execFileSync("git", ["clone", "-q", join(dir, "origin.git"), work], { stdio: "ignore" });
  git("checkout", "-q", "-B", "main");
  const w = {
    dir, work, git,
    write(path, text) {
      mkdirSync(join(work, path, ".."), { recursive: true });
      writeFileSync(join(work, path), text);
    },
    commit(message) {
      git("add", "-A");
      git("commit", "-q", "-m", message);
    },
    calls: () => readFileSync(calls, "utf8").split("\n").filter(Boolean),
    run(args, env = {}) {
      const base = { ...process.env };
      const pathKey = Object.keys(base).find((key) => key.toLowerCase() === "path") ?? "PATH";
      base[pathKey] = bin.replace(/\\/g, "/") + delimiter + (base[pathKey] ?? "");
      const result = spawnSync("bash", [script, ...args], { cwd: work, env: { ...base, GH_CALLS: calls.replace(/\\/g, "/"), GIT_TERMINAL_PROMPT: "0", ...env }, encoding: "utf8", timeout: 120000 });
      return { code: result.status, out: result.stdout, err: result.stderr };
    },
  };
  w.write("README.md", "readme\n");
  w.write("docs/tier.md", "tier: standard\n");
  w.commit("init");
  git("push", "-q", "origin", "main");
  git("push", "-q", "origin", "main:integration");
  git("fetch", "-q", "origin");
  return w;
}

const foundation = { CEZ_BRANCH: "stage-0", CEZ_BASE: "main" };
const module = { CEZ_BRANCH: "module/shop", CEZ_BASE: "origin/integration" };
const NOT_RECORDED = "The delivery note has not been recorded.";

function stage0(w) {
  w.git("switch", "-q", "-c", "stage-0");
  return w;
}

describe("delivery.sh validate：失败落盘先提交再校验（HEAD 里的说明文件）", { skip: baseReason }, () => {
  test("B-1 地基先校验：说明与改动都没提交 → 退出 1，说明没有记录", () => {
    const w = stage0(repo());
    w.write("src/x.ts", "export const x = 1;\n");
    w.write(NOTE, "blocked: reason\n");
    const got = w.run(["validate", "foundation", "blocker"], foundation);
    assert.equal(got.code, 1, got.err);
    assert.match(got.err, /The delivery note has not been recorded\./);
  });

  test("B-2 地基先提交：提交之后 → 退出 0", () => {
    const w = stage0(repo());
    w.write("src/x.ts", "export const x = 1;\n");
    w.write(NOTE, "blocked: reason\n");
    assert.equal(w.run(["validate", "foundation", "blocker"], foundation).code, 1);
    w.commit("docs: record the delivery blocker");
    const got = w.run(["validate", "foundation", "blocker"], foundation);
    assert.equal(got.code, 0, got.err);
  });

  test("B-4 板块：提交前 1 且同一报错；提交后 0", () => {
    const w = repo();
    w.git("switch", "-q", "-c", "module/shop", "origin/integration");
    w.write("docs/decisions/shop.md", "needs-human: pick one\n");
    const before = w.run(["validate", "module", "blocker"], module);
    assert.equal(before.code, 1, before.err);
    assert.match(before.err, /The delivery note has not been recorded\./);
    w.commit("docs: record the delivery blocker");
    const after = w.run(["validate", "module", "blocker"], module);
    assert.equal(after.code, 0, after.err);
  });

  test("B-5 空说明：已提交但内容为空 → 1，说明为空或无效", () => {
    const w = stage0(repo());
    w.write(NOTE, "");
    w.write("src/x.ts", "export const x = 1;\n");
    w.commit("docs: record the delivery blocker");
    const got = w.run(["validate", "foundation", "blocker"], foundation);
    assert.equal(got.code, 1, got.err);
    assert.match(got.err, /The delivery note is empty or invalid\./);
  });

  test("B-6 没有改动：说明已在 main 上且非空，stage-0 只有空提交 → 1，没有交付改动", () => {
    const w = repo();
    w.write(NOTE, "already on main\n");
    w.commit("docs: note on main");
    w.git("push", "-q", "origin", "main");
    w.git("fetch", "-q", "origin");
    w.git("switch", "-q", "-c", "stage-0");
    w.git("commit", "-q", "--allow-empty", "-m", "empty");
    const got = w.run(["validate", "foundation", "blocker"], foundation);
    assert.equal(got.code, 1, got.err);
    assert.match(got.err, /No delivery changes are present\./);
  });

  test("B-7 只暂存：改动已提交，说明只 git add 不提交 → 1，说明没有记录（旧写法会放行）", () => {
    const w = stage0(repo());
    w.write("src/x.ts", "export const x = 1;\n");
    w.commit("feat: x");
    w.write(NOTE, "blocked: reason\n");
    w.git("add", NOTE);
    const got = w.run(["validate", "foundation", "blocker"], foundation);
    assert.equal(got.code, 1, got.err);
    assert.match(got.err, /The delivery note has not been recorded\./);
  });

  test("B-8 工作树改过：说明已提交，之后在工作树改一行不提交 → 1，同一报错", () => {
    const w = stage0(repo());
    w.write("src/x.ts", "export const x = 1;\n");
    w.write(NOTE, "blocked: reason\nsecond line\n");
    w.commit("docs: record the delivery blocker");
    assert.equal(w.run(["validate", "foundation", "blocker"], foundation).code, 0);
    w.write(NOTE, "blocked: reason\nsecond line changed\n");
    const got = w.run(["validate", "foundation", "blocker"], foundation);
    assert.equal(got.code, 1, got.err);
    assert.match(got.err, /The delivery note has not been recorded\./);
  });

  test("B-9 两种模式：mode 带值、不带值（读上次写下的）、板块 needs-human、不认识的值", () => {
    const w = stage0(repo());
    const a = w.run(["mode", "foundation", "blocked"], foundation);
    assert.equal(a.code, 0, a.err);
    assert.equal(a.out.trim(), "blocked");
    const b = w.run(["mode", "foundation"], foundation);
    assert.equal(b.code, 0, b.err);
    assert.equal(b.out.trim(), "blocked");
    const c = repo();
    c.git("switch", "-q", "-c", "module/shop", "origin/integration");
    const human = c.run(["mode", "module", "needs-human"], module);
    assert.equal(human.code, 0, human.err);
    assert.equal(human.out.trim(), "needs-human");
    const weird = w.run(["mode", "foundation", "weird"], foundation);
    assert.equal(weird.code, 1);
    assert.match(weird.err, /Invalid delivery mode\./);
  });

  test("B-10a 标题：未通过 → body 把 PR 标题改成 [未通过] foundation", { skip: toolsReason }, () => {
    const w = stage0(repo());
    const got = w.run(["body", "foundation", "5", "blocked"], { ...foundation, FAKE_BASE: "main", FAKE_HEAD: "stage-0" });
    assert.equal(got.code, 0, got.err);
    assert.ok(w.calls().includes("[未通过] foundation"), w.calls().join("\n"));
  });

  test("B-10c 受阻：工作树里有审查者的回复原文（local/review/<任务名>/r<轮次>/result.md，分块审查在 r<轮次>/chunks/<块>/result.md）→ 正文按轮次列出路径；需要你决定的不列；修复分支的任务名是 <板块>-fix-<序号>", { skip: toolsReason }, () => {
    const w = stage0(repo());
    for (const round of [1, 2, 10]) w.write("local/review/stage-0/r" + round + "/result.md", "REVIEW-FINDINGS\n");
    w.write("local/review/stage-0/r3/chunks/c2/result.md", "REVIEW-FINDINGS\n");
    const got = w.run(["body", "foundation", "5", "blocked"], { ...foundation, FAKE_BASE: "main", FAKE_HEAD: "stage-0" });
    assert.equal(got.code, 0, got.err);
    const lines = w.calls();
    assert.ok(lines.some((line) => line.startsWith("审查者写出的意见原文留在本次任务工作树里")), lines.join("\n"));
    assert.deepEqual(lines.filter((line) => line.startsWith("- `local/review/")), ["- `local/review/stage-0/r1/result.md`", "- `local/review/stage-0/r2/result.md`", "- `local/review/stage-0/r3/chunks/c2/result.md`", "- `local/review/stage-0/r10/result.md`"]);
    const human = stage0(repo());
    human.write("local/review/stage-0/r1/result.md", "x\n");
    assert.equal(human.run(["body", "foundation", "5", "needs-human"], { ...foundation, FAKE_BASE: "main", FAKE_HEAD: "stage-0" }).code, 0);
    assert.ok(!human.calls().some((line) => line.startsWith("- `local/review/")));
    const fix = repo();
    fix.git("switch", "-q", "-c", "fix/shop-3", "origin/integration");
    fix.write("local/review/shop-fix-3/r1/result.md", "x\n");
    const fixed = fix.run(["body", "module", "5", "blocked"], { CEZ_BRANCH: "fix/shop-3", CEZ_BASE: "origin/integration", FAKE_BASE: "integration", FAKE_HEAD: "fix/shop-3" });
    assert.equal(fixed.code, 0, fixed.err);
    assert.ok(fix.calls().includes("- `local/review/shop-fix-3/r1/result.md`"), fix.calls().join("\n"));
  });

  test("B-10b 标题：需要你决定 → body 把 PR 标题改成 [需要你决定] shop", { skip: toolsReason }, () => {
    const w = repo();
    w.git("switch", "-q", "-c", "module/shop", "origin/integration");
    const got = w.run(["body", "module", "5", "needs-human"], { ...module, FAKE_BASE: "integration", FAKE_HEAD: "module/shop" });
    assert.equal(got.code, 0, got.err);
    assert.ok(w.calls().includes("[需要你决定] shop"), w.calls().join("\n"));
    assert.ok(w.calls().includes("<!-- park-cause v1 code=other -->"), "没写停因码时正文里是 other");
  });

  test("B-11 停因码：park-cause 只收枚举里的码、只用于板块；needs-human 的正文带上最后写下的那个", { skip: toolsReason }, () => {
    const w = repo();
    w.git("switch", "-q", "-c", "module/shop", "origin/integration");
    const ok = w.run(["park-cause", "module", "ai-deferred"], module);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(ok.out.trim(), "ai-deferred");
    for (const bad of ["weird", "must-human:8", ""]) {
      const got = w.run(["park-cause", "module", bad], module);
      assert.equal(got.code, 1, bad);
      assert.match(got.err, /Unknown park cause\./);
    }
    assert.equal(w.run(["park-cause", "module", "must-human:3"], module).code, 0);
    const body = w.run(["body", "module", "5", "needs-human"], { ...module, FAKE_BASE: "integration", FAKE_HEAD: "module/shop" });
    assert.equal(body.code, 0, body.err);
    assert.ok(w.calls().includes("<!-- park-cause v1 code=must-human:3 -->"), w.calls().join("\n"));
    // 码和分支一起记：同一个工作树换到别的板块（本地版）时，上一个板块的码不带过去
    writeFileSync(join(w.work, w.git("rev-parse", "--git-path", "cezar-park-cause").trim()), "module/cart ai-deferred\n");
    const again = w.run(["body", "module", "5", "needs-human"], { ...module, FAKE_BASE: "integration", FAKE_HEAD: "module/shop" });
    assert.equal(again.code, 0, again.err);
    assert.ok(w.calls().includes("<!-- park-cause v1 code=other -->"), "别的分支记的码不算");
    const f = stage0(repo());
    const refused = f.run(["park-cause", "foundation", "infra"], foundation);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /Only module deliveries record a park cause\./);
  });
});

describe("delivery.sh scope：续做（远端已有板块分支和一个开着的 PR）", { skip: baseReason || toolsReason }, () => {
  function resumable() {
    const w = repo();
    w.git("switch", "-q", "-c", "module/shop", "origin/integration");
    w.write("src/shop.ts", "v1\n");
    w.commit("shop: first attempt");
    w.git("push", "-q", "origin", "module/shop");
    const earlier = w.git("rev-parse", "HEAD").trim();
    w.git("switch", "-q", "-c", "advance", "origin/integration");
    w.write("src/other.ts", "other\n");
    w.commit("integration moved on");
    w.git("push", "-q", "origin", "advance:integration");
    w.git("fetch", "-q", "origin");
    w.git("switch", "-q", "-C", "module/shop", "origin/integration");
    return { w, earlier };
  }
  test("R-1 正好一个开着的 PR：新开的分支对到远端头，再合进 integration 的新提交，scope 退出 0", () => {
    const { w, earlier } = resumable();
    const got = w.run(["scope", "module"], { ...module, FAKE_OPEN: "1" });
    assert.equal(got.code, 0, got.err);
    assert.match(got.err, /Resumed module\/shop at/);
    assert.equal(w.git("merge-base", "--is-ancestor", earlier, "HEAD").length >= 0, true);
    assert.ok(readFileSync(join(w.work, "src/shop.ts"), "utf8").includes("v1"), "接着上一次的提交");
    assert.ok(readFileSync(join(w.work, "src/other.ts"), "utf8").includes("other"), "合进了 integration 的新提交");
  });
  test("R-2 没有开着的 PR：不动（照常从 integration 头开始）；两个开着的 PR：停下", () => {
    const { w } = resumable();
    const before = w.git("rev-parse", "HEAD").trim();
    assert.equal(w.run(["scope", "module"], { ...module, FAKE_OPEN: "0" }).code, 0);
    assert.equal(w.git("rev-parse", "HEAD").trim(), before);
    const two = w.run(["scope", "module"], { ...module, FAKE_OPEN: "2" });
    assert.equal(two.code, 1);
    assert.match(two.err, /More than one open pull request/);
  });
  test("R-4 分支已经包含远端头（本地版接着做、多了没推送的提交）：不重置，只合交付分支", () => {
    const { w, earlier } = resumable();
    w.git("reset", "-q", "--hard", earlier);
    w.write("src/more.ts", "more\n");
    w.commit("local work on top");
    const before = w.git("rev-parse", "HEAD").trim();
    const got = w.run(["scope", "module"], { ...module, FAKE_OPEN: "1" });
    assert.equal(got.code, 0, got.err);
    assert.doesNotMatch(got.err, /Resumed/);
    w.git("merge-base", "--is-ancestor", before, "HEAD");
    assert.ok(readFileSync(join(w.work, "src/other.ts"), "utf8").includes("other"), "合进了 integration 的新提交");
  });
  test("R-5 续做时把提交服务存下的审查与判断记录（公共 git 目录 resume-carry/<板块>/）拷回 local/，拷完删掉存档", () => {
    const { w } = resumable();
    const common = join(w.work, w.git("rev-parse", "--git-common-dir").trim());
    mkdirSync(join(common, "resume-carry", "shop", "review", "shop", "r1"), { recursive: true });
    writeFileSync(join(common, "resume-carry", "shop", "review", "shop", "r1", "receipt.json"), "{}\n");
    mkdirSync(join(common, "resume-carry", "shop", "judge", "shop"), { recursive: true });
    writeFileSync(join(common, "resume-carry", "shop", "judge", "shop", "history.json"), "[]\n");
    const got = w.run(["scope", "module"], { ...module, FAKE_OPEN: "1" });
    assert.equal(got.code, 0, got.err);
    assert.match(got.err, /Restored the review and judgement records/);
    assert.equal(readFileSync(join(w.work, "local", "review", "shop", "r1", "receipt.json"), "utf8"), "{}\n");
    assert.equal(readFileSync(join(w.work, "local", "judge", "shop", "history.json"), "utf8"), "[]\n");
    assert.throws(() => readFileSync(join(common, "resume-carry", "shop", "judge", "shop", "history.json")), "存档拷完删掉");
  });
  test("R-3 这一次运行已经有自己的提交：不覆盖，停下", () => {
    const { w } = resumable();
    w.write("src/new.ts", "x\n");
    w.commit("work of this run");
    const got = w.run(["scope", "module"], { ...module, FAKE_OPEN: "1" });
    assert.equal(got.code, 1);
    assert.match(got.err, /already has commits that are not on the resumed branch/);
  });
  test("R-6 分支名带 Cezar 的后缀、原分支还有开着的 PR：停下，不从头重写；原分支没有开着的 PR 就照常", () => {
    const { w } = resumable();
    w.git("switch", "-q", "-C", "module/shop-0abc1234", "origin/integration");
    const suffixed = { CEZ_BRANCH: "module/shop-0abc1234", CEZ_BASE: "origin/integration" };
    const got = w.run(["scope", "module"], { ...suffixed, FAKE_OPEN: "1" });
    assert.equal(got.code, 1);
    assert.match(got.err, /while module\/shop has an open pull request/);
    assert.equal(w.run(["scope", "module"], { ...suffixed, FAKE_OPEN: "0" }).code, 0);
  });
});
