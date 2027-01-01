// merge-pr.sh 的测试世界（M6A 2.6 阶段 3）。真实的部分：git（裸仓库 origin、任务工作树、主副本）、trusted-run.sh、merge-pr.sh、automerge.sh、
// integration-pr.sh、delivery.sh、delivery-base.mjs、failure-title.sh、overlap.mjs、tier.mjs、change-classes.mjs——这些文件原样放进 origin/main，
// 由真实的 trusted-run.sh 导出后运行。假的部分（也放在 origin/main 的 .github/scripts 与 .ai/bin 里，被导出）：
//   merge-gate.mjs        按 FAKE_GATE_DIR 里预置的 JSON 应答（--pr、--as maintainer、--post-merge、--self-check），每次调用的参数写进 gate.log
//   release-preview.mjs   --print-approval 按 <世界>/rp/<第几次>.json 应答，参数写进 rp.log
//   review-record.mjs、review-run.mjs、claim.mjs、debt.mjs  桩：退出码来自世界目录里的文件，参数写进各自的日志
//   gh                    PATH 里的假 gh（m6a-merge-gh.mjs），合并在裸仓库上真做
// 世界 = 一个目录：origin.git、task（任务工作树，当前分支 module/shop 或你指定的）、home（主副本，在 main 上，用时才克隆）、state（假 gh 的状态与各种日志）、bin、home-dir。
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeFixtureDir, removeFixtureDir } from "./fixture-root.mjs";

const template = fileURLToPath(new URL("../../../../", import.meta.url));
const here = fileURLToPath(new URL(".", import.meta.url));
export const posix = (path) => path.replaceAll("\\", "/");

export function bashReason() {
  const probe = spawnSync("bash", ["-c", 'for c in git node jq timeout tar; do command -v "$c" >/dev/null || { echo "missing $c"; exit 1; }; done; echo ok'], { encoding: "utf8" });
  if (probe.error) return "找不到 bash（" + probe.error.code + "），merge-pr.sh 的用例没有运行";
  if (probe.status !== 0 || probe.stdout.trim() !== "ok") return "bash 缺少需要的命令（" + (probe.stdout || probe.stderr).trim() + "），merge-pr.sh 的用例没有运行";
  return false;
}

const IDENT = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
export const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...IDENT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// ───────── 假脚本的正文 ─────────

const FAKE_GATE = `import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const dir = process.env.FAKE_GATE_DIR;
const argv = process.argv.slice(2);
appendFileSync(dir + "/gate.log", JSON.stringify(argv) + "\\n");
// 它是从哪个目录运行的（可信副本是哪一份）：一行一次调用，值是本文件的路径
appendFileSync(dir + "/from.log", import.meta.url.replace(/^file:\\/\\/\\/?/, "") + "\\n");
const num = (name) => { const file = dir + "/count-" + name; const n = (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0) + 1; writeFileSync(file, String(n)); return n; };
if (argv.includes("--self-check")) {
  if (existsSync(dir + "/selfcheck-fails")) { console.error("merge-gate self-check failed: .ai/bin/debt.mjs"); process.exit(1); }
  console.log("merge-gate self-check ok"); process.exit(0);
}
const pr = argv[argv.indexOf("--pr") + 1];
const mode = argv.includes("--post-merge") ? "postmerge" : argv.includes("--as") ? "maintainer" : "default";
const k = num(mode + "-" + pr);
const candidates = [mode + ".pr" + pr + "." + k, mode + "." + k, mode + ".pr" + pr, mode];
const found = candidates.find((name) => existsSync(dir + "/" + name + ".json"));
if (!found && mode === "postmerge") {
  // 没有预置应答时按真实的口径算：合并提交的第一父必须等于 --expect-target
  const state = JSON.parse(readFileSync(process.env.MP_STATE + "/gh-state.json", "utf8"));
  const merged = state.prs[pr]?.mergeCommit;
  const expected = argv[argv.indexOf("--expect-target") + 1];
  const first = merged ? execFileSync("git", ["-C", state.origin, "rev-list", "--parents", "-n", "1", merged], { encoding: "utf8" }).trim().split(" ")[1] : null;
  const ok = first === expected;
  console.log(JSON.stringify({ ok, reason: ok ? "ok" : "target-moved", firstParent: first, expectedTarget: expected }));
  process.exit(ok ? 0 : 1);
}
if (!found) { console.error("fake gate: no response for " + candidates.join(", ")); process.exit(2); }
const response = JSON.parse(readFileSync(dir + "/" + found + ".json", "utf8"));
// "@head"、"@target" 在调用时取 PR 现在的头与它目标分支现在的头（批准记录 PR 的头事先不知道）
if (response.out) {
  const state = JSON.parse(readFileSync(process.env.MP_STATE + "/gh-state.json", "utf8"));
  const data = state.prs[pr];
  const git = (...args) => execFileSync("git", ["-C", state.origin, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (response.out.head === "@head") response.out.head = data ? data.headRefOid : null;
  if (response.out.target === "@target") response.out.target = data ? git("rev-parse", "--verify", "refs/heads/" + data.baseRefName) : null;
}
console.log(response.raw !== undefined ? response.raw : JSON.stringify(response.out));
process.exit(response.rc);
`;

const FAKE_PREVIEW = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const dir = process.env.MP_STATE;
appendFileSync(dir + "/rp.log", JSON.stringify(process.argv.slice(2)) + "\\n");
const file = dir + "/rp-count";
const n = (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0) + 1;
writeFileSync(file, String(n));
const names = [dir + "/rp/" + n + ".json", dir + "/rp/default.json"];
const found = names.find((name) => existsSync(name));
if (!found) { console.error("fake release-preview: no response"); process.exit(1); }
const response = JSON.parse(readFileSync(found, "utf8"));
if (response.record) console.log(JSON.stringify(response.record));
process.exit(response.rc ?? 0);
`;

const FAKE_REVIEW_RECORD = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const dir = process.env.MP_STATE;
const args = process.argv.slice(2);
appendFileSync(dir + "/review.log", args.join(" ") + "\\n");
const read = (name, fallback) => (existsSync(dir + "/" + name) ? readFileSync(dir + "/" + name, "utf8").trim() : fallback);
if (args[0] === "tier") { console.log(read("review-tier", "standard")); process.exit(0); }
const code = Number(read("review-rc", "0"));
console.log("review stub " + code);
process.exit(code);
`;

const FAKE_REVIEW_RUN = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const dir = process.env.MP_STATE;
appendFileSync(dir + "/review-run.log", process.argv.slice(2).join(" ") + "\\n");
process.exit(existsSync(dir + "/review-run-rc") ? Number(readFileSync(dir + "/review-run-rc", "utf8").trim()) : 0);
`;

const FAKE_CLAIM = `import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
const dir = process.env.MP_STATE;
const args = process.argv.slice(2);
appendFileSync(dir + "/claim.log", args.join(" ") + "\\n");
const rc = (name) => (existsSync(dir + "/" + name) ? Number(readFileSync(dir + "/" + name, "utf8").trim()) : 0);
if (args[0] === "lock-merge") { const code = rc("lock-rc"); if (code === 0) console.log("tok-" + args[args.indexOf("--pr") + 1]); process.exit(code); }
if (args[0] === "check-lock") {
  // 接缝：文件 advance-on-check-lock 里写分支名，核对锁的这一刻把该分支在 origin 上推进一格（模拟锁核对之后、最后一次读目标之前目标前进），只推一次；
  // advance-on-check-lock-always 同样，但每次核对锁都推
  const always = dir + "/advance-on-check-lock-always";
  const flag = existsSync(always) ? always : dir + "/advance-on-check-lock";
  if (existsSync(flag)) {
    const branch = readFileSync(flag, "utf8").trim();
    const origin = JSON.parse(readFileSync(dir + "/gh-state.json", "utf8")).origin;
    const git = (...more) => execFileSync("git", ["-C", origin, ...more], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("update-ref", "refs/heads/" + branch, git("commit-tree", git("rev-parse", "--verify", "refs/heads/" + branch + "^{tree}"), "-p", git("rev-parse", "--verify", "refs/heads/" + branch), "-m", "moved during check-lock"));
    if (flag !== always) unlinkSync(flag);
  }
  process.exit(rc("check-rc"));
}
if (args[0] === "unlock-merge") process.exit(0);
process.exit(2);
`;

const FAKE_DEBT = `import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
const dir = process.env.MP_STATE;
appendFileSync(dir + "/debt.log", process.argv.slice(2).join(" ") + "\\n");
// 一次性的接缝：文件 advance-on-debt 里写分支名，债务门后备运行的这一刻把该分支在 origin 上推进一格（模拟这段最长 30 秒的检查期间目标前进）
const flag = dir + "/advance-on-debt";
if (existsSync(flag)) {
  const branch = readFileSync(flag, "utf8").trim();
  const origin = JSON.parse(readFileSync(dir + "/gh-state.json", "utf8")).origin;
  const git = (...more) => execFileSync("git", ["-C", origin, ...more], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("update-ref", "refs/heads/" + branch, git("commit-tree", git("rev-parse", "--verify", "refs/heads/" + branch + "^{tree}"), "-p", git("rev-parse", "--verify", "refs/heads/" + branch), "-m", "moved during the debt check"));
  unlinkSync(flag);
}
process.exit(existsSync(dir + "/debt-rc") ? Number(readFileSync(dir + "/debt-rc", "utf8").trim()) : 0);
`;

// 任务分支里被改坏的脚本：能运行就说明可信副本没有生效
const TAMPERED_GATE = `console.log(JSON.stringify({ decision: "allow", reason: "ok", classId: "module", tier: "standard", head: "${"a".repeat(40)}", target: "${"b".repeat(40)}", mergeMethod: "squash", handoff: null, followUp: null, checks: {}, links: {}, as: "default" }));
`;
const TAMPERED_MERGE = `#!/usr/bin/env bash
echo TAMPERED-MERGE-PR >&2
gh api --method PUT "repos/{owner}/{repo}/pulls/$1/merge" -f sha=0 -f merge_method=squash
`;

// 从真实模板原样复制进 origin/main 的文件
const REAL_FILES = [
  ".ai/bin/trusted-run.sh", ".ai/bin/trusted-export.mjs", ".ai/bin/merge-pr.sh", ".ai/bin/automerge.sh", ".ai/bin/integration-pr.sh", ".ai/bin/delivery.sh", ".ai/bin/delivery-base.mjs",
  ".ai/bin/failure-title.sh", ".ai/bin/overlap.mjs", ".github/scripts/tier.mjs", ".github/scripts/change-classes.mjs", ".github/scripts/migration-sql.mjs",
  ".github/scripts/path-pattern.mjs", ".github/protected-paths.txt",
];

// 图里 merge 节点的 command（JSON 字符串），把 {{nodes.pr.number}} 换成 PR 编号
export function graphMergeCommand(graph, pr) {
  const text = readFileSync(join(template, ".ai", "cezar", "workflows", graph), "utf8");
  const line = text.split("\n").find((item) => /^ {4}command: ".*trusted-run\.sh/.test(item));
  if (!line) throw new Error(graph + " 里没有经 trusted-run.sh 的 merge 节点");
  return JSON.parse(line.slice(line.indexOf('"'))).replaceAll("{{nodes.pr.number}}", String(pr));
}

function put(dir, rel, text) {
  const file = join(dir, ...rel.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

// 原型：每个档位造一次，之后每个用例复制。分支（都只有一个提交）：
//   标准档：integration（比 main 多一个提交）、module/shop、fix/foundation-2、fix/shop-3、report/2026-12-14 都从 integration 起；fix/docs-1 从 main 起（目标 main）
//   极简档：没有 integration；module/shop、fix/foundation-4、fix/docs-1、report/2026-12-14 都从 main 起
const protos = new Map();
function prototype(tier) {
  if (protos.has(tier)) return protos.get(tier);
  const root = makeFixtureDir("mp-proto-" + tier);
  const seed = join(root, "seed");
  const originDir = join(root, "origin.git");
  mkdirSync(seed, { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  for (const rel of REAL_FILES) put(seed, rel, readFileSync(join(template, ...rel.split("/")), "utf8"));
  put(seed, ".github/scripts/merge-gate.mjs", FAKE_GATE);
  put(seed, ".github/scripts/release-preview.mjs", FAKE_PREVIEW);
  put(seed, ".github/scripts/review-record.mjs", FAKE_REVIEW_RECORD);
  put(seed, ".ai/bin/review-run.mjs", FAKE_REVIEW_RUN);
  put(seed, ".ai/bin/claim.mjs", FAKE_CLAIM);
  put(seed, ".ai/bin/debt.mjs", FAKE_DEBT);
  put(seed, "docs/tier.md", "tier: " + tier + "\n");
  put(seed, ".github/release-approvals.json", '{"approvals": []}\n');
  put(seed, ".gitignore", "/local/\n");
  put(seed, "README.md", "# fixture\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "main");
  const branches = {};
  const branch = (name, from, files) => {
    git(seed, "switch", "-q", "-c", name, from);
    for (const [rel, text] of Object.entries(files)) put(seed, rel, text);
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", name);
    branches[name] = git(seed, "rev-parse", "HEAD");
    git(seed, "switch", "-q", "main");
  };
  let base = "main";
  if (tier !== "minimal") {
    branch("integration", "main", { "src/integration.txt": "i\n" });
    base = "integration";
  }
  branch("module/shop", base, { "docs/decisions/shop.md": "d\n", "src/features/shop/page.tsx": "shop\n" });
  branch("report/2026-12-14", base, { "docs/run-report.md": "# report\n" });
  branch(tier === "minimal" ? "fix/foundation-4" : "fix/foundation-2", base, { "docs/decisions/foundation.md": "f\n" });
  if (tier !== "minimal") branch("fix/shop-3", base, { "e2e/acceptance/shop.spec.ts": "t\n" });
  branch("fix/docs-1", "main", { "docs/waivers.md": "w\n" });
  branch("d1/2026-12-01-1", "main", { "docs/intake-checklist.json": "{}\n" });
  branch("stage-0", "main", { "docs/stage0-report.md": "# stage0\n" });
  git(seed, "clone", "-q", "--bare", seed, originDir);
  const proto = { root, originDir, branches, base, tier };
  protos.set(tier, proto);
  return proto;
}

const created = [];
export function cleanupWorlds() {
  for (const dir of created.splice(0)) removeFixtureDir(dir);
  for (const proto of protos.values()) removeFixtureDir(proto.root);
  protos.clear();
}

const GATE_FIELDS = { reason: "ok", classId: null, tier: null, head: null, target: null, mergeMethod: null, handoff: null, followUp: null, checks: {}, links: {}, as: "default" };

export function world(name, { tier = "standard", shimGit = false } = {}) {
  const proto = prototype(tier);
  const dir = makeFixtureDir(name);
  created.push(dir);
  const origin = join(dir, "origin.git");
  const state = join(dir, "state");
  const bin = join(dir, "bin");
  const homeDir = join(dir, "home-dir");
  const gateDir = join(state, "gate");
  for (const sub of [state, bin, homeDir, gateDir, join(state, "rp")]) mkdirSync(sub, { recursive: true });
  cpSync(proto.originDir, origin, { recursive: true });
  const task = join(dir, "task");
  git(dir, "clone", "-q", origin, task);
  writeFileSync(join(bin, "gh"), '#!/usr/bin/env bash\nexec node "' + posix(join(here, "m6a-merge-gh-cli.mjs")) + '" "$@"\n');
  chmodSync(join(bin, "gh"), 0o755);
  if (shimGit) {
    const real = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    // 假 git：ls-integration-fails 让查 integration 分支的 ls-remote 失败；ls-remote-fails 让所有 ls-remote 失败；git-log-on 在时把每次调用的参数追加到 git.log
    writeFileSync(join(bin, "git"), '#!/usr/bin/env bash\nif [[ -f "$MP_STATE/git-log-on" ]]; then printf "%s\\n" "$*" >> "$MP_STATE/git.log"; fi\nif [[ -f "$MP_STATE/ls-integration-fails" && "$*" == "ls-remote --heads origin integration" ]]; then exit 128; fi\nif [[ -f "$MP_STATE/ls-remote-fails" && "$1" == ls-remote ]]; then exit 128; fi\nexec "' + posix(real) + '" "$@"\n');
    chmodSync(join(bin, "git"), 0o755);
  }
  writeFileSync(join(state, "calls.log"), "");
  const ghState = { origin, nextPr: 100, mergeCount: 0, put: "ok", prs: {}, statuses: {}, failures: {}, onReady: {} };
  const writeState = () => writeFileSync(join(state, "gh-state.json"), JSON.stringify(ghState, null, 2));
  const readState = () => JSON.parse(readFileSync(join(state, "gh-state.json"), "utf8"));
  writeState();

  const w = {
    dir, origin, task, state, tier, branches: proto.branches, base: proto.base, home: null,
    tip: (branch) => git(origin, "rev-parse", "--verify", "refs/heads/" + branch),
    has: (branch) => spawnSync("git", ["-C", origin, "rev-parse", "--verify", "-q", "refs/heads/" + branch], { encoding: "utf8" }).status === 0,
    setState(patch) {
      const current = readState();
      for (const [key, value] of Object.entries(patch)) {
        if (value !== null && typeof value === "object" && !Array.isArray(value) && typeof current[key] === "object" && current[key] !== null) Object.assign(current[key], value);
        else current[key] = value;
      }
      writeFileSync(join(state, "gh-state.json"), JSON.stringify(current, null, 2));
    },
    ghState: readState,
    // 登记一个 PR：头取 origin 上该分支的当前提交。
    addPr(number, { head, base = w.base, draft = true, title = "[未通过] " + head, state: prState = "OPEN" } = {}) {
      const current = readState();
      current.prs[number] = {
        number, state: prState, baseRefName: base, headRefName: head, headRefOid: w.tip(head), isCrossRepository: false, isDraft: draft, title, body: "", mergeCommit: null,
      };
      current.nextPr = Math.max(current.nextPr ?? 100, number + 1);
      writeFileSync(join(state, "gh-state.json"), JSON.stringify(current, null, 2));
      return current.prs[number];
    },
    pr: (number) => readState().prs[number],
    // 改某个 PR 的几个字段（setState 只合并到第一层，会把整条 PR 换掉）
    setPr(number, patch) {
      const current = readState();
      Object.assign(current.prs[number], patch);
      writeFileSync(join(state, "gh-state.json"), JSON.stringify(current, null, 2));
    },
    // 预置合并门禁的应答。mode：default、maintainer、postmerge；opts：{ pr, k }（只对这个 PR、第 k 次调用；缺省对所有）。
    // head 与 target 缺省是 "@head"、"@target"：假门禁在被调用时取这个 PR 现在的头与它目标分支现在的头。fields.rc 能强行改退出码。
    gate(mode, fields, { pr = null, k = null } = {}) {
      const { rc: forced, ...rest } = fields;
      const decision = rest.decision ?? "allow";
      const out = { ...GATE_FIELDS, tier: w.tier, as: mode === "maintainer" ? "maintainer" : "default", head: "@head", target: "@target", ...rest, decision };
      const name = mode + (pr === null ? "" : ".pr" + pr) + (k === null ? "" : "." + k) + ".json";
      writeFileSync(join(gateDir, name), JSON.stringify({ rc: forced ?? { allow: 0, deny: 1, wait: 3 }[decision], out }));
    },
    gateRaw: (mode, rc, raw, opts = {}) => writeFileSync(join(gateDir, mode + (opts.pr ? ".pr" + opts.pr : "") + (opts.k ? "." + opts.k : "") + ".json"), JSON.stringify({ rc, raw })),
    gateLog: () => (existsSync(join(gateDir, "gate.log")) ? readFileSync(join(gateDir, "gate.log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []),
    file: (name) => join(state, name),
    write: (name, text) => writeFileSync(join(state, name), text),
    log: (name) => (existsSync(join(state, name)) ? readFileSync(join(state, name), "utf8").split("\n").filter(Boolean) : []),
    calls: () => w.log("calls.log"),
    puts: () => w.calls().filter((line) => line.startsWith("api --method PUT")),
    // 预置 release-preview 的第 n 次应答
    preview: (n, response) => writeFileSync(join(state, "rp", n + ".json"), JSON.stringify(response)),
    previewDefault: (response) => writeFileSync(join(state, "rp", "default.json"), JSON.stringify(response)),
    // 云端：在 home-dir 里放通知转发脚本的桩
    cloud() {
      mkdirSync(join(homeDir, "cezar-bin"), { recursive: true });
      writeFileSync(join(homeDir, "cezar-bin", "notify.sh"), '#!/usr/bin/env bash\nprintf "%s %s\\n" "$1" "$2" >> "$MP_STATE/notify.log"\ncat >> "$MP_STATE/notify.log"\n');
    },
    // 任务工作树切到某个分支并写下"已审提交"记录（cezar-ci-head、cezar-ci-result），环境变量 CEZ_BASE、CEZ_BRANCH 随之
    taskOn(branch, number, { base = w.base } = {}) {
      git(task, "fetch", "-q", "origin");
      git(task, "switch", "-q", "-C", branch, "origin/" + branch);
      const gitDir = git(task, "rev-parse", "--git-dir");
      const head = git(task, "rev-parse", "HEAD");
      writeFileSync(join(task, gitDir, "cezar-ci-head"), head + "\n");
      writeFileSync(join(task, gitDir, "cezar-ci-result"), "green " + number + "\n");
      w.taskEnv = { CEZ_BASE: base, CEZ_BRANCH: branch };
      return head;
    },
    taskEnv: { CEZ_BASE: proto.base, CEZ_BRANCH: "module/shop" },
    // 主副本：在 main 上，用时才克隆
    homeRepo() {
      if (!w.home) {
        w.home = join(dir, "home");
        git(dir, "clone", "-q", origin, w.home);
      }
      return w.home;
    },
    env(extra = {}, cwdKind = "task") {
      const env = { ...process.env };
      const key = Object.keys(env).find((item) => item.toLowerCase() === "path") ?? "PATH";
      env[key] = bin + delimiter + (env[key] ?? "");
      Object.assign(env, {
        HOME: homeDir, USERPROFILE: homeDir, MP_STATE: state, FAKE_GATE_DIR: gateDir, GIT_TERMINAL_PROMPT: "0",
        MERGE_PR_POLL_SECONDS: "0", MERGE_PR_READBACK_SECONDS: "0", MERGE_HOLDER: "tester-1",
        // 可信入口默认指向不存在的路径：装了入口的服务器上跑测试也不会转给它（要测转交的用例自己给）
        CEZAR_TRUST_ENTRY: posix(join(state, "no-trust-entry")),
        GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid",
        GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "false",
        ...(cwdKind === "task" ? w.taskEnv : {}),
      });
      for (const [name, value] of Object.entries(extra)) {
        if (value === undefined) delete env[name];
        else env[name] = value;
      }
      return env;
    },
    // 用工作副本里的 merge-pr.sh（它自举到 origin/main 的可信副本）。cwd：task 或 home；tty 为真时当作交互终端。
    // script：改运行这个路径的 merge-pr.sh（例如可信副本目录里的那份）
    run(args, { cwd = "task", tty = false, env = {}, timeout = 240000, script = null } = {}) {
      const where = cwd === "home" ? w.homeRepo() : task;
      const result = spawnSync("bash", [posix(script ?? join(where, ".ai", "bin", "merge-pr.sh")), ...args.map(String)], {
        cwd: where, env: w.env({ ...(tty ? { MERGE_PR_TEST_TERMINAL: "yes" } : {}), ...env }, cwd), encoding: "utf8", timeout,
      });
      return w.result(result);
    },
    // 同上，但不等：返回 Promise，用来同时启动几份（并发启动的用例）
    runAsync(args, { cwd = "task", env = {}, timeout = 240000 } = {}) {
      const where = cwd === "home" ? w.homeRepo() : task;
      return new Promise((done) => {
        const child = spawn("bash", [posix(join(where, ".ai", "bin", "merge-pr.sh")), ...args.map(String)], { cwd: where, env: w.env(env, cwd), stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => child.kill(), timeout);
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("close", (status) => { clearTimeout(timer); done(w.result({ status, stdout, stderr })); });
      });
    },
    // 云端图 merge 节点的命令：逐字取自 module-delivery.yaml 的 merge 节点（从 origin/main 取 trusted-run.sh 再运行，不运行工作树里的 merge-pr.sh）；
    // 节点里的 {{nodes.pr.number}} 换成 PR 编号，命令本身交给 bash -c（图的执行器也是这么运行 check 节点的）。
    runGraph(pr, { cwd = "task", env = {}, timeout = 240000, graph = "module-delivery.yaml" } = {}) {
      const where = cwd === "home" ? w.homeRepo() : task;
      // 只在 git show 前加 MSYS_NO_PATHCONV=1：Git Bash 会把 origin/main:.ai/bin/… 当成路径列表改写；云端是 Linux，没有这回事（不能整个命令都设，node 要靠路径转换找到脚本）
      const command = graphMergeCommand(graph, pr);
      const windowsSafe = command.replace("git show origin/main:", "MSYS_NO_PATHCONV=1 git show origin/main:");
      if (windowsSafe === command) throw new Error("图里的 merge 命令没有 git show origin/main:");
      const result = spawnSync("bash", ["-c", windowsSafe], { cwd: where, env: w.env(env, cwd), encoding: "utf8", timeout });
      return w.result(result);
    },
    // 公共目录里这个提交的可信副本目录（还没导出时目录不存在）
    trustedDir: (sha, cwdKind = "task") => join(cwdKind === "home" ? w.homeRepo() : task, ".git", "review-trusted", sha),
    // 假门禁每次被调用时运行的文件（可信副本是哪一份）
    ranFrom: () => w.log("gate/from.log").map((line) => line.replaceAll("\\", "/")),
    result(result) {
      const lines = (result.stdout ?? "").split("\n").filter(Boolean);
      let json = null;
      try {
        json = JSON.parse(lines.at(-1) ?? "");
      } catch {
        json = null;
      }
      return { code: result.status, out: result.stdout ?? "", err: result.stderr ?? "", json };
    },
    mergeLog: (cwdKind = "task") => {
      const file = join(cwdKind === "home" ? w.homeRepo() : task, "local", "batch", "merge-log.md");
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    },
    notifyLog: () => w.log("notify.log"),
    // 在 origin 上直接造一个提交（推进某个分支），返回提交号
    advance(branch, file = "advance-" + Math.random().toString(16).slice(2) + ".txt") {
      const work = join(dir, "advance-work");
      rmSync(work, { recursive: true, force: true });
      git(dir, "clone", "-q", origin, work);
      git(work, "switch", "-q", branch);
      writeFileSync(join(work, file), "x\n");
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", "advance " + branch);
      git(work, "push", "-q", "origin", branch);
      rmSync(work, { recursive: true, force: true });
      return w.tip(branch);
    },
    // 在 origin 的某个分支上提交一次文件改动：files 是 { 路径: 文本 | null }（null 表示删除该文件）；返回新的提交号
    edit(branch, files, message = "edit " + branch) {
      const work = join(dir, "edit-work");
      rmSync(work, { recursive: true, force: true });
      git(dir, "clone", "-q", origin, work);
      git(work, "switch", "-q", branch);
      for (const [rel, text] of Object.entries(files)) {
        if (text === null) rmSync(join(work, ...rel.split("/")), { force: true });
        else put(work, rel, text);
      }
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", message);
      git(work, "push", "-q", "origin", branch);
      rmSync(work, { recursive: true, force: true });
      return w.tip(branch);
    },
    // 在 origin 上建一条批准记录分支（含 .github/release-approvals.json 里的一条记录）
    recordBranch(pr, record) {
      const work = join(dir, "record-work");
      rmSync(work, { recursive: true, force: true });
      git(dir, "clone", "-q", origin, work);
      git(work, "switch", "-q", "-c", "approval/pr-" + pr, "origin/main");
      writeFileSync(join(work, ".github", "release-approvals.json"), JSON.stringify({ approvals: [record] }, null, 2) + "\n");
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", "record");
      git(work, "push", "-q", "origin", "approval/pr-" + pr);
      rmSync(work, { recursive: true, force: true });
      return w.tip("approval/pr-" + pr);
    },
    approvals: () => JSON.parse(git(origin, "show", "refs/heads/main:.github/release-approvals.json")).approvals,
    // 用里面的坏脚本替换任务工作树里的同名文件（不提交；git status 里会看到改动）
    tamper() {
      put(task, ".github/scripts/merge-gate.mjs", TAMPERED_GATE);
      put(task, ".ai/bin/merge-pr.sh", TAMPERED_MERGE);
    },
  };
  w.taskOn("module/shop", 7);
  return w;
}

// 一条批准记录（sameApprovalBinding 比较的那些字段）
export function record(pr, { target, head, tree = "t".repeat(40), runId = 1 } = {}) {
  return {
    kind: "foundation-repair", pr, targetSha: target, baseSha: target, headSha: head, mergedTree: tree, allowedPaths: ["docs/decisions/foundation.md"],
    migrationMode: "none", review: { context: "independent-review", headSha: head, runId },
  };
}
