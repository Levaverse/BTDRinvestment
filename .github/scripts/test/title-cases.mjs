// 交付标题（2.16）：failure-title.sh 的判断，delivery.sh title 操作，automerge.sh 在转就绪前改写标题、合并前再读一次并带显式提交标题。
// 用 bash 运行真实的脚本（Windows 上是 Git Bash；缺 bash、git、node、jq、timeout 时整组 skip 并打印原因）。
// 夹具：种子仓库造全部提交 → 裸仓库 origin → 工作副本（当前分支是被测分支，停在已审提交上，cezar-ci-head、cezar-ci-result 写好）。
// PATH 最前放假 gh：按状态目录里的文件应答 `pr view`（含 `--json title`）、`pr edit`、`pr ready [--undo]`、`pr merge --disable-auto`、合并请求，
// 每次调用追加到 calls.log。独立审查的核对（review-record.mjs）换成退出 0 的桩（放在夹具的 origin/main 上，从可信副本运行），它自己的用例在 review-record-cases.mjs。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRepo } from "./helpers/fake-repo.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const protectedList = readFileSync(new URL("../../protected-paths.txt", import.meta.url), "utf8");
const aiBin = fileURLToPath(new URL("../../../.ai/bin", import.meta.url));
const githubScripts = fileURLToPath(new URL("..", import.meta.url));
const posix = (path) => path.replaceAll("\\", "/");
const PR = 5;

function probeBash() {
  const probe = spawnSync("bash", ["-c", 'for c in git node jq timeout; do command -v "$c" >/dev/null || { echo "missing $c"; exit 1; }; done; echo ok'], { encoding: "utf8" });
  if (probe.error) return "找不到 bash（" + probe.error.code + "），title-cases 没有运行";
  if (probe.status !== 0 || probe.stdout.trim() !== "ok") return "bash 缺少需要的命令（" + (probe.stdout || probe.stderr).trim() + "），title-cases 没有运行";
  return false;
}
const skipReason = probeBash();
if (skipReason) console.log("# 跳过 title-cases：" + skipReason);

const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STATE/calls.log"
rd() { local v; read -r v < "$STATE/$1"; printf '%s' "$v"; }
case "$1 $2" in
  "pr view")
    if [[ "$*" == *"--json title"* ]]; then
      n=$(( $(rd title_reads) + 1 )); echo "$n" > "$STATE/title_reads"
      from=$(rd title_fail_from)
      if [[ "$from" != 0 && "$n" -ge "$from" ]]; then exit 1; fi
      cat "$STATE/title"
      exit 0
    fi
    printf '{"headRefOid":"%s","baseRefName":"integration","headRefName":"%s","state":"%s","isCrossRepository":false,"isDraft":%s,"autoMergeRequest":null,"mergeStateStatus":"CLEAN"}\\n' \\
      "$(rd sha)" "$(rd branch)" "$(rd state)" "$(rd draft)"
    ;;
  "pr edit")
    [[ -f "$STATE/edit_fail" ]] && exit 1
    if [[ ! -f "$STATE/edit_noop" ]]; then
      while [[ $# -gt 0 ]]; do
        if [[ "$1" == --title ]]; then printf '%s\\n' "$2" > "$STATE/title"; fi
        shift
      done
    fi
    ;;
  "pr ready")
    if [[ "\${4:-}" == --undo ]]; then echo true > "$STATE/draft"; else echo false > "$STATE/draft"; fi
    ;;
  "pr merge") ;;
  "api --method")
    echo MERGED > "$STATE/state"; echo true
    ;;
  *) echo "fake gh: unsupported call: $*" >&2; exit 1 ;;
esac
`;

const REVIEW_STUB = "console.log('review stub 0');\nprocess.exit(0);\n";

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "core.autocrlf=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

let prototypeWorld;
function prototype() {
  if (prototypeWorld) return prototypeWorld;
  const seed = createRepo("title-proto-seed");
  const base = seed.commit({ ".github/protected-paths.txt": protectedList, "package.json": "{}\n", "src/features/shop/page.tsx": "shop\n" }, "base", "integration");
  // delivery-base.mjs 只从 origin/main 的 docs/tier.md 读档位：标准档，交付分支是 integration。
  seed.commit({ "docs/tier.md": "tier: standard\n" }, "tier", "main");
  const heads = {};
  for (const branch of ["module/shop", "fix/shop-3", "report/2026-12-14"]) {
    seed.branch(branch, base);
    heads[branch] = seed.commit({ ["docs/" + branch.replaceAll("/", "-") + ".md"]: "x\n" }, branch, branch);
  }
  // origin/main：automerge.sh 核对独立审查前会 fetch origin main 并从固定提交导出可信副本（M6B 批量审查修复），所以种子仓库要有 main：
  // 真的 trusted-export.mjs 加一个退出 0 的桩 review-record.mjs（核对本身的用例在 review-record-cases.mjs）。
  seed.commit({ ".ai/bin/trusted-export.mjs": readFileSync(join(aiBin, "trusted-export.mjs"), "utf8"), ".github/scripts/review-record.mjs": REVIEW_STUB, ".github/scripts/tier.mjs": "// stub\n" }, "trusted main", "main");
  const origin = makeFixtureDir("title-proto-origin");
  const bin = makeFixtureDir("title-proto-bin");
  const tpl = makeFixtureDir("title-proto-tpl");
  cpSync(aiBin, join(tpl, ".ai", "bin"), { recursive: true });
  cpSync(githubScripts, join(tpl, ".github", "scripts"), { recursive: true, filter: (source) => !/[\\/](test|node_modules)([\\/]|$)/.test(source.slice(githubScripts.length)) });
  writeFileSync(join(tpl, ".github", "scripts", "review-record.mjs"), REVIEW_STUB);
  dirs.push(seed.dir, origin, bin, tpl);
  git(seed.dir, "clone", "--quiet", "--bare", seed.dir, origin);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  prototypeWorld = { heads, origin, bin, tpl };
  return prototypeWorld;
}

// 一个世界：工作副本在 branch 上，PR 标题 title，草稿 draft。
function world(name, { branch = "module/shop", title = "[未通过] shop", draft = true } = {}) {
  const { heads, origin, bin, tpl } = prototype();
  const work = makeFixtureDir(name + "-work");
  const state = makeFixtureDir(name + "-state");
  dirs.push(work, state);
  git(work, "clone", "--quiet", "--no-checkout", origin, work);
  git(work, "checkout", "--quiet", "-B", branch, "origin/" + branch);
  writeFileSync(join(work, ".git", "cezar-ci-head"), heads[branch] + "\n");
  writeFileSync(join(work, ".git", "cezar-ci-result"), "green " + PR + "\n");
  const set = (file, text) => writeFileSync(join(state, file), text + "\n");
  set("sha", heads[branch]);
  set("branch", branch);
  set("state", "OPEN");
  set("draft", String(draft));
  set("title", title);
  set("title_reads", "0");
  set("title_fail_from", "0");
  writeFileSync(join(state, "calls.log"), "");
  const w = {
    set, work, state, head: heads[branch],
    flag: (file) => writeFileSync(join(state, file), "1\n"),
    calls: () => readFileSync(join(state, "calls.log"), "utf8").split("\n").filter(Boolean),
    value: (file) => readFileSync(join(state, file), "utf8").trim(),
    env() {
      const env = { ...process.env };
      const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
      env[pathKey] = bin + delimiter + (env[pathKey] ?? "");
      Object.assign(env, { CEZ_BASE: "integration", CEZ_BRANCH: branch, STATE: posix(state), GIT_TERMINAL_PROMPT: "0" });
      return env;
    },
    run(script = "automerge.sh", ...args) {
      const result = spawnSync("bash", [posix(join(tpl, ".ai", "bin", script)), ...(args.length ? args : [String(PR)])], { cwd: work, env: w.env(), encoding: "utf8", timeout: 180000 });
      return { code: result.status, out: result.stdout, err: result.stderr };
    },
  };
  return w;
}

const indexOf = (calls, prefix) => calls.findIndex((line) => line.startsWith(prefix));

describe("automerge.sh：合并前把失败标题改成交付标题", { skip: skipReason }, () => {
  test("T-1 标题 [未通过] shop：改标题（带正文）在 pr ready 之前，合并请求带显式提交标题，退出 0", () => {
    const w = world("t1");
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    const calls = w.calls();
    const edit = indexOf(calls, "pr edit " + PR + " --title feat(shop): 交付板块 shop --body-file");
    assert.ok(edit >= 0, calls.join("\n"));
    const ready = indexOf(calls, "pr ready " + PR);
    assert.ok(ready > edit, "改标题要在转就绪之前：\n" + calls.join("\n"));
    const merge = calls.find((line) => line.startsWith("api --method PUT"));
    assert.ok(merge?.includes("commit_title=feat(shop): 交付板块 shop (#" + PR + ")"), merge);
    assert.equal(w.value("title"), "feat(shop): 交付板块 shop");
  });

  test("T-2 改标题失败：不发合并请求，没有 pr ready，退出 1", () => {
    const w = world("t2");
    w.flag("edit_fail");
    const got = w.run();
    assert.equal(got.code, 1, got.err);
    assert.equal(w.calls().filter((line) => line.startsWith("api --method PUT")).length, 0);
    assert.equal(w.calls().filter((line) => line === "pr ready " + PR).length, 0);
    assert.match(got.err, /Could not set the delivery title/);
  });

  test("T-3 改标题没生效（合并前再读仍是 [需要你决定] shop）：不发合并请求，调用 pr ready --undo，退出 1", () => {
    const w = world("t3", { title: "[需要你决定] shop" });
    w.flag("edit_noop");
    const got = w.run();
    assert.equal(got.code, 1, got.err);
    assert.equal(w.calls().filter((line) => line.startsWith("api --method PUT")).length, 0);
    assert.ok(w.calls().includes("pr ready " + PR + " --undo"), w.calls().join("\n"));
    assert.match(got.err, /still a failure title/);
  });

  test("T-4 标题本来就是 shop：只改标题不改正文；合并请求带 feat(shop) 标题", () => {
    const w = world("t4", { title: "shop" });
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    const edit = w.calls().find((line) => line.startsWith("pr edit"));
    assert.equal(edit, "pr edit " + PR + " --title feat(shop): 交付板块 shop");
    assert.ok(w.calls().find((line) => line.startsWith("api --method PUT")).includes("commit_title=feat(shop): 交付板块 shop (#" + PR + ")"));
  });

  test("T-5 分支 fix/shop-3：标题是 fix(shop): 返修 shop-3", () => {
    const w = world("t5", { branch: "fix/shop-3", title: "[未通过] shop" });
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    assert.equal(w.value("title"), "fix(shop): 返修 shop-3");
    assert.ok(w.calls().find((line) => line.startsWith("api --method PUT")).includes("commit_title=fix(shop): 返修 shop-3 (#" + PR + ")"));
  });

  test("T-6 合并前读标题时 gh 失败：不发合并请求，退出 1", () => {
    const w = world("t6", { title: "shop" });
    w.set("title_fail_from", "2");
    const got = w.run();
    assert.equal(got.code, 1, got.err);
    assert.equal(w.calls().filter((line) => line.startsWith("api --method PUT")).length, 0);
    assert.match(got.err, /unreadable or still a failure title/);
    assert.ok(w.calls().includes("pr ready " + PR + " --undo"));
  });

  test("T-9 报告分支：只改标题（docs(report): 日期 总报告），不带 --body-file；合并请求带同一标题", () => {
    const w = world("t9", { branch: "report/2026-12-14", title: "[待验收] report" });
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    const edit = w.calls().find((line) => line.startsWith("pr edit"));
    assert.equal(edit, "pr edit " + PR + " --title docs(report): 2026-12-14 总报告");
    assert.ok(w.calls().find((line) => line.startsWith("api --method PUT")).includes("commit_title=docs(report): 2026-12-14 总报告 (#" + PR + ")"));
  });

  test("T-10 每种失败前缀都被认出：[blocked、Draft: delivery blocked、[待验收]、[需要你决定] 都会被改写；feat(…) 开头的不当失败标题", () => {
    for (const title of ["[blocked shop attempt 2] x", "Draft: delivery blocked", "[待验收] shop", "[需要你决定] shop"]) {
      const w = world("t10", { title });
      const got = w.run();
      assert.equal(got.code, 0, title + "\n" + got.err);
      assert.ok(w.calls().find((line) => line.startsWith("pr edit")).includes("--body-file"), title);
    }
  });
});

describe("failure-title.sh", { skip: skipReason }, () => {
  function runIn(args) {
    const { tpl } = prototype();
    const dir = makeFixtureDir("title-lib");
    dirs.push(dir);
    execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
    const result = spawnSync("bash", [posix(join(tpl, ".ai", "bin", "failure-title.sh")), ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, CEZ_BASE: "", CEZ_BRANCH: "" } });
    return { code: result.status, out: result.stdout.trim() };
  }

  test("T-7 is-failure：失败标题退出 0，普通标题 1，没有参数 2（在 main 上、没有 CEZ_* 变量也能运行）", () => {
    assert.equal(runIn(["is-failure", "Draft: delivery blocked x"]).code, 0);
    assert.equal(runIn(["is-failure", "[未通过] shop"]).code, 0);
    assert.equal(runIn(["is-failure", "feat(shop): x"]).code, 1);
    assert.equal(runIn(["is-failure", "docs(report): 2026-12-14 总报告"]).code, 1);
    assert.equal(runIn([]).code, 2);
    assert.equal(runIn(["is-failure"]).code, 2);
    assert.equal(runIn(["frobnicate", "x"]).code, 2);
  });

  test("T-8 title-for：报告分支输出 docs(report): 2026-12-14 总报告；未知分支退出 2；板块与返修的形状", () => {
    assert.deepEqual(runIn(["title-for", "report/2026-12-14"]), { code: 0, out: "docs(report): 2026-12-14 总报告" });
    assert.equal(runIn(["title-for", "main"]).code, 2);
    assert.deepEqual(runIn(["title-for", "module/shop"]), { code: 0, out: "feat(shop): 交付板块 shop" });
    assert.deepEqual(runIn(["title-for", "fix/cart-12"]), { code: 0, out: "fix(cart): 返修 cart-12" });
    assert.deepEqual(runIn(["title-for", "stage-0"]), { code: 0, out: "feat(foundation): 交付地基" });
    assert.equal(runIn(["title-for", "fix/cart"]).code, 2);
  });
});
