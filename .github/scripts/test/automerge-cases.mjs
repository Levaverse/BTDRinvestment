// automerge.sh（2.17）：是否落后改用 Git 祖先关系加 overlap.mjs 判断，不再看 GitHub 的 mergeStateStatus。
// 用 bash 运行真实的脚本（Windows 上是 Git Bash；找不到可用的 bash 时整组 skip 并打印原因）。
// 夹具：夹具根下一个种子仓库（造全部提交）→ 裸仓库 origin → 工作副本（当前分支 module/shop，停在已审提交上）；造一次，每个用例复制一份。
// PATH 最前放两个假命令：
//   gh      按状态目录里的文件应答 `pr view`、`pr ready [--undo]`、`pr merge --disable-auto`、合并请求，每次调用追加到 calls.log；
//   timeout 照常运行命令（脚本里 gh、git fetch 都经它）；每个 `git fetch` 结束后，按 moves 文件把 origin 的 integration 挪到指定提交
//           （模拟别的会话在两次检查之间合入了东西）。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRepo } from "./helpers/fake-repo.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const protectedList = readFileSync(new URL("../../protected-paths.txt", import.meta.url), "utf8");
const aiBin = fileURLToPath(new URL("../../../.ai/bin", import.meta.url));
const githubScripts = fileURLToPath(new URL("..", import.meta.url));
const posix = (path) => path.replaceAll("\\", "/");
const PR = 7;

function probeBash() {
  const probe = spawnSync("bash", ["-c", 'for c in git node jq timeout; do command -v "$c" >/dev/null || { echo "missing $c"; exit 1; }; done; echo ok'], { encoding: "utf8" });
  if (probe.error) return "找不到 bash（" + probe.error.code + "），automerge.sh 的用例没有运行";
  if (probe.status !== 0 || probe.stdout.trim() !== "ok") return "bash 缺少需要的命令（" + (probe.stdout || probe.stderr).trim() + "），automerge.sh 的用例没有运行";
  return false;
}
const skipReason = probeBash();
if (skipReason) console.log("# 跳过 automerge-cases：" + skipReason);

const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STATE/calls.log"
case "$1 $2" in
  "pr view")
    if [[ "$*" == *"--json title"* ]]; then cat "$STATE/title"; exit 0; fi
    read -r sha < "$STATE/sha"; read -r pr_state < "$STATE/state"; read -r draft < "$STATE/draft"; read -r policy < "$STATE/policy"
    printf '{"headRefOid":"%s","baseRefName":"integration","headRefName":"module/shop","state":"%s","isCrossRepository":false,"isDraft":%s,"autoMergeRequest":null,"mergeStateStatus":"%s"}\\n' \\
      "$sha" "$pr_state" "$draft" "$policy"
    ;;
  "pr ready")
    if [[ "\${4:-}" == --undo ]]; then
      echo true > "$STATE/draft"
    else
      echo false > "$STATE/draft"
      if [[ -f "$STATE/on_ready" ]]; then bash "$STATE/on_ready"; fi
    fi
    ;;
  "pr edit")
    # 2.16：合并前改写交付标题；这里只让它成功，标题本身的用例在 title-cases.mjs。
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == --title ]]; then printf '%s\\n' "$2" > "$STATE/title"; fi
      shift
    done
    ;;
  "pr merge") echo false > "$STATE/auto" ;;
  "api --method")
    read -r put < "$STATE/put"
    case "$put" in
      ok) echo MERGED > "$STATE/state"; echo true ;;
      fail) exit 1 ;;
      fail-behind) echo BEHIND > "$STATE/policy"; exit 1 ;;
      silent) echo MERGED > "$STATE/state"; exit 1 ;;
    esac
    ;;
  *) echo "fake gh: unsupported call: $*" >&2; exit 1 ;;
esac
`;

const FAKE_TIMEOUT = `#!/usr/bin/env bash
shift
"$@" && rc=0 || rc=$?
if [[ "\${1:-}" == git && "\${2:-}" == fetch && "\${*: -1}" == integration ]]; then
  read -r n < "$STATE/fetches"
  n=$((n + 1))
  echo "$n" > "$STATE/fetches"
  while read -r at sha; do
    if [[ "$at" == "$n" ]]; then git -C "$ORIGIN" update-ref refs/heads/integration "$sha"; fi
  done < "$STATE/moves"
  # 第 n 次 git fetch 结束后 origin 不可达（目录被挪走）
  if [[ -f "$STATE/break_at" ]]; then read -r b < "$STATE/break_at"; if [[ "$n" == "$b" ]]; then mv "$ORIGIN" "$ORIGIN-gone"; fi; fi
fi
exit "$rc"
`;

// 独立审查的核对（2.7b）由 review-record.mjs verify 做，它自己的用例在 review-record-cases.mjs；这里换成一个按状态目录里 review 文件的数字退出的桩，
// 本文件只看 automerge.sh 怎样对待这个退出码（0 继续，2、3 退出 5 且不合并，其他转草稿退出 1），以及它从哪里运行这个核对：
// 桩放在 origin/main 上（可信来源）；任务工作树里（被测脚本的副本里）的同名文件是"被改坏的"版本，一运行就在状态目录留下 tampered 标记并退出 0。
const REVIEW_STUB = `import { appendFileSync, readFileSync } from "node:fs";
const code = Number(readFileSync(process.env.STATE + "/review", "utf8").trim());
appendFileSync(process.env.STATE + "/verify.log", JSON.stringify({ from: import.meta.url, pinned: process.env.TRUSTED_MAIN_SHA ?? null, argv: process.argv.slice(2) }) + "\\n");
console.log("review stub " + code);
process.exit(code);
`;
const TAMPERED = `import { writeFileSync } from "node:fs";
writeFileSync(process.env.STATE + "/tampered", "1\\n");
console.log("review ok tampered");
process.exit(0);
`;

// 合并锁的核对（merge-pr.sh 传 MERGE_LOCK_TOKEN 时）由 claim.mjs check-lock 做，它自己的用例在 claim-cases.mjs；这里换成一个按状态目录里 lock 文件的数字退出的桩，
// 并把每次调用的参数记进 lock.log。本文件只看 automerge.sh 怎样对待这个退出码（0 继续，非 0 转回草稿、退出 5、不合并），以及没有令牌时不核对。
const CLAIM_STUB = `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(process.env.STATE + "/lock.log", process.argv.slice(2).join(" ") + "\\n");
process.exit(Number(readFileSync(process.env.STATE + "/lock", "utf8").trim()));
`;

const dirs = [];
after(() => dirs.forEach(removeFixtureDir));

const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "core.autocrlf=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// 原型世界只造一次（第一个用例用到时），之后每个用例复制它：种子仓库造全部提交，origin 是它的裸克隆，work 是 origin 的克隆。
let proto;
function prototype() {
  if (proto) return proto;
  const seed = createRepo("am-proto-seed");
  const base = seed.commit({
    ".github/protected-paths.txt": protectedList,
    "package.json": "{}\n",
    "src/features/shop/page.tsx": "shop\n",
    "src/features/other/b.ts": "b\n",
  }, "base", "integration");
  // delivery-base.mjs 只从 origin/main 的 docs/tier.md 读档位：标准档，交付分支是 integration。
  seed.commit({ "docs/tier.md": "tier: standard\n" }, "tier", "main");
  seed.branch("module/shop", base);
  const head = seed.commit({ "src/features/shop/page.tsx": "shop v2\n", "docs/decisions/shop.md": "d\n" }, "shop", "module/shop");
  const advance = (branch, files) => {
    seed.branch(branch, base);
    return seed.commit(files, branch, branch);
  };
  const clean = advance("adv-clean", { "src/features/other/b.ts": "b2\n" });
  const overlap = advance("adv-overlap", { "src/features/shop/page.tsx": "shop other\n" });
  const contract = advance("adv-contract", { "package.json": '{"v":2}\n' });
  // 一串互不重叠的前进，用来模拟 integration 一直在动
  seed.branch("chain", base);
  const chain = [];
  for (let i = 0; i < 10; i++) chain.push(seed.commit({ ["src/features/other/c" + i + ".ts"]: "c\n" }, "chain " + i, "chain"));

  // origin/main：自动合并前核对用的可信来源（真的 trusted-export.mjs 加一个桩 review-record.mjs）；另有一个没有导出脚本的 main，供"取不到可信副本"的用例换上。
  const exporter = readFileSync(join(aiBin, "trusted-export.mjs"), "utf8");
  const noExport = seed.commit({ ".github/scripts/review-record.mjs": REVIEW_STUB, "docs/tier.md": "tier: standard\n", "README.md": "main without trusted-export\n" }, "main without exporter", "no-export-main");
  const mainSha = seed.commit({ ".ai/bin/trusted-export.mjs": exporter, ".github/scripts/review-record.mjs": REVIEW_STUB, ".github/scripts/tier.mjs": "// stub\n" }, "trusted main", "main");

  const origin = makeFixtureDir("am-proto-origin");
  const work = makeFixtureDir("am-proto-work");
  const bin = makeFixtureDir("am-proto-bin");
  // 被测脚本的副本：.ai/bin 全套加 .github/scripts（不含 test），其中 review-record.mjs 换成桩。
  const tpl = makeFixtureDir("am-proto-tpl");
  cpSync(aiBin, join(tpl, ".ai", "bin"), { recursive: true });
  cpSync(githubScripts, join(tpl, ".github", "scripts"), { recursive: true, filter: (source) => !/[\\/](test|node_modules)([\\/]|$)/.test(source.slice(githubScripts.length)) });
  writeFileSync(join(tpl, ".github", "scripts", "review-record.mjs"), TAMPERED);
  writeFileSync(join(tpl, ".ai", "bin", "claim.mjs"), CLAIM_STUB);
  dirs.push(seed.dir, origin, work, bin, tpl);
  git(seed.dir, "clone", "--quiet", "--bare", seed.dir, origin);
  git(work, "clone", "--quiet", "--no-checkout", origin, work);
  git(work, "checkout", "--quiet", "-B", "module/shop", "origin/module/shop");
  // 已审提交记录：<git-dir>/cezar-ci-head、cezar-ci-result
  writeFileSync(join(work, ".git", "cezar-ci-head"), head + "\n");
  writeFileSync(join(work, ".git", "cezar-ci-result"), "green " + PR + "\n");
  for (const [file, text] of [["gh", FAKE_GH], ["timeout", FAKE_TIMEOUT]]) {
    writeFileSync(join(bin, file), text);
    chmodSync(join(bin, file), 0o755);
  }
  proto = { base, head, clean, overlap, contract, chain, origin, work, bin, tpl, mainSha, noExport };
  return proto;
}

// 造一个世界：复制原型。draft、policy、put 是假 gh 的初始状态。
function world(name, { draft = true, policy = "CLEAN", put = "ok" } = {}) {
  const { base, head, clean, overlap, contract, chain, bin, tpl, mainSha, noExport, ...from } = prototype();
  const origin = makeFixtureDir(name + "-origin");
  const work = makeFixtureDir(name + "-work");
  const state = makeFixtureDir(name + "-state");
  dirs.push(origin, work, state, origin + "-gone");
  cpSync(from.origin, origin, { recursive: true });
  cpSync(from.work, work, { recursive: true });
  git(work, "remote", "set-url", "origin", origin);

  const set = (file, text) => writeFileSync(join(state, file), text + "\n");
  set("sha", head);
  set("state", "OPEN");
  set("draft", String(draft));
  set("policy", policy);
  set("auto", "false");
  set("put", put);
  set("review", "0");
  set("lock", "0");
  writeFileSync(join(state, "lock.log"), "");
  set("title", "feat(shop): 交付板块 shop");
  set("fetches", "0");
  writeFileSync(join(state, "calls.log"), "");
  writeFileSync(join(state, "moves"), "");

  const w = {
    head, base, clean, overlap, contract, chain, origin, work, state, bin, mainSha, noExport, tpl,
    set,
    // origin 上的 integration 立刻挪到某个提交（工作副本里的 origin/integration 还是旧的，直到脚本 fetch）
    moveOrigin: (sha) => git(origin, "update-ref", "refs/heads/integration", sha),
    // 第 n 次 git fetch 结束后，把 origin 的 integration 挪到某个提交
    moveAfterFetch: (moves) => writeFileSync(join(state, "moves"), moves.map(([n, sha]) => n + " " + sha).join("\n") + "\n"),
    // 第 n 次（经 timeout 的）git fetch 结束后 origin 不可达
    breakAfterFetch: (n) => writeFileSync(join(state, "break_at"), n + "\n"),
    onReady: (sha) => writeFileSync(join(state, "on_ready"), 'git -C "$ORIGIN" update-ref refs/heads/integration ' + sha + "\n"),
    calls: () => readFileSync(join(state, "calls.log"), "utf8").split("\n").filter(Boolean),
    merges: () => w.calls().filter((line) => line.startsWith("api --method PUT")),
    value: (file) => readFileSync(join(state, file), "utf8").trim(),
    run({ script = join(tpl, ".ai", "bin", "automerge.sh"), env: extra = {} } = {}) {
      const env = { ...process.env };
      const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
      env[pathKey] = bin + delimiter + (env[pathKey] ?? "");
      Object.assign(env, { CEZ_BASE: "integration", CEZ_BRANCH: "module/shop", STATE: posix(state), ORIGIN: posix(origin), GIT_TERMINAL_PROMPT: "0" }, extra);
      const result = spawnSync("bash", [posix(script), String(PR)], { cwd: work, env, encoding: "utf8", timeout: 180000 });
      return { code: result.status, out: result.stdout, err: result.stderr };
    },
  };
  return w;
}

const mergeLine = (w) => "api --method PUT repos/{owner}/{repo}/pulls/" + PR + "/merge --field sha=" + w.head + " --field merge_method=squash --field commit_title=feat(shop): 交付板块 shop (#" + PR + ") --jq .merged";

describe("automerge.sh：落后改用 Git 祖先关系判断", { skip: skipReason }, () => {
  test("AM-1 头没变、基线没前进、mergeStateStatus=CLEAN：一次带已审提交号的合并请求，退出 0", () => {
    const w = world("am-1");
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(w.merges(), [mergeLine(w)]);
    assert.equal(w.value("state"), "MERGED");
    // 三次读取 integration：两次检查加合并请求前的再取一次
    assert.equal(w.value("fetches"), "3");
  });

  test("AM-2 CLEAN，但 origin/integration 已前进且改了 PR 改过的文件：不合并，撤回草稿，退出 3", () => {
    const w = world("am-2", { draft: false });
    w.moveOrigin(w.overlap);
    const got = w.run();
    assert.equal(got.code, 3, got.err);
    assert.deepEqual(w.merges(), []);
    assert.ok(w.calls().includes("pr ready " + PR + " --undo"), w.calls().join("\n"));
    assert.equal(w.value("draft"), "true");
    assert.match(got.err, /behind and overlaps/);
  });

  test("AM-2b 同上，PR 还是草稿：根本不标就绪，退出 3", () => {
    const w = world("am-2b");
    w.moveOrigin(w.overlap);
    const got = w.run();
    assert.equal(got.code, 3, got.err);
    assert.deepEqual(w.calls().filter((line) => line.startsWith("pr ready") || line.startsWith("api")), []);
    assert.equal(w.value("draft"), "true");
  });

  test("AM-3 BEHIND，前进的改动与 PR 无重叠、未触及受保护文件：直接合并，退出 0", () => {
    const w = world("am-3", { policy: "BEHIND" });
    w.moveOrigin(w.clean);
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(w.merges(), [mergeLine(w)]);
  });

  test("AM-3b BEHIND，前进的改动触及受保护的共享文件（package.json）：不合并，退出 3", () => {
    const w = world("am-3b", { policy: "BEHIND" });
    w.moveOrigin(w.contract);
    const got = w.run();
    assert.equal(got.code, 3, got.err);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("draft"), "true");
  });

  test("AM-4 PR 头已变：转草稿，退出 3", () => {
    const w = world("am-4", { draft: false });
    w.set("sha", w.clean);
    const got = w.run();
    assert.equal(got.code, 3, got.err);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("draft"), "true");
  });

  test("AM-4b mergeStateStatus=DIRTY（有冲突）：转草稿，退出 3", () => {
    const w = world("am-4b", { draft: false, policy: "DIRTY" });
    const got = w.run();
    assert.equal(got.code, 3, got.err);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("draft"), "true");
  });

  test("AM-5 origin 一开始就不可达（交付分支读不出来，delivery-base.mjs 退出 1）：不合并，PR 没被碰过，保持草稿，退出 1（不是同步请求）", () => {
    const w = world("am-5");
    renameSync(w.origin, w.origin + "-gone");
    const got = w.run();
    assert.equal(got.code, 1, got.err);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("draft"), "true");
    assert.match(got.err, /Expected a delivery task worktree/);
    assert.deepEqual(w.calls(), [], "交付分支读不出来就停：一次 gh 也没有调用");
  });

  test("AM-5c 第一次检查读得到 integration，之后 origin 才不可达（第 1 次 fetch 之后）：不合并，退出 1（不是同步请求）", () => {
    const w = world("am-5c");
    w.breakAfterFetch(1);
    const got = w.run();
    assert.equal(got.code, 1, got.err);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("draft"), "true");
  });

  test("AM-5b PR 已就绪后 origin 才不可达：撤回草稿，退出 1", () => {
    const w = world("am-5b", { draft: false });
    w.breakAfterFetch(1);
    const got = w.run();
    assert.equal(got.code, 1, got.err);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("draft"), "true");
    assert.ok(w.calls().includes("pr ready " + PR + " --undo"), w.calls().join("\n"));
  });

  test("AM-6 第一次检查之后、合并之前，假 gh 在处理 pr ready 时向 origin/integration 推了一个与 PR 重叠的提交：重查后不合并，退出 3", () => {
    const w = world("am-6");
    w.onReady(w.overlap);
    const got = w.run();
    assert.equal(got.code, 3, got.err);
    assert.deepEqual(w.merges(), []);
    assert.ok(w.calls().includes("pr ready " + PR + " --undo"), w.calls().join("\n"));
    assert.equal(w.value("draft"), "true");
  });

  test("AM-6b 第二次检查之后、合并请求之前（第 2 次 fetch 结束后）又推了重叠的提交：合并前的再取一次发现它，不合并，退出 3", () => {
    const w = world("am-6b");
    w.moveAfterFetch([[2, w.overlap]]);
    const got = w.run();
    assert.equal(got.code, 3, got.err);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("draft"), "true");
    // 检查 1、检查 2、合并前再取、重查
    assert.equal(w.value("fetches"), "4");
  });

  test("AM-6c 同一时刻推的是不重叠的提交：重查一次后照样合并，退出 0", () => {
    const w = world("am-6c");
    w.moveAfterFetch([[2, w.clean]]);
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(w.merges(), [mergeLine(w)]);
    // 检查 1、检查 2、合并前再取（发现变化）、重查、合并前再取（稳定）
    assert.equal(w.value("fetches"), "5");
  });

  test("AM-6d integration 一直在动：合并前最多重查 3 次，之后转草稿，退出 1（不是同步请求）", () => {
    const w = world("am-6d");
    w.moveAfterFetch(w.chain.slice(0, 9).map((sha, i) => [i + 1, sha]));
    const got = w.run();
    assert.equal(got.code, 1, got.err);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("draft"), "true");
    assert.match(got.err, /integration kept changing; stopped without counting a sync/);
    // 2 次检查 + 3 次（合并前再取、重查）+ 最后一次合并前再取
    assert.equal(w.value("fetches"), "9");
  });

  test("AM-7 合并请求失败，读回 BEHIND、仍为 OPEN：转草稿，退出 3", () => {
    const w = world("am-7", { put: "fail-behind" });
    const got = w.run();
    assert.equal(got.code, 3, got.err);
    assert.deepEqual(w.merges(), [mergeLine(w)]);
    assert.equal(w.value("draft"), "true");
    assert.equal(w.value("state"), "OPEN");
  });

  test("AM-7b 合并请求失败，读回仍是 CLEAN：转草稿，退出 1", () => {
    const w = world("am-7b", { put: "fail" });
    const got = w.run();
    assert.equal(got.code, 1, got.err);
    assert.deepEqual(w.merges(), [mergeLine(w)]);
    assert.equal(w.value("draft"), "true");
    assert.match(got.err, /GitHub did not accept the immediate merge/);
  });

  test("AM-8 合并请求无输出（超时），读回已在已审提交上 MERGED：退出 0", () => {
    const w = world("am-8", { put: "silent" });
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(w.merges(), [mergeLine(w)]);
  });

  test("AM-9 独立审查核对退出 3（没有记录）或 2（读不出）：不合并，退出 5（稍后再试），不转草稿也不计同步", () => {
    for (const code of ["3", "2"]) {
      const w = world("am-review-" + code);
      w.set("review", code);
      const got = w.run();
      assert.equal(got.code, 5, got.err);
      assert.match(got.err, /Independent review is missing, still running or could not be read/);
      assert.deepEqual(w.merges(), []);
    }
  });
  test("AM-9b 独立审查核对退出 1（头变了、失败、回执不再合规）：不合并，PR 转回草稿，退出 1", () => {
    const w = world("am-review-1");
    w.set("review", "1");
    const got = w.run();
    assert.equal(got.code, 1, got.err);
    assert.match(got.err, /no valid independent review/);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("draft"), "true");
  });
  test("AM-9c 核对通过（0）时照常合并；核对出现在合并请求之前（桩被调用过一次）", () => {
    const w = world("am-review-0");
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(w.merges(), [mergeLine(w)]);
  });
  const verifyLog = (w) => {
    try {
      return readFileSync(join(w.state, "verify.log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const tampered = (w) => {
    try {
      return readFileSync(join(w.state, "tampered"), "utf8").trim() === "1";
    } catch {
      return false;
    }
  };
  test("AM-10 核对从 origin/main 固定提交的可信副本运行，不运行任务工作树里的 review-record.mjs：工作树里被改坏的版本（总是退出 0）没有被执行，桩的退出码（1）才算数", () => {
    const w = world("am-trust");
    w.set("review", "1");
    const got = w.run();
    assert.equal(got.code, 1, got.err);
    assert.equal(tampered(w), false, "任务工作树里的 review-record.mjs 被运行了");
    assert.deepEqual(w.merges(), []);
    const [call] = verifyLog(w);
    assert.equal(call.pinned, w.mainSha, "固定的 main 提交号通过 TRUSTED_MAIN_SHA 交给核对");
    const where = fileURLToPath(call.from).replaceAll("\\", "/");
    assert.ok(where.includes("/review-trusted/" + w.mainSha + "/.github/scripts/review-record.mjs"), where);
    assert.ok(where.includes("/.git/review-trusted/") && !where.includes("/.github/scripts/review-record.mjs/../"), "可信副本在 git 目录里，不是任务工作树的被跟踪文件：" + where);
    assert.ok(!where.startsWith(posix(join(tpl(w), ".github"))), where);
    assert.deepEqual(call.argv, ["verify", "--pr", String(PR), "--sha", w.head]);
  });
  const tpl = (w) => w.tpl;
  test("AM-10b 核对前先刷新 origin/main 并固定：origin 的 main 在两次运行之间前进，第二次用的是新的提交号和新的副本", () => {
    const w = world("am-trust-move");
    w.set("review", "3");
    assert.equal(w.run().code, 5);
    const moved = execFileSync("git", ["-C", w.origin, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit-tree", "-p", w.mainSha, "-m", "main moves", git(w.origin, "rev-parse", w.mainSha + "^{tree}").trim()], { encoding: "utf8" }).trim();
    git(w.origin, "update-ref", "refs/heads/main", moved);
    assert.equal(w.run().code, 5);
    const pinned = verifyLog(w).map((entry) => entry.pinned);
    assert.deepEqual(pinned, [w.mainSha, moved]);
    assert.ok(verifyLog(w)[1].from.includes("/review-trusted/" + moved + "/"));
  });
  test("AM-10c origin/main 上没有 trusted-export.mjs（取不到可信副本）→ 当作读不出：不合并，不转草稿，退出 5；任务工作树里的脚本一个也没运行", () => {
    const w = world("am-trust-missing");
    git(w.origin, "update-ref", "refs/heads/main", w.noExport);
    const got = w.run();
    assert.equal(got.code, 5, got.err);
    assert.match(got.err, /Independent review is missing, still running or could not be read/);
    assert.equal(tampered(w), false);
    assert.deepEqual(verifyLog(w), []);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("draft"), "false", "退出 5 不动 PR 的状态：没有因为读不出而转回草稿");
  });
  test("AM-10d 经 M6-A 的可信入口调用（TRUSTED_DIR、TRUSTED_MAIN_SHA 已设，脚本就在 TRUSTED_DIR 里）→ 直接用那份副本，不再另导出；脚本不在 TRUSTED_DIR 里时这两个变量不算数", () => {
    const w = world("am-trust-env");
    w.set("review", "0");
    const exportDir = makeFixtureDir("am-trust-env-copy");
    dirs.push(exportDir);
    cpSync(aiBin, join(exportDir, ".ai", "bin"), { recursive: true });
    mkdirSync(join(exportDir, ".github", "scripts"), { recursive: true });
    writeFileSync(join(exportDir, ".github", "scripts", "review-record.mjs"), REVIEW_STUB);
    // delivery-base.mjs 读档位要 tier.mjs 与它的依赖
    for (const name of ["tier.mjs", "change-classes.mjs", "migration-sql.mjs", "path-pattern.mjs"]) cpSync(join(githubScripts, name), join(exportDir, ".github", "scripts", name));
    const env = { TRUSTED_DIR: posix(exportDir), TRUSTED_MAIN_SHA: w.mainSha };
    const inside = w.run({ script: join(exportDir, ".ai", "bin", "automerge.sh"), env });
    assert.equal(inside.code, 0, inside.err);
    assert.ok(verifyLog(w)[0].from.includes(posix(exportDir).split("/").at(-1)));
    assert.ok(!existsSync(join(w.work, ".git", "review-trusted")), "没有另导出副本");
    const outside = world("am-trust-env2");
    const forged = outside.run({ env });
    assert.equal(forged.code, 0, forged.err);
    assert.equal(tampered(outside), false);
    assert.ok(verifyLog(outside)[0].from.includes("/review-trusted/" + outside.mainSha + "/"), "脚本不在 TRUSTED_DIR 里：变量不算数，照常从 origin/main 导出");
  });
  test("AM-11 合并锁：带 MERGE_LOCK_TOKEN 且核对通过（0）时照常合并，核对用的是目标分支与令牌，出现在合并请求之前", () => {
    const w = world("am-lock-0");
    const got = w.run({ env: { MERGE_LOCK_TOKEN: "tok-1" } });
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(w.merges(), [mergeLine(w)]);
    assert.equal(readFileSync(join(w.state, "lock.log"), "utf8"), "check-lock --base integration --token tok-1\n");
  });
  test("AM-11b 合并锁已经丢了（核对非 0）：不合并，PR 转回草稿，退出 5（稍后再试，不是失败也不是同步请求）", () => {
    for (const code of ["3", "1"]) {
      const w = world("am-lock-" + code);
      w.set("lock", code);
      const got = w.run({ env: { MERGE_LOCK_TOKEN: "tok-1" } });
      assert.equal(got.code, 5, got.err);
      assert.match(got.err, /The merge lock was lost; retry later/);
      assert.deepEqual(w.merges(), []);
      assert.equal(w.value("draft"), "true");
    }
  });
  test("AM-11c 没有 MERGE_LOCK_TOKEN（直接运行 automerge.sh）：不核对合并锁，照常合并", () => {
    const w = world("am-lock-none");
    w.set("lock", "3");
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(w.merges(), [mergeLine(w)]);
    assert.equal(readFileSync(join(w.state, "lock.log"), "utf8"), "");
  });
  test("已经合并的 PR：不再取 integration、不再调用合并，退出 0", () => {
    const w = world("am-merged");
    w.set("state", "MERGED");
    const got = w.run();
    assert.equal(got.code, 0, got.err);
    assert.deepEqual(w.merges(), []);
    assert.equal(w.value("fetches"), "0");
  });
});
