// E1c 锁定前验证（M4B 2.4b）：在本机候选树（local/ 下的附属 git worktree，不推送、不合并）里，用参考实现跑锁定用例，
// 证明"正确的实现能通过、刻意写错的实现在目标断言上失败"；另有 erratum 子命令给勘误 PR 出本机证据。
// 用法（在仓库根运行）：
//   node .ai/bin/ref-verify.mjs suggest [--count <n>]
//   node .ai/bin/ref-verify.mjs run --tree <树> --plan <ref-plan.json> [--out <result.json>] [--timeout-minutes <n>] [--report-file <树内相对路径>]
//   node .ai/bin/ref-verify.mjs erratum --tree <树> --impl <40 位> --case <编号> --old <40 位> --new <40 位> [--plan <ref-plan.json>] [--timeout-minutes <n>]
// 退出码：0 全部判定通过；1 判定没过；2 前提、环境或用法问题。末行是 REF-VERIFY … 或 ERRATUM … 或 SUGGEST …。
// 只用 Node 标准库。树里的改动（开关、补丁）每次运行后都还原并核对树对象。这份证据是本机运行，不是可信 CI。
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseReport, safeRelPath, safeWriteTarget } from "./acceptance-lib.mjs";

const VIEWPORTS = ["desktop", "mobile"];
const SPEC_RE = /^e2e\/acceptance\/[a-z][a-z0-9-]*\.spec\.ts$/;
const MODULE_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SHA40 = /^[0-9a-f]{40}$/;
const CASE_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REASON_PREFIX = /^(needs-db|needs-external|other):/;
const FLAG_RE = /^\s*\{\s*"delivered"\s*:\s*(true|false)\s*\}\s*$/; // 与 guard.mjs 的 parseFlag 同一个正则
// 子进程环境白名单：不带 HOME、USERPROFILE、APPDATA、LOCALAPPDATA 等宿主目录变量（候选代码会用它们找凭据和配置）。
// CI、NODE_ENV 只是行为开关。corepack 与 Playwright 的缓存目录原本靠 HOME 推出，只把推出的缓存路径本身传进去（见 cacheEnv）。
const ENV_NAMES = ["PATH", "SystemRoot", "ComSpec", "TMP", "TEMP", "TMPDIR", "LANG", "CI", "NODE_ENV"];
const CACHE_ENV = ["COREPACK_HOME", "PLAYWRIGHT_BROWSERS_PATH"];
const GIT_SETTINGS = ["-c", "user.name=ref-verify", "-c", "user.email=ref-verify@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
const USAGE = "Usage: ref-verify.mjs suggest [--count n] | run --tree <树> --plan <ref-plan.json> [--out f] [--timeout-minutes n] [--report-file f] | erratum --tree <树> --impl <sha> --case <编号> --old <sha> --new <sha> [--plan f] [--timeout-minutes n]";

class SetupError extends Error {
  constructor(reason, kind = "setup") {
    super(reason);
    this.kind = kind; // "setup" | "plan"
  }
}

const short = (sha) => String(sha).slice(0, 12);
// eslint-disable-next-line no-control-regex
const stripAnsi = (s) => String(s ?? "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");

// ---------------------------------------------------------------- 纯函数

const pick = (parentEnv, name) => {
  if (parentEnv[name] !== undefined) return parentEnv[name];
  const hit = Object.keys(parentEnv).find((k) => k.toLowerCase() === name.toLowerCase());
  return hit === undefined ? undefined : parentEnv[hit];
};

// corepack 与 Playwright 浏览器的缓存目录：父进程显式设了就用它；没设就按平台默认位置从父进程的 HOME 或 LOCALAPPDATA 推出来。
// 只传推出的路径，不传 HOME 等变量本身。默认位置的写法没有在每个平台上用真实工具验证过【待验证】；推不出来就不传（工具会报找不到浏览器，改在父进程里显式设这两个变量）。
function cacheEnv(parentEnv, platform) {
  const out = {};
  const win = platform === "win32";
  const home = pick(parentEnv, win ? "USERPROFILE" : "HOME");
  const local = pick(parentEnv, "LOCALAPPDATA");
  const join2 = (...parts) => parts.join(win ? "\\" : "/");
  const derived = {
    COREPACK_HOME: win ? (local ? join2(local, "node", "corepack") : undefined) : home ? join2(home, ".cache", "node", "corepack") : undefined,
    PLAYWRIGHT_BROWSERS_PATH: win ? (local ? join2(local, "ms-playwright") : undefined)
      : platform === "darwin" ? (home ? join2(home, "Library", "Caches", "ms-playwright") : undefined)
      : home ? join2(home, ".cache", "ms-playwright") : undefined,
  };
  for (const name of CACHE_ENV) {
    const value = pick(parentEnv, name) ?? derived[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

// 子进程环境从零构造：只带白名单里父进程有的变量，再加缓存目录、PORT 与 E2E_RUN_ID。
export function buildEnv(parentEnv, { port, runId, platform = process.platform }) {
  const env = {};
  for (const name of ENV_NAMES) {
    const value = pick(parentEnv, name);
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, cacheEnv(parentEnv, platform));
  env.PORT = String(port);
  env.E2E_RUN_ID = runId;
  return env;
}

// 不带 --reporter 的写法用于项目自己的配置已把 json 报告写到固定文件的情形（useConfigReporter）。
export function playwrightCommand({ spec, outFile, platform = process.platform, useConfigReporter = false }) {
  if (typeof spec !== "string" || !SPEC_RE.test(spec)) throw new Error("bad spec: " + spec);
  const args = ["pnpm", "exec", "playwright", "test", spec];
  if (!useConfigReporter) args.push("--reporter=json");
  return {
    file: "corepack",
    args,
    shell: platform === "win32",
    envExtra: useConfigReporter ? {} : { PLAYWRIGHT_JSON_OUTPUT_NAME: resolve(outFile) },
  };
}

function firstLine(text, n = 120) {
  return stripAnsi(text).split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, n) ?? "";
}

// 一个结果元素 → "ok" | 失败码（missing、duplicate、skipped、flaky、failed、timeout）
function classifyOne(entries) {
  if (!entries || entries.length === 0) return { code: "missing" };
  if (entries.length > 1) return { code: "duplicate" };
  const r = entries[0];
  if (r.status === "expected" && r.last === "passed") return { code: "ok" };
  if (r.status === "flaky") return { code: "flaky" };
  if (r.last === "timedOut" || r.last === "interrupted") return { code: "timeout" };
  if (r.status === "skipped" || r.last === "skipped") return { code: "skipped" };
  return { code: "failed", detail: firstLine(r.error) };
}

// 正例：每条登记的、不在 skip 里的用例 × 项目必须恰有一个结果，status 为 expected 且最后一次结果为 passed。
export function judgePositive({ report, cases, viewports = VIEWPORTS }) {
  const failures = [];
  for (const id of cases) {
    for (const project of viewports) {
      const { code, detail } = classifyOne(report.get(id + "@" + project));
      if (code !== "ok") failures.push({ id, project, code, detail: detail ?? "" });
    }
  }
  return failures;
}

// 变异：对每个 target × 项目判 caught、mutation-survived、wrong-failure 或 inconclusive。
export function judgeMutation({ report, targets, viewports = VIEWPORTS }) {
  const out = [];
  for (const t of targets) {
    for (const project of viewports) {
      const entries = report.get(t.case + "@" + project);
      const row = { case: t.case, project };
      if (!entries || entries.length === 0) out.push({ ...row, verdict: "inconclusive", code: "missing" });
      else if (entries.length > 1) out.push({ ...row, verdict: "inconclusive", code: "duplicate" });
      else {
        const r = entries[0];
        if (r.status === "flaky") out.push({ ...row, verdict: "inconclusive", code: "flaky" });
        else if (r.last === "timedOut" || r.last === "interrupted") out.push({ ...row, verdict: "inconclusive", code: "timeout" });
        else if (r.status === "skipped" || r.last === "skipped") out.push({ ...row, verdict: "inconclusive", code: "skipped" });
        else if (r.status === "expected" && r.last === "passed") out.push({ ...row, verdict: "mutation-survived" });
        else if (stripAnsi(r.error).includes(t.match)) out.push({ ...row, verdict: "caught" });
        else out.push({ ...row, verdict: "wrong-failure", detail: firstLine(r.error) });
      }
    }
  }
  return out;
}

// 校验 ref-plan.json（不碰 git）。registryCases 是 base 处登记里该板块的用例编号。→ 原因数组（空数组表示合格）
export function checkPlan(plan, { registryCases }) {
  const bad = [];
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return ["not-an-object"];
  if (plan.version !== 1) bad.push("version-not-1");
  if (typeof plan.module !== "string" || !MODULE_RE.test(plan.module)) bad.push("module-invalid");
  else if (plan.module === "foundation") bad.push("module-is-foundation");
  else if (registryCases.length === 0) bad.push("module-has-no-cases");
  if (typeof plan.base !== "string" || !SHA40.test(plan.base)) bad.push("base-not-40-hex");
  if (typeof plan.head !== "string" || !SHA40.test(plan.head)) bad.push("head-not-40-hex");
  const skip = Array.isArray(plan.skip) ? plan.skip : plan.skip === undefined ? [] : null;
  if (skip === null) bad.push("skip-not-array");
  const skipCases = new Set();
  for (const s of skip ?? []) {
    if (!s || typeof s.case !== "string" || !registryCases.includes(s.case)) bad.push("skip-case-not-in-module:" + String(s?.case).slice(0, 40));
    else skipCases.add(s.case);
    if (!s || typeof s.reason !== "string" || !REASON_PREFIX.test(s.reason)) bad.push("skip-reason-prefix:" + String(s?.case).slice(0, 40));
    else if ([...s.reason].length > 80) bad.push("skip-reason-too-long:" + String(s.case).slice(0, 40));
  }
  const mutations = Array.isArray(plan.mutations) ? plan.mutations : plan.mutations === undefined ? [] : null;
  if (mutations === null) bad.push("mutations-not-array");
  const ids = new Set();
  for (const m of mutations ?? []) {
    const id = String(m?.id);
    if (!m || typeof m.id !== "string" || m.id === "") bad.push("mutation-id-missing");
    else if (ids.has(m.id)) bad.push("mutation-id-duplicate:" + id.slice(0, 20));
    else ids.add(m.id);
    if (!Array.isArray(m?.targets) || m.targets.length === 0) bad.push("mutation-targets-empty:" + id.slice(0, 20));
    else {
      for (const t of m.targets) {
        if (!t || typeof t.case !== "string" || !registryCases.includes(t.case)) bad.push("target-case-not-in-module:" + id.slice(0, 20));
        else if (skipCases.has(t.case)) bad.push("target-case-in-skip:" + id.slice(0, 20));
        if (!t || typeof t.match !== "string" || [...t.match].length < 3) bad.push("target-match-too-short:" + id.slice(0, 20));
      }
    }
    try {
      safeRelPath(m?.patch);
    } catch {
      bad.push("patch-path-unsafe:" + id.slice(0, 20));
    }
  }
  const verified = registryCases.length - skipCases.size;
  if ((mutations ?? []).length < Math.min(3, Math.max(verified, 0))) bad.push("too-few-mutations");
  return bad;
}

// 给 suggest：非 foundation 板块按 contracts 非空的用例数降序、再按用例总数降序、再按板块 ID。→ 板块 ID 数组
export function suggest({ cases, count = 1 }) {
  const by = new Map();
  for (const c of cases) {
    if (c.module === "foundation") continue;
    const s = by.get(c.module) ?? { id: c.module, withContracts: 0, total: 0 };
    s.total += 1;
    if (Array.isArray(c.contracts) && c.contracts.length > 0) s.withContracts += 1;
    by.set(c.module, s);
  }
  return [...by.values()]
    .sort((a, b) => b.withContracts - a.withContracts || b.total - a.total || (a.id < b.id ? -1 : 1))
    .slice(0, count)
    .map((s) => s.id);
}

// 结果文件里不留环境变量的值、地址和 .env 字样。
function scrub(text, envValues = []) {
  let t = String(text ?? "");
  for (const v of envValues) if (typeof v === "string" && v.length >= 4) t = t.split(v).join("<env>");
  return t.replace(/https?:\/\/\S+/g, "<url>").replace(/\.env[\w.]*/g, "<env-file>");
}

function utcStamp(date) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return p(date.getUTCFullYear(), 4) + p(date.getUTCMonth() + 1) + p(date.getUTCDate()) + p(date.getUTCHours()) + p(date.getUTCMinutes()) + p(date.getUTCSeconds());
}

// ---------------------------------------------------------------- 外部动作（都可注入）

export function realGit(args, { cwd, input } = {}) {
  const r = spawnSync("git", [...(cwd ? ["-C", cwd] : []), ...GIT_SETTINGS, ...args], {
    encoding: "utf8", input, maxBuffer: 64 * 1024 ** 2, stdio: ["pipe", "pipe", "pipe"],
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

// ---- 守卫：规则一律取自固定的可信提交，不取自候选树 ----
const PROTECTED_LIST = ".github/protected-paths.txt";
const MAIN_REF = "refs/remotes/origin/main";
// 已审的基线：base（plan 自报的地基基线）必须落在它们之一的历史里。E1c 的 base 是 origin/stage-0 的提交；勘误的 base 是已合入的实现，在 main 或 integration 里。
const BASELINE_REFS = ["refs/remotes/origin/stage-0", MAIN_REF, "refs/remotes/origin/integration"];
// 在临时目录里的小脚本：用可信副本里的 guard.mjs 导出的 assertFileSet，把保护清单指到我们自己写的文件（guard.mjs 的命令行入口只读候选工作区里的清单）。
const GUARD_RUNNER = [
  'const [guardUrl, base, head, baseBranch, headBranch, list] = process.argv.slice(1);',
  'try {',
  '  const { assertFileSet } = await import(guardUrl);',
  '  assertFileSet({ base, head, baseBranch, headBranch, list });',
  '} catch (error) {',
  '  console.error(String(error?.message ?? error).replace(/[\\n\\r]/g, " "));',
  '  process.exitCode = 1;',
  '}',
].join("\n");

// 用 show-ref --verify 精确取远端跟踪引用的对象号（简写名会先匹配同名标签和本地分支，同仓库的写入者能顶替）。取不到、输出不对、不是提交都返回 null。
function exactRefSha(git, tree, ref) {
  const r = git(["show-ref", "--verify", ref], { cwd: tree });
  if (r.status !== 0) return null;
  const m = /^([0-9a-f]{40}) (\S+)\s*$/.exec(r.stdout);
  if (!m || m[2] !== ref) return null;
  const c = git(["rev-parse", "--verify", "--quiet", m[1] + "^{commit}"], { cwd: tree });
  return c.status === 0 && c.stdout.trim() === m[1] ? m[1] : null;
}

// 守卫：用 guardPath（主副本的 guard.mjs）在 --tree 里核对 <base>..<commit> 的改动集（与真实板块 PR 同一套限制）。
// 保护清单取自可信 main 提交（refs/remotes/origin/main，精确取对象号）；候选的清单和它不同、读不到、或 git 读取失败，一律拒绝。
// base 必须在已审基线（origin/stage-0、origin/main、origin/integration）的历史里：板块可写范围和交付开关由 base 上的 docs/modules.json 与开关文件决定，不能让 plan 自选一个宽松的 base。
export function makeGuard({ guardPath, git = realGit, nodePath = process.execPath } = {}) {
  return async function guard({ tree, base, commit, moduleId }) {
    const refuse = (message) => ({ ok: false, message });
    const mainSha = exactRefSha(git, tree, MAIN_REF);
    if (!mainSha) return refuse("trusted-main-unreadable（先 git fetch origin，再确认 refs/remotes/origin/main 存在）");
    const baselines = [mainSha];
    for (const ref of BASELINE_REFS) {
      const sha = ref === MAIN_REF ? mainSha : exactRefSha(git, tree, ref);
      if (sha && !baselines.includes(sha)) baselines.push(sha);
    }
    if (!baselines.some((sha) => git(["merge-base", "--is-ancestor", base, sha], { cwd: tree }).status === 0)) {
      return refuse("base-not-on-reviewed-baseline（plan 的 base 不在 origin/stage-0、origin/main、origin/integration 的历史里）");
    }
    // 候选自己的清单必须与可信 main 上的清单是同一个对象：读不到（含 git 非零退出）算不可信。
    const trustedBlob = git(["rev-parse", "--verify", "--quiet", mainSha + ":" + PROTECTED_LIST], { cwd: tree });
    if (trustedBlob.status !== 0 || !/^[0-9a-f]{40,64}$/.test(trustedBlob.stdout.trim())) return refuse("protected-paths-unreadable-on-main");
    const candidateBlob = git(["rev-parse", "--verify", "--quiet", commit + ":" + PROTECTED_LIST], { cwd: tree });
    if (candidateBlob.status !== 0) return refuse("protected-paths-unreadable-on-candidate");
    if (candidateBlob.stdout.trim() !== trustedBlob.stdout.trim()) return refuse("protected-paths.txt differs from trusted main");
    // 再按差异核对一遍：base..commit 动过清单、或读差异失败（git diff 非零退出），拒绝。
    const diff = git(["diff", "--name-only", base, commit, "--", PROTECTED_LIST], { cwd: tree });
    if (diff.status !== 0) return refuse("protected-paths-diff-unreadable");
    if (diff.stdout.trim() !== "") return refuse("protected-paths.txt changed");
    const listText = git(["show", mainSha + ":" + PROTECTED_LIST], { cwd: tree });
    if (listText.status !== 0 || listText.stdout === "") return refuse("protected-paths-unreadable-on-main");
    const scratch = mkdtempSync(join(tmpdir(), "ref-verify-guard-"));
    try {
      const listPath = join(scratch, "protected-paths.txt");
      writeFileSync(listPath, listText.stdout);
      const r = spawnSync(nodePath, ["--input-type=module", "-e", GUARD_RUNNER, pathToFileURL(guardPath).href, base, commit, "integration", "module/" + moduleId, listPath], {
        cwd: tree, encoding: "utf8",
      });
      if (r.status === 0) return { ok: true, message: "" };
      return refuse((r.stderr || r.stdout || "guard failed").replace(/\s+/g, " ").trim());
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
}

function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
    }
  }
}

// 一轮的报告位置：每轮新建、排他（O_EXCL）、随机名；上一轮和别的进程留下的文件不会被当成这一轮的报告。
// 默认模式：在 dir 下新建一个空文件（它就是 PLAYWRIGHT_JSON_OUTPUT_NAME）。--report-file 模式：报告写在树里项目配置指定的固定路径，
// 没法换名，所以每轮开跑前先删掉那个路径上的旧文件（符号链接、目录一律拒绝），跑完它必须重新出现。
export function prepareReport({ dir, tree, reportFile, runIndex }) {
  if (reportFile) {
    const target = join(tree, reportFile);
    let st = null;
    try {
      st = lstatSync(target);
    } catch {
      st = null;
    }
    if (st) {
      if (!st.isFile()) throw new SetupError("report-path-not-a-plain-file");
      rmSync(target);
    }
    return { file: target, created: false };
  }
  const name = "playwright-" + runIndex + "-" + randomBytes(8).toString("hex") + ".json";
  const file = join(dir, name);
  try {
    closeSync(openSync(file, "wx"));
  } catch {
    throw new SetupError("report-create-failed");
  }
  return { file, created: true };
}

// 读回这一轮的报告并核对它确实是这一轮写的：普通文件、非空、能解析，且报告自己记的开始时间（stats.startTime）不早于这一轮开跑的时刻。
// → { report } 或 { problem }。文件的修改时间只作辅助：Playwright 开始写之前它不会变。
export function readBoundReport(file, { startedAtMs, slackMs = 2000 }) {
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return { problem: "missing" };
  }
  if (!st.isFile()) return { problem: "not-a-plain-file" };
  if (st.size === 0) return { problem: "empty" };
  let json;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { problem: "unreadable" };
  }
  const started = Date.parse(json?.stats?.startTime);
  if (!Number.isFinite(started)) return { problem: "unbound" };
  if (started < startedAtMs - slackMs) return { problem: "stale" };
  if (st.mtimeMs < startedAtMs - slackMs) return { problem: "stale" };
  return { report: json };
}

// 默认的 Playwright 调用。返回 { timedOut, exit, report, problem }：
//   exit：{ kind: "exited", code } 正常退出（Playwright 的退出码：0 全过、1 有失败）｜{ kind: "signal", signal } 被信号杀掉｜{ kind: "spawn-error", message } 没启动起来；
//   report：本轮报告（已核对绑定）或 null；problem：报告为什么不能用（missing、empty、unreadable、unbound、stale、not-a-plain-file）。
// 退出情况与报告分开返回：调用方（Session.play）要求"正常退出 + 绑定的报告"同时成立才采信。
export function makePlaywrightRunner({ spawnFn = spawn, nowMs = () => Date.now() } = {}) {
  return async function runPlaywright({ tree, spec, env, outFile, reportFile, timeoutMs }) {
    const cmd = playwrightCommand({ spec, outFile, useConfigReporter: Boolean(reportFile) });
    const childEnv = { ...env, ...cmd.envExtra };
    const opts = { cwd: tree, env: childEnv, stdio: "ignore", detached: process.platform !== "win32" };
    const startedAtMs = nowMs();
    let child;
    let exit = null;
    try {
      child = cmd.shell
        ? spawnFn([cmd.file, ...cmd.args].join(" "), { ...opts, shell: true })
        : spawnFn(cmd.file, cmd.args, opts);
    } catch (e) {
      return { timedOut: false, exit: { kind: "spawn-error", message: String(e?.code ?? e?.message ?? "spawn") }, report: null, problem: "missing" };
    }
    let timedOut = false;
    const stop = () => {
      timedOut = true;
      killTree(child);
    };
    const timer = setTimeout(stop, timeoutMs);
    const onSignal = () => stop();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    await new Promise((res) => {
      child.once("exit", (code, signal) => {
        exit = signal ? { kind: "signal", signal } : { kind: "exited", code };
        res();
      });
      child.once("error", (e) => {
        exit = exit ?? { kind: "spawn-error", message: String(e?.code ?? "error") };
        res();
      });
    });
    clearTimeout(timer);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (timedOut) return { timedOut: true, exit, report: null, problem: "timeout" };
    const file = reportFile ? join(tree, reportFile) : outFile;
    const bound = readBoundReport(file, { startedAtMs });
    return { timedOut: false, exit, report: bound.report ?? null, problem: bound.problem ?? null };
  };
}

// ---------------------------------------------------------------- 会话：开关、补丁、还原

class Session {
  // lockPath：这棵候选树自己的锁（放在树的 git 管理目录里，按树加锁，不按计划目录）；workDir：每轮报告文件的存放目录（树外）。
  constructor({ root, tree, base, head, moduleId, git, guard, runPlaywright, now, freePortFn, timeoutMinutes, reportFile, lockPath, workDir, treeLabel, envSeen }) {
    Object.assign(this, { root, tree, base, head, moduleId, guard, runPlaywright, now, freePortFn, timeoutMinutes, reportFile, lockPath, workDir, treeLabel });
    this.g = (args, extra = {}) => git(args, { cwd: tree, ...extra });
    this.flagPath = "e2e/acceptance/delivered/" + moduleId + ".json";
    this.runIndex = 0;
    this.stamp = utcStamp(now());
    this.locked = false;
    this.armed = false; // 取得锁、通过前提检查并记下原始 HEAD 之后才为 true；之前 revert() 什么都不做
    this.origHead = null;
    this.treeBefore = null;
    this.envSeen = envSeen;
  }

  must(args, reason) {
    const r = this.g(args);
    if (r.status !== 0) throw new SetupError(reason);
    return r.stdout.trim();
  }

  lock() {
    try {
      const fd = openSync(this.lockPath, "wx");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: this.now().toISOString(), tree: this.treeLabel }));
      closeSync(fd);
      this.locked = true;
    } catch (e) {
      if (e.code === "EEXIST") throw new SetupError("locked: " + this.lockPath + "，确认没有 ref-verify 进程后删除这个文件");
      throw new SetupError("lock-failed");
    }
  }

  unlock() {
    if (this.locked) {
      rmSync(this.lockPath, { force: true });
      this.locked = false;
    }
  }

  // 还原：开关文件还原、reset、clean（不带 -x），再核对树对象与 status。
  // 没有 armed（没拿到锁、树不干净、HEAD 不是预期的提交）就一个字都不动：那些改动可能是别的会话或人的工作。
  revert() {
    if (!this.armed) return;
    const to = this.origHead;
    this.g(["checkout", "--", this.flagPath]);
    this.g(["reset", "--hard", to]);
    this.g(["clean", "-fdq"]);
    const tree = this.g(["rev-parse", "HEAD^{tree}"]).stdout.trim();
    const status = this.g(["status", "--porcelain"]).stdout.trim();
    if (tree !== this.treeBefore || status !== "") throw new SetupError("revert-failed");
  }

  // 前提全部通过（HEAD 等于预期、树干净）之后调用：记下原始 HEAD 与树对象，从此 revert() 才会动手。
  arm(headNow) {
    this.origHead = headNow;
    this.treeBefore = this.must(["rev-parse", "HEAD^{tree}"], "tree-unreadable");
    this.armed = true;
  }

  flipOn() {
    writeFileSync(join(this.tree, this.flagPath), '{"delivered": true}\n');
  }

  // 打补丁并临时提交；返回临时提交号。
  async applyPatch(patchAbs, label) {
    const r = this.g(["apply", patchAbs]);
    if (r.status !== 0) throw new SetupError("patch-apply-failed:" + label);
    this.must(["add", "-A"], "patch-stage-failed:" + label);
    this.must(["commit", "-q", "-m", "ref-verify temp"], "patch-commit-failed:" + label);
    return this.must(["rev-parse", "HEAD"], "patch-commit-failed:" + label);
  }

  async guardCheck(commit) {
    const verdict = await this.guard({ tree: this.tree, base: this.base, commit, moduleId: this.moduleId });
    if (!verdict.ok) throw new SetupError("guard-rejected:" + String(verdict.message).slice(0, 120));
  }

  // 翻开关、跑一次 Playwright。返回解析好的报告 Map。超时或读不到报告时抛 SetupError。
  async play(spec) {
    this.runIndex += 1;
    const runId = "ref-" + this.moduleId + "-" + this.stamp + "-" + this.runIndex;
    const port = await this.freePortFn();
    const env = buildEnv(this.envSeen.parent, { port, runId });
    this.flipOn();
    const slot = prepareReport({ dir: this.workDir, tree: this.tree, reportFile: this.reportFile, runIndex: this.runIndex });
    let r;
    try {
      r = await this.runPlaywright({
        tree: this.tree, spec, env, runId, outFile: slot.file, reportFile: this.reportFile, timeoutMs: this.timeoutMinutes * 60000,
      });
    } finally {
      if (slot.created) rmSync(slot.file, { force: true });
    }
    this.envSeen.values.push(...Object.values(env));
    if (r?.timedOut) throw new SetupError("timeout", "timeout");
    // 进程结果、报告、本轮三者要同时成立：没启动起来、被信号杀掉、退出码不是 0/1（Playwright 的"全过/有失败"）都不采信报告。
    const exit = r?.exit;
    if (!exit || exit.kind === "spawn-error") throw new SetupError("runner-start-failed");
    if (exit.kind !== "exited" || (exit.code !== 0 && exit.code !== 1)) throw new SetupError("runner-abnormal-exit:" + (exit.kind === "signal" ? exit.signal : String(exit.code)).slice(0, 20));
    if (!r.report) throw new SetupError("report-" + (r.problem ?? "missing") + "（可改用 --report-file，见手册 E1c）");
    try {
      return parseReport(r.report);
    } catch {
      throw new SetupError("report-unreadable");
    }
  }
}

function parseArgs(argv, known) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--") || !known.includes(a.slice(2)) || i + 1 >= argv.length) throw new SetupError("usage: " + USAGE);
    out[a.slice(2)] = argv[++i];
  }
  return out;
}

function checkTimeout(v) {
  if (v === undefined) return 30;
  if (!/^[1-9][0-9]?$/.test(String(v)) || Number(v) > 60) throw new SetupError("timeout-minutes-invalid");
  return Number(v);
}

function localPath(value, label) {
  if (typeof value !== "string") throw new SetupError("missing-" + label);
  try {
    safeRelPath(value);
  } catch {
    throw new SetupError("unsafe-path:" + label);
  }
  if (!value.startsWith("local/")) throw new SetupError("not-under-local:" + label);
  return value;
}

// 树必须是本仓库的附属 worktree，且不是仓库根本身。
function checkTree({ root, treeRel, git }) {
  const treeAbs = resolve(root, treeRel);
  if (!existsSync(treeAbs)) throw new SetupError("tree-missing");
  const common = (cwd) => {
    const r = git(["rev-parse", "--git-common-dir"], { cwd });
    if (r.status !== 0) return null;
    try {
      return realpathSync(resolve(cwd, r.stdout.trim()));
    } catch {
      return null;
    }
  };
  const top = (cwd) => {
    const r = git(["rev-parse", "--show-toplevel"], { cwd });
    if (r.status !== 0) return null;
    try {
      return realpathSync(resolve(r.stdout.trim()));
    } catch {
      return null;
    }
  };
  const a = common(treeAbs);
  const b = common(root);
  if (!a || !b || a !== b) throw new SetupError("tree-not-a-worktree-of-this-repo");
  const treeTop = top(treeAbs);
  const rootTop = top(root);
  if (!treeTop || treeTop === rootTop || treeTop !== realpathSync(treeAbs)) throw new SetupError("tree-is-not-a-separate-worktree");
  return treeAbs;
}

// 这棵树自己的锁文件：放在树的 git 管理目录里（附属工作树是 <公共目录>/worktrees/<名>），树外、也不会被 clean 删掉。
// 同一棵树不管用哪个计划目录、哪个子命令来，都落在同一个锁上。
function treeLockPath(git, treeAbs) {
  const r = git(["rev-parse", "--absolute-git-dir"], { cwd: treeAbs });
  const dir = r.status === 0 ? r.stdout.trim() : "";
  if (!dir || !existsSync(dir)) throw new SetupError("tree-git-dir-unreadable");
  return join(dir, "ref-verify.lock");
}

function readJsonAt(git, tree, rev, path, reason) {
  const r = git(["show", rev + ":" + path], { cwd: tree });
  if (r.status !== 0) throw new SetupError(reason);
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new SetupError(reason);
  }
}

function checkFlagFalse(git, tree, rev, flagPath) {
  const r = git(["show", rev + ":" + flagPath], { cwd: tree });
  if (r.status !== 0) throw new SetupError("flag-missing:" + flagPath);
  const m = FLAG_RE.exec(r.stdout);
  if (!m || m[1] !== "false") throw new SetupError("flag-not-false（树不是从 stage-0 起的？）");
}

// 变异循环：每个变异 apply → 临时提交并过守卫 → 翻开关 → 跑 → 还原。assets 可在每次运行前换资产（erratum 用）。
async function mutationLoop(s, { plan, planDir, spec, result, installAssets }) {
  for (const m of plan.mutations ?? []) {
    let verdicts;
    try {
      if (installAssets) installAssets();
      const commit = await s.applyPatch(resolve(planDir, m.patch), m.id);
      await s.guardCheck(commit);
      const report = await s.play(spec);
      verdicts = judgeMutation({ report, targets: m.targets });
    } finally {
      s.revert();
    }
    result.mutations.push({ id: m.id, verdict: rollup(verdicts), results: verdicts });
  }
}

// 一个变异的总判定：任一目标仍通过算 survived；其次 wrong-failure；其次 inconclusive；全部 caught 才算 caught。
function rollup(results) {
  if (results.some((v) => v.verdict === "mutation-survived")) return "survived";
  if (results.some((v) => v.verdict === "wrong-failure")) return "wrong";
  if (results.some((v) => v.verdict === "inconclusive")) return "inconclusive";
  return "caught";
}

function tally(result) {
  const t = { caught: 0, survived: 0, wrong: 0, inconclusive: 0 };
  for (const m of result.mutations) t[m.verdict] += 1;
  return t;
}

// ---------------------------------------------------------------- run

export async function runVerify(opts) {
  const {
    root = process.cwd(), tree: treeArg, plan: planArg, out: outArg, reportFile, timeoutMinutes, parentEnv = process.env,
    git = realGit, guard, runPlaywright = makePlaywrightRunner(), now = () => new Date(), freePortFn = freePort,
  } = opts;
  const lines = [];
  let s = null;
  try {
    const treeRel = localPath(treeArg, "tree");
    const planRel = localPath(planArg, "plan");
    const outRel = outArg === undefined ? join(dirname(planRel), "result.json").replace(/\\/g, "/") : localPath(outArg, "out");
    if (reportFile !== undefined) safeRelPath(reportFile);
    const timeout = checkTimeout(timeoutMinutes);
    const treeAbs = checkTree({ root, treeRel, git });

    let plan;
    try {
      plan = JSON.parse(readFileSync(resolve(root, planRel), "utf8"));
    } catch {
      throw new SetupError("plan-unreadable");
    }
    // 先做不碰 git 的格式检查（hex 等），再读 base 处的登记。
    const early = [];
    if (plan && typeof plan === "object") {
      if (typeof plan.base !== "string" || !SHA40.test(plan.base)) early.push("base-not-40-hex");
      if (typeof plan.head !== "string" || !SHA40.test(plan.head)) early.push("head-not-40-hex");
    }
    if (early.length) throw new SetupError(early.join(","), "plan");
    const registry = readJsonAt(git, treeAbs, plan.base, "e2e/support/required-tests.json", "registry-unreadable-at-base");
    const caseList = Array.isArray(registry?.cases) ? registry.cases : [];
    const moduleCases = caseList.filter((c) => c.module === plan.module).map((c) => c.id);
    const bad = checkPlan(plan, { registryCases: moduleCases });
    if (bad.length) throw new SetupError(bad.join(","), "plan");
    const skipSet = new Set((plan.skip ?? []).map((x) => x.case));
    const verifiedCases = moduleCases.filter((id) => !skipSet.has(id));

    const envSeen = { parent: parentEnv, values: [] };
    const planDir = resolve(root, dirname(planRel));
    s = new Session({
      root, tree: treeAbs, base: plan.base, head: plan.head, moduleId: plan.module, git, guard, runPlaywright, now, freePortFn,
      timeoutMinutes: timeout, reportFile, lockPath: treeLockPath(git, treeAbs), workDir: planDir, treeLabel: treeRel, envSeen,
    });
    s.lock();

    // 前提：HEAD 等于计划的 head、树干净。两条都过，才记下原始 HEAD 并允许后面的还原；在此之前任何失败都不碰这棵树。
    const headNow = s.must(["rev-parse", "HEAD"], "tree-unreadable");
    if (headNow !== plan.head) {
      lines.push("在 " + treeRel + " 里核对没有要保留的改动之后，把它恢复到 " + plan.head + "（git reset --hard，再 git clean -fdq）");
      throw new SetupError("head-mismatch（树的 HEAD 不等于 plan 的 head；上一行是恢复办法，本工具没有动这棵树）");
    }
    if (s.g(["status", "--porcelain"]).stdout.trim() !== "") throw new SetupError("tree-dirty");
    s.arm(headNow);
    if (s.g(["merge-base", "--is-ancestor", plan.base, plan.head]).status !== 0) throw new SetupError("base-not-ancestor-of-head");
    await s.guardCheck(plan.head);
    for (const m of plan.mutations ?? []) {
      if (s.g(["apply", "--check", resolve(planDir, m.patch)]).status !== 0) throw new SetupError("patch-check-failed:" + m.id);
    }
    checkFlagFalse(git, treeAbs, plan.head, s.flagPath);

    const startedAt = now().toISOString();
    const spec = "e2e/acceptance/" + plan.module + ".spec.ts";
    const result = {
      version: 1, module: plan.module, base: plan.base, head: plan.head, startedAt, finishedAt: null,
      flag: { original: false, restored: false },
      coverage: { cases: moduleCases.length, verified: verifiedCases.length, skipped: moduleCases.length - verifiedCases.length },
      verifiedCases: [...verifiedCases].sort(), counted: false,
      positive: [], mutations: [],
    };

    // 正例
    let positiveFail = [];
    if (verifiedCases.length > 0) {
      try {
        const report = await s.play(spec);
        positiveFail = judgePositive({ report, cases: verifiedCases });
      } finally {
        s.revert();
      }
    }
    result.positive = positiveFail;
    for (const f of positiveFail) lines.push("positive-fail:" + f.id + "@" + f.project + ":" + f.code + (f.detail ? " " + scrub(f.detail, s.envSeen.values) : ""));

    // 变异：正例没过时变异结果没有意义，不跑
    if (verifiedCases.length > 0 && positiveFail.length === 0) {
      await mutationLoop(s, { plan, planDir, spec, result, installAssets: null });
    }
    for (const m of result.mutations) {
      for (const v of m.results) {
        if (v.verdict === "caught") continue;
        lines.push(v.verdict === "inconclusive"
          ? "inconclusive:" + m.id + ":" + v.case + "@" + v.project + ":" + v.code
          : v.verdict + ":" + m.id + ":" + v.case + "@" + v.project + (v.detail ? " " + scrub(v.detail, s.envSeen.values) : ""));
      }
    }
    const t = tally(result);
    const passCases = verifiedCases.length - new Set(positiveFail.map((f) => f.id)).size;
    const allCaught = verifiedCases.length > 0 && positiveFail.length === 0 && result.mutations.length > 0 && t.caught === result.mutations.length;
    const counted = verifiedCases.length >= 1 && verifiedCases.length >= Math.ceil(moduleCases.length / 2) && allCaught;
    result.finishedAt = now().toISOString();
    result.counted = counted;
    result.flag.restored = true;
    const clean = JSON.parse(scrub(JSON.stringify(result), s.envSeen.values));
    writeFileSync(safeWriteTarget(outRel, root), JSON.stringify(clean, null, 2) + "\n");
    lines.push(
      "REF-VERIFY module=" + plan.module + " base=" + short(plan.base) + " head=" + short(plan.head) +
      " cases=" + moduleCases.length + " verified=" + verifiedCases.length + " skipped=" + (moduleCases.length - verifiedCases.length) +
      " pass=" + passCases + " mutations=" + (plan.mutations ?? []).length + " caught=" + t.caught + " survived=" + t.survived +
      " wrong=" + t.wrong + " inconclusive=" + t.inconclusive + " counted=" + (counted ? "yes" : "no"),
    );
    return { code: counted ? 0 : 1, lines, result };
  } catch (e) {
    return { code: 2, lines: [...lines, failLine("REF-VERIFY", e)], result: null };
  } finally {
    if (s) {
      try {
        s.revert();
      } catch { /* 已在主路径报告；这里只尽力还原 */ }
      s.unlock();
    }
  }
}

function failLine(prefix, e) {
  if (e instanceof SetupError) {
    if (e.message === "timeout") return prefix + " setup timeout；测试库里以 ref-<板块>- 开头的合成数据按契约表的清理入口清掉";
    return prefix + " " + (e.kind === "plan" ? "plan " : "setup ") + e.message;
  }
  return prefix + " setup internal-error:" + String(e?.constructor?.name ?? "Error") + " " + String(e?.message ?? "").replace(/\s+/g, " ").slice(0, 120);
}

// ---------------------------------------------------------------- erratum

export async function runErratum(opts) {
  const {
    root = process.cwd(), tree: treeArg, impl, case: caseId, old: oldRef, new: newRef, plan: planArg, timeoutMinutes, parentEnv = process.env,
    git = realGit, guard, runPlaywright = makePlaywrightRunner(), now = () => new Date(), freePortFn = freePort,
  } = opts;
  const lines = [];
  let s = null;
  try {
    const treeRel = localPath(treeArg, "tree");
    const planRel = planArg === undefined ? null : localPath(planArg, "plan");
    const timeout = checkTimeout(timeoutMinutes);
    for (const [label, v] of [["impl", impl], ["old", oldRef], ["new", newRef]]) {
      if (typeof v !== "string" || !SHA40.test(v)) throw new SetupError(label + "-not-40-hex");
    }
    if (typeof caseId !== "string" || !CASE_RE.test(caseId)) throw new SetupError("case-invalid");
    const treeAbs = checkTree({ root, treeRel, git });
    const moduleId = caseId.split(":")[0];
    let plan = null;
    if (planRel) {
      try {
        plan = JSON.parse(readFileSync(resolve(root, planRel), "utf8"));
      } catch {
        throw new SetupError("plan-unreadable");
      }
      const registry = readJsonAt(git, treeAbs, newRef, "e2e/support/required-tests.json", "registry-unreadable-at-new");
      const moduleCases = (registry?.cases ?? []).filter((c) => c.module === moduleId).map((c) => c.id);
      const bad = checkPlan({ ...plan, module: moduleId }, { registryCases: moduleCases });
      if (plan.module !== moduleId) bad.push("plan-module-differs");
      if (bad.length) throw new SetupError(bad.join(","), "plan");
    }
    const lockDir = plan ? resolve(root, dirname(planRel)) : dirname(treeAbs);
    const envSeen = { parent: parentEnv, values: [] };
    s = new Session({
      root, tree: treeAbs, base: impl, head: impl, moduleId, git, guard, runPlaywright, now, freePortFn,
      timeoutMinutes: timeout, reportFile: undefined, lockPath: treeLockPath(git, treeAbs), workDir: lockDir, treeLabel: treeRel, envSeen,
    });
    s.lock();
    const headNow = s.must(["rev-parse", "HEAD"], "tree-unreadable");
    if (headNow !== impl) {
      lines.push("在 " + treeRel + " 里核对没有要保留的改动之后，把它恢复到 " + impl + "（git reset --hard，再 git clean -fdq）");
      throw new SetupError("head-mismatch（树的 HEAD 不等于 --impl；上一行是恢复办法，本工具没有动这棵树）");
    }
    if (s.g(["status", "--porcelain"]).stdout.trim() !== "") throw new SetupError("tree-dirty");
    s.arm(headNow);
    for (const ref of [oldRef, newRef]) {
      if (s.g(["cat-file", "-e", ref + "^{commit}"]).status !== 0) throw new SetupError("commit-missing:" + short(ref));
    }
    for (const m of plan?.mutations ?? []) {
      if (s.g(["apply", "--check", resolve(lockDir, m.patch)]).status !== 0) throw new SetupError("patch-check-failed:" + m.id);
    }
    const spec = "e2e/acceptance/" + moduleId + ".spec.ts";
    const installE2e = (ref) => () => {
      s.must(["rm", "-r", "-q", "-f", "e2e"], "e2e-remove-failed");
      s.must(["checkout", ref, "--", "e2e"], "e2e-checkout-failed:" + short(ref));
    };

    const oneRound = async (ref) => {
      try {
        installE2e(ref)();
        const report = await s.play(spec);
        return [VIEWPORTS.map((p) => classifyOne(report.get(caseId + "@" + p))), report];
      } finally {
        s.revert();
      }
    };
    const [oldRes] = await oneRound(oldRef);
    const [newRes] = await oneRound(newRef);
    // old：至少一个项目 failed（不是 timedOut、interrupted、缺失）记 fail；两个项目都通过记 pass；其余 inconclusive
    const oldState = oldRes.some((r) => r.code === "failed") ? "fail" : oldRes.every((r) => r.code === "ok") ? "pass" : "inconclusive";
    const newState = newRes.every((r) => r.code === "ok") ? "pass" : newRes.some((r) => r.code === "failed") ? "fail" : "inconclusive";

    let caught = 0;
    let total = (plan?.mutations ?? []).length;
    let mutationsOk = true;
    if (plan && newState === "pass") {
      const result = { mutations: [] };
      await mutationLoop(s, { plan, planDir: lockDir, spec, result, installAssets: installE2e(newRef) });
      for (const m of result.mutations) {
        if (m.results.every((v) => v.verdict === "caught")) caught += 1;
      }
      mutationsOk = caught === total;
    } else if (plan) mutationsOk = false;
    const summary =
      "ERRATUM case=" + caseId + " old=" + oldState + " new=" + newState + " mutations=" + caught + "/" + total +
      " impl=" + short(impl) + " old=" + short(oldRef) + " new=" + short(newRef);
    lines.push(summary);
    const ok = oldState === "fail" && newState === "pass" && (!plan || mutationsOk);
    return { code: ok ? 0 : 1, lines };
  } catch (e) {
    return { code: 2, lines: [...lines, failLine("ERRATUM", e)] };
  } finally {
    if (s) {
      try {
        s.revert();
      } catch { /* 尽力还原 */ }
      s.unlock();
    }
  }
}

// ---------------------------------------------------------------- 命令行

export async function main(argv, io = {}) {
  const { root = process.cwd(), git = realGit, runPlaywright, guard, now, freePortFn, parentEnv } = io;
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "suggest") {
      const a = parseArgs(rest, ["count"]);
      const n = a.count === undefined ? 1 : Number(a.count);
      if (!Number.isInteger(n) || n < 1 || n > 20) throw new SetupError("count-invalid");
      let registry;
      try {
        registry = JSON.parse(readFileSync(join(root, "e2e/support/required-tests.json"), "utf8"));
      } catch {
        throw new SetupError("registry-unreadable");
      }
      const ids = suggest({ cases: registry.cases ?? [], count: n });
      return { code: 0, lines: ["SUGGEST " + (ids.length ? ids.join(",") : "none")] };
    }
    const common = { root, git, runPlaywright, guard, now, freePortFn, parentEnv };
    const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
    if (cmd === "run") {
      const a = parseArgs(rest, ["tree", "plan", "out", "timeout-minutes", "report-file"]);
      return await runVerify(clean({
        ...common, guard: guard ?? makeGuard({ guardPath: join(root, ".github/scripts/guard.mjs"), git }),
        tree: a.tree, plan: a.plan, out: a.out, timeoutMinutes: a["timeout-minutes"], reportFile: a["report-file"],
      }));
    }
    if (cmd === "erratum") {
      const a = parseArgs(rest, ["tree", "impl", "case", "old", "new", "plan", "timeout-minutes"]);
      return await runErratum(clean({
        ...common, guard: guard ?? makeGuard({ guardPath: join(root, ".github/scripts/guard.mjs"), git }),
        tree: a.tree, impl: a.impl, case: a.case, old: a.old, new: a.new, plan: a.plan, timeoutMinutes: a["timeout-minutes"],
      }));
    }
    throw new SetupError("usage: " + USAGE);
  } catch (e) {
    return { code: 2, lines: [failLine(cmd === "erratum" ? "ERRATUM" : "REF-VERIFY", e)] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(({ code, lines }) => {
    process.stdout.write(lines.join("\n") + "\n");
    process.exitCode = code;
  });
}
