// 审查执行器（M6B 2.7b）：备材料、只读调用另一家命令行、解析回执、提交给 main 上的 independent-review 工作流并核对签发结果。
// 用法：
//   node .ai/bin/review-run.mjs review <PR> [--author <family>] [--author-session <id>] [--detached] [--cli auto|claude|codex] [--wait-minutes <n>]
//   node .ai/bin/review-run.mjs review --local-commit [--author <family>] [--wait-minutes <n>]
//   node .ai/bin/review-run.mjs submit-local <PR> [--wait-minutes <n>]
//   node .ai/bin/review-run.mjs prepare-manual <PR> [--author <family>]
//   node .ai/bin/review-run.mjs submit-manual --manifest <file> --result <file> --reviewer-family <family> [--wait-minutes <n>]
//   node .ai/bin/review-run.mjs exempt <PR>
//   node .ai/bin/review-run.mjs repro (<PR> | --local-commit) [--wait-minutes <n>]
//   node .ai/bin/review-run.mjs arbitrate (<PR> | --local-commit) [--author <family>] [--cli auto|claude|codex] [--wait-minutes <n>]
// 退出码（全卷唯一一张表；云端图、本地目标文件、提示词都照它写）：
//   0 approve 且状态已签发（submit-local、exempt 为签发成功；不需要审查的类别、已签发过的批准也是 0）
//   5 后台作业还在运行（原样再运行同一条命令）
//   10 changes；11 human；12 更严清单（或地基）在两个不同的被审提交上都给过 changes，这一轮仍是 changes；
//      分块审查时按块算：同一块在三个不同的被审提交上都要求修改，或分块审查已经修了 MAX_CHUNKED_FIX_ROUNDS 轮仍是 changes
//   20 审查做不了（没有合规的审查者、两次调用都失败、两次格式都不对、作者家族不明或对不上、工作区与 PR 不符、回执超长、本地预校验不过）
//   21 回执提交或签发失败（触发失败、等不到运行、运行被取消、签发结果与回执不符）
//   2 用法错误
//   repro：0 至少一条必修项复现了（进修复、计失败次数）；10 没有一条复现（交 arbitrate、不计次数）。arbitrate：0 至少一条维持（进修复、不计次数）；10 全部驳回（同一提交重审）；11 这个任务已仲裁两次。
// 不检出、不执行 PR 的代码：开工先 git fetch origin，把 origin/main 固定成一个提交号，提示词、档位、执行器都按这个提交号读（不读会前进的 origin/main）；
// 运行中的脚本及它全部的本地依赖（按 main 上的文本逐层数出来的 import 闭包，不只入口和 review-record.mjs）与 main 上的逐字不同时，改跑 main 固定提交上的可信副本
// （导出在 <git 公共目录>/review-trusted/<提交号>/，由 trusted-export.mjs 写临时目录、改名放到位、复用前逐项核对内容；防失误，不防恶意）。
// 要从任务工作树之外启动可信入口的调用方（automerge.sh）用 git show 取出 trusted-export.mjs 在工作树之外运行它，再从导出的副本里运行 review-record.mjs。
// 只导入 ./trusted-export.mjs 与 ../../.github/scripts/ 下的 review-record.mjs、tier.mjs、change-classes.mjs（可信副本走查）与 node: 模块；外部调用全部经 io，gh、git、审查命令行都用参数数组，不经 shell。
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureTrustedCopy as exportTrustedCopy } from "./trusted-export.mjs";
import { strictReviewTriggers } from "../../.github/scripts/change-classes.mjs";
import {
  CLI_FAMILY, FAMILIES, MAX_RECEIPT_CHARS, REVIEW_LIMITS, arbitrationEntries, arbitrationRecorded, blobReaderGit, defaultIo as recordDefaultIo, findingKey, kindOf, listChanges,
  openMustKeys, originalReceipt, parseReviewerOutput, readLatestStatus, readReviewRecord, requiredChecklist, reviewRequired, sameFamilyAllowed, statusOf, validateArbitration,
  validateExempt, validateReceipt,
} from "../../.github/scripts/review-record.mjs";
import { deliveryBranchFor, readTier } from "../../.github/scripts/tier.mjs";

// ───────── 常量 ─────────

// 本机信号核对用的环境变量名【待验证】：项目三按两款命令行实际设置的名字改。
export const SESSION_FAMILY_ENV = Object.freeze({ CLAUDECODE: "anthropic", CODEX_SANDBOX: "openai" });
export const CLI_OF_FAMILY = Object.freeze({ anthropic: "claude", openai: "codex" });
// 参数写法以所装版本的 --help 为准【待验证】；每个参数都必须匹配 ARG_SAFE（Windows 的 .cmd 包装要拼进一条命令行）。
export const CLI_ARGS = Object.freeze({
  claude: Object.freeze(["-p", "--allowedTools", "Read,Grep,Glob,Bash(git diff:*),Bash(git show:*),Bash(git log:*),Bash(git status:*)", "--disallowedTools", "Edit,Write"]),
  codex: Object.freeze(["exec", "-m", "gpt-6.2-sol", "-c", "model_reasoning_effort=high", "--sandbox", "read-only", "-"]),
});
export const ARG_SAFE = /^[A-Za-z0-9 ,:*()_.=-]+$/;
const SHA40 = /^[0-9a-f]{40}$/;
const PR_NUMBER = /^[1-9][0-9]{0,6}$/;
const SESSION = /^[A-Za-z0-9._:-]{1,80}$/;
const MAX_PAYLOAD = 64000;
const MAX_FINDINGS = 40;
const POLL_MS = 10000;
const DISPATCH_FRESH_MS = 30 * 60 * 1000;
const RUN_WAIT_MS = 15 * 60 * 1000;
const JOB_COMMANDS = Object.freeze(["review", "submit-local", "submit-manual", "repro", "arbitrate"]);
const VALUE_FLAGS = Object.freeze(["--author", "--author-session", "--cli", "--wait-minutes", "--manifest", "--result", "--reviewer-family"]);
const BOOL_FLAGS = Object.freeze(["--detached", "--local-commit"]);
const COMMANDS = Object.freeze(["review", "submit-local", "prepare-manual", "submit-manual", "exempt", "repro", "arbitrate"]);

// 提前退出：code 是退出码，reason 是一个词，message 是一句人话。
class Stop extends Error {
  constructor(code, reason, message = "") {
    super(reason + (message ? ": " + message : ""));
    this.code = code;
    this.reason = reason;
    this.detail = message;
  }
}

// ───────── 外部调用 ─────────

export function defaultIo(env = process.env) {
  const base = recordDefaultIo({ env });
  const scriptPath = fileURLToPath(import.meta.url);
  return {
    ...base,
    platform: process.platform,
    isTTY: { stdin: Boolean(process.stdin.isTTY), stdout: Boolean(process.stdout.isTTY) },
    scriptPath,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    randomHex: (length) => randomBytes(Math.ceil(length / 2)).toString("hex").slice(0, length),
    spawn(command, args, { cwd, env: childEnv, input, timeoutMs, windowsVerbatimArguments, inherit } = {}) {
      const result = spawnSync(command, args, {
        cwd: cwd ?? base.root, env: childEnv ?? env, input, encoding: "utf8", timeout: timeoutMs, maxBuffer: 256 * 1024 ** 2, windowsVerbatimArguments,
        stdio: inherit ? ["inherit", "inherit", "inherit"] : ["pipe", "pipe", "pipe"],
      });
      return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", signal: result.signal ?? null, error: result.error ? String(result.error.message) : null };
    },
    // 异步版（分块审查几块同时跑时用）：结果的形状同 spawn；超时先发 SIGTERM，signal 记 SIGTERM。
    spawnAsync(command, args, { cwd, env: childEnv, input, timeoutMs, windowsVerbatimArguments } = {}) {
      return new Promise((done) => {
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let timer = null;
        let settled = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          done(result);
        };
        let child;
        try {
          child = spawn(command, args, { cwd: cwd ?? base.root, env: childEnv ?? env, windowsVerbatimArguments, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        } catch (error) {
          finish({ status: null, stdout: "", stderr: "", signal: null, error: String(error?.message ?? error) });
          return;
        }
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("error", (error) => finish({ status: null, stdout, stderr, signal: null, error: String(error?.message ?? error) }));
        child.on("close", (code, signal) => finish({ status: code, stdout, stderr, signal: timedOut ? "SIGTERM" : signal ?? null, error: null }));
        if (timeoutMs) timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
        child.stdin.on("error", () => {});
        child.stdin.end(input ?? "");
      });
    },
    spawnDetached(command, args, { cwd, env: childEnv, logFile }) {
      const fd = openSync(logFile, "a");
      const child = spawn(command, args, { cwd, env: childEnv ?? env, detached: true, stdio: ["ignore", fd, fd], windowsHide: true });
      child.unref();
      return child.pid;
    },
    isAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return error.code === "EPERM";
      }
    },
    // 正在运行的脚本及其导入文件的原文（相对仓库根的路径，如 .ai/bin/review-run.mjs）。
    readSelf: (relative) => readFileSync(resolve(dirname(scriptPath), "..", "..", relative), "utf8"),
    async ask(question) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return (await rl.question(question)).trim();
      } finally {
        rl.close();
      }
    },
  };
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const tryGit = (io, args, options) => {
  try {
    return io.git(args, options);
  } catch {
    return null;
  }
};
const say = (io, line) => io.print(line);
const nowIso = (io) => io.now().toISOString().replace(/\.\d+Z$/, "Z");
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};
const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
};
const reviewRoot = (io) => join(io.root, "local", "review");
const taskDir = (io, task) => join(reviewRoot(io), task);

// 地基的分支：第一次交付是 stage-0；驾驶舱每次运行都开新分支，已有 stage-0 时返修起成 stage-0-<后缀>（delivery.sh scope 把它对到 origin/stage-0 上，
// land 再快进推回 stage-0）。本地提交模式两种都认，任务名、回执里的 headRef 一律是 stage-0。judge.mjs 也用它。
export const isFoundationBranch = (branch) => branch === "stage-0" || /^stage-0-[A-Za-z0-9._-]{1,60}$/.test(String(branch ?? ""));

// 作业键与目录用的任务名：module/<id> → <id>；fix/<id>-<n> → <id>-fix-<n>；stage-0 → stage-0；其余把 / 换成 -。
export function taskOf(headRef) {
  const text = String(headRef ?? "");
  const fix = /^fix\/(.+)-([1-9][0-9]*)$/.exec(text);
  const name = text.startsWith("module/") ? text.slice("module/".length) : fix ? `${fix[1]}-fix-${fix[2]}` : text.replace(/\//g, "-");
  const clean = name.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "x");
  return clean === "" ? "task" : clean.slice(0, 80);
}

function roundNumbers(io, task) {
  try {
    return readdirSync(taskDir(io, task)).map((name) => /^r([1-9][0-9]*)$/.exec(name)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
  } catch {
    return [];
  }
}
const roundDir = (io, task, round) => join(taskDir(io, task), "r" + round);

// 本任务之前的轮次：有 receipt.json 且它的 headSha 是 head 的祖先（含相等）。重做后旧尝试的轮次自动不算。
export function priorRounds(io, task, head) {
  const list = [];
  for (const round of roundNumbers(io, task)) {
    const dir = roundDir(io, task, round);
    const receipt = readJson(join(dir, "receipt.json"));
    if (!receipt || !SHA40.test(String(receipt.headSha))) continue;
    const related = receipt.headSha === head || tryGit(io, ["merge-base", "--is-ancestor", receipt.headSha, head]) !== null;
    if (related) list.push({ round, dir, receipt });
  }
  return list;
}

// ───────── 参数 ─────────

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "__job") {
    if (rest.length !== 1) throw new Stop(2, "usage", "__job <作业文件>");
    return { cmd, jobFile: rest[0], flags: {} };
  }
  if (!COMMANDS.includes(cmd)) throw new Stop(2, "usage", "未知子命令");
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (BOOL_FLAGS.includes(arg)) flags[arg.slice(2)] = true;
    else if (VALUE_FLAGS.includes(arg)) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Stop(2, "usage", arg + " 缺少值");
      flags[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith("--")) throw new Stop(2, "usage", "未知参数 " + arg);
    else positional.push(arg);
  }
  if (flags.author !== undefined && !FAMILIES.includes(flags.author)) throw new Stop(2, "usage", "--author 只能是 " + FAMILIES.join("、"));
  if (flags["reviewer-family"] !== undefined && !FAMILIES.includes(flags["reviewer-family"])) throw new Stop(2, "usage", "--reviewer-family 只能是 " + FAMILIES.join("、"));
  if (flags.cli !== undefined && !["auto", "claude", "codex"].includes(flags.cli)) throw new Stop(2, "usage", "--cli 只能是 auto、claude、codex");
  if (flags["author-session"] !== undefined && !SESSION.test(flags["author-session"])) throw new Stop(2, "usage", "--author-session 含不允许的字符");
  let waitMinutes;
  if (flags["wait-minutes"] !== undefined) {
    if (!/^[0-9]{1,3}$/.test(flags["wait-minutes"])) throw new Stop(2, "usage", "--wait-minutes 要是 0 到 999 的整数");
    waitMinutes = Number(flags["wait-minutes"]);
  }
  let pr = null;
  if (positional.length > 1) throw new Stop(2, "usage", "多余的参数");
  if (positional.length === 1) {
    // 云端地基图从 delivery.sh pr 的输出取编号（{{nodes.pr.output}}），前后可能带空白。
    const raw = positional[0].trim();
    if (!PR_NUMBER.test(raw)) throw new Stop(2, "usage", "PR 编号要是正整数");
    pr = Number(raw);
  }
  const local = flags["local-commit"] === true;
  const needsPr = ["review", "repro", "arbitrate"].includes(cmd) ? !local : ["submit-local", "prepare-manual", "exempt"].includes(cmd);
  if (cmd === "submit-manual") {
    if (pr !== null || !flags.manifest || !flags.result || !flags["reviewer-family"]) throw new Stop(2, "usage", "submit-manual 要 --manifest、--result、--reviewer-family");
  } else if (needsPr && pr === null) throw new Stop(2, "usage", cmd + " 要一个 PR 编号");
  else if (!needsPr && pr !== null) throw new Stop(2, "usage", "--local-commit 不带 PR 编号");
  if (local && !["review", "repro", "arbitrate"].includes(cmd)) throw new Stop(2, "usage", "--local-commit 只用于 review、repro、arbitrate");
  if (flags.detached && cmd !== "review") throw new Stop(2, "usage", "--detached 只用于 review");
  if (waitMinutes !== undefined && !JOB_COMMANDS.includes(cmd)) throw new Stop(2, "usage", cmd + " 不带 --wait-minutes");
  return { cmd, pr, local, flags, waitMinutes };
}

// ───────── 可信来源：提示词与脚本都取自固定的 main 提交 ─────────

// run() 在 git fetch 之后把 origin/main 固定成一个提交号放在这里；之后所有读 main 的地方都用它，不再读会前进的 origin/main。
const pinnedMain = new WeakMap();
const mainRev = (io) => pinnedMain.get(io) ?? "origin/main";

// 可信副本放在 <git 公共目录>/review-trusted/<提交号>/（任务工作树之外，所有工作树共用；内容由 trusted-export.mjs 核对）。
export function trustedBase(io) {
  return join(resolve(io.root, io.git(["rev-parse", "--git-common-dir"]).trim()), "review-trusted");
}
export function ensureTrustedCopy(io, mainSha) {
  return exportTrustedCopy({ git: (args) => io.git(args), base: trustedBase(io), mainSha, randomHex: (length) => io.randomHex(length) });
}

// 文本里的本地导入：import … from、export … from、只为副作用的 import、动态 import()，路径以 ./ 或 ../ 开头。
// 扫的是全文，不分注释和代码（宁可多算、不能漏算：漏算一个依赖，任务分支改了它也不会改跑可信副本）。所以闭包里各脚本的注释不要写带引号的相对路径：main 上没有那个文件时，自检会以 trusted-missing 拦下每一次审查。
export function localImports(text) {
  const found = new Set();
  for (const pattern of [/\b(?:import|export)\s[^"'`;]*?\bfrom\s*["']([^"']+)["']/g, /\bimport\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of text.matchAll(pattern)) if (match[1].startsWith("./") || match[1].startsWith("../")) found.add(match[1]);
  }
  return [...found];
}

// 从入口文件出发，按 main 上的文本逐层数出全部本地依赖（仓库内相对路径，含入口自己）；main 上缺文件抛 Stop(20, trusted-missing)。
export function dependencyClosure(readMain, entries) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readMain(file);
    if (text === null) throw new Stop(20, "trusted-missing", file + " 不在固定的 main 提交上，无法确认审查脚本可信");
    for (const specifier of localImports(text)) queue.push(posix.normalize(posix.join(posix.dirname(file), specifier)));
  }
  return [...seen].sort();
}

const GATE_ENTRIES = Object.freeze([".ai/bin/review-run.mjs"]);

// 返回 null 表示继续在当前进程里运行；否则是可信副本的退出码。
async function trustGate(io, argv, mainSha) {
  if (io.env.REVIEW_RUN_TRUSTED === mainSha || io.env.TRUSTED_MAIN_SHA === mainSha) return null;
  // 自检覆盖正在运行的入口及它的全部本地依赖（review-record.mjs、change-classes.mjs、tier.mjs、trusted-export.mjs 等）：任何一个与 main 上的不同都改跑可信副本。
  const files = dependencyClosure((file) => tryGit(io, ["show", `${mainSha}:${file}`]), GATE_ENTRIES);
  let same = true;
  for (const file of files) {
    let mine = null;
    try {
      mine = io.readSelf(file);
    } catch {
      mine = null;
    }
    if (mine !== tryGit(io, ["show", `${mainSha}:${file}`])) same = false;
  }
  if (same) return null;
  const directory = ensureTrustedCopy(io, mainSha);
  const result = io.spawn(process.execPath, [join(directory, ".ai", "bin", "review-run.mjs"), ...argv], {
    cwd: io.root, env: { ...io.env, REVIEW_RUN_TRUSTED: mainSha, TRUSTED_MAIN_SHA: mainSha }, inherit: true,
  });
  return result.status ?? 20;
}

function readPrompt(io, name) {
  const text = tryGit(io, ["show", `${mainRev(io)}:.ai/prompts/${name}`]);
  if (text === null) throw new Stop(20, "prompt-missing", `origin/main 上没有 .ai/prompts/${name}`);
  return text;
}

// ───────── 审查收敛：必修范围、问题类别、同类扫查 ─────────

// 项目自定的必修范围：origin/main 上的 docs/review-scope.md（使用者的文件，不在就是没定，照清单原样审）。截到 3000 字。
function readScope(io) {
  const text = tryGit(io, ["show", `${mainRev(io)}:docs/review-scope.md`]);
  return text === null || text.trim() === "" ? null : text.trim().slice(0, 3000);
}

const CATEGORY = /^[a-z0-9][a-z0-9-]{0,39}$/;
const categoryOf = (item) => {
  const value = typeof item?.category === "string" ? item.category.trim().toLowerCase() : "";
  return CATEGORY.test(value) ? value : null;
};

// 这一轮必修项的类别（审查者可选写的 category 字段；它不进回执，只写进这一轮目录的 categories.json）。
export function mustCategories(findings) {
  return (findings ?? []).filter((item) => item && typeof item === "object" && item.kind === "must")
    .map((item) => ({ id: String(item.id ?? ""), severity: String(item.severity ?? ""), category: categoryOf(item) }));
}

// 本轮必修项里、之前某一轮的必修项也有过的类别（排好序，去重）。earlier：[[{ category }…]…]。
export function repeatedCategories(current, earlier) {
  const seen = new Set(earlier.flat().map((item) => item?.category).filter(Boolean));
  return [...new Set(current.map((item) => item.category).filter((category) => category && seen.has(category)))].sort();
}

// 本任务轮次号小于 round、审的是当前头的祖先（priorRounds：redo 之后的旧分支不算）的各轮：必修类别与已要求扫查过的类别。
// 算"第二次出现"时只看审别的提交的那几轮（同一提交重审，例如仲裁之后，不算作者又犯了一次）。
function earlierRounds(io, task, round, head) {
  const rounds = priorRounds(io, task, head).filter((item) => item.round < round);
  const categories = rounds.filter((item) => item.receipt.headSha !== head)
    .map((item) => readJson(join(item.dir, "categories.json"))?.musts ?? []);
  const swept = [...new Set(rounds.flatMap((item) => readJson(join(item.dir, "sweep.json"))?.categories ?? []))].sort();
  return { categories, swept };
}

// 提示词里的收敛一节：项目的必修范围；这个任务前几轮的必修类别；已要求按类别扫过的，这一轮只收新出现的 P1。
export function convergenceSection({ scope, categories, swept }) {
  const lines = [];
  if (scope) {
    lines.push("## 本项目的必修范围（origin/main 的 docs/review-scope.md）", "", scope, "",
      "只有落在上面范围里的问题写成 must；范围之外的写成 suggest，gate 填 F2-testnet。");
  }
  const seen = [...new Set(categories.flat().map((item) => item?.category).filter(Boolean))].sort();
  if (seen.length) {
    lines.push("", "## 这个任务前几轮必修项的类别", "", seen.join("、"));
  }
  if (swept.length) {
    lines.push("", "## 收敛规则：已按类别扫过 " + swept.join("、"),
      "作者已经按这些类别把整个板块扫过一遍并一次修完。这些类别里新冒出来的 P2、P3 写成 suggest（gate F2-testnet）；P1 照常写成 must。前几轮的必修项还没修好的，照原样再写成 must（不因为收敛降级）。");
  }
  return lines.join("\n").trim();
}

// ───────── 取 PR、档位、类别 ─────────

function tierIoOf(io) {
  return { git: (...args) => io.git(args).trim(), show: (spec) => io.git(["show", spec]) };
}
function tierOrNull(io) {
  try {
    return readTier(mainRev(io), tierIoOf(io));
  } catch {
    return null;
  }
}
function executorOrNull(io) {
  const text = tryGit(io, ["show", `${mainRev(io)}:.ai/executor`]);
  const value = text === null ? null : text.replace(/\r?\n$/, "");
  return value === "cloud" || value === "local" ? value : null;
}

function ghPr(io, number) {
  const result = io.gh(["pr", "view", String(number), "--json", "number,headRefOid,baseRefName,headRefName,state,isCrossRepository,body"]);
  if (result.status !== 0) throw new Stop(20, "pr-unreadable", `gh pr view ${number} 失败`);
  const pr = JSON.parse(result.stdout);
  if (pr.state !== "OPEN") throw new Stop(20, "pr-not-open", `PR #${number} 不是打开的`);
  if (pr.isCrossRepository !== false) throw new Stop(20, "cross-repo", `PR #${number} 不是同仓库的`);
  if (!SHA40.test(String(pr.headRefOid))) throw new Stop(20, "pr-unreadable", "PR 头提交号不合规");
  return pr;
}

// 本地提交的改动列表：git diff --name-status（不检测改名，改名按 D 加 A）。
function localChanges(io, diffBase) {
  const out = io.git(["diff", "--no-renames", "--name-status", "-z", diffBase, "HEAD"]);
  const parts = out.split("\0").filter(Boolean);
  const list = [];
  for (let i = 0; i + 1 < parts.length; i += 2) list.push({ path: parts[i + 1], status: parts[i][0] === "A" ? "A" : parts[i][0] === "D" ? "D" : "M" });
  return list;
}

// 取一个审查目标（PR 或地基的本地提交）的全部上下文。
function gatherTarget(io, { pr: number, local, detached }) {
  const tier = tierOrNull(io);
  const executor = executorOrNull(io);
  const deliveryBranch = deliveryBranchFor(tier);
  if (local) {
    const branch = tryGit(io, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
    const head = tryGit(io, ["rev-parse", "HEAD"])?.trim();
    if (!isFoundationBranch(branch) || !SHA40.test(String(head))) throw new Stop(20, "worktree-mismatch", "当前分支不是 stage-0（或驾驶舱给地基返修开的 stage-0-<后缀>）");
    if (io.git(["status", "--porcelain"]).trim() !== "") throw new Stop(20, "worktree-mismatch", "工作区不干净");
    const baseSha = mainRev(io);
    const diffBase = io.git(["merge-base", mainRev(io), "HEAD"]).trim();
    const changes = localChanges(io, diffBase);
    const strictCtx = { headBranch: "stage-0", readBlob: blobReaderGit({ git: (args) => io.git(args), baseRev: mainRev(io), headRev: head }) };
    const kind = "foundation";
    return {
      mode: "local", pr: null, headSha: head, baseRef: "main", baseSha, diffBase, headRef: "stage-0", kind, tier, executor, deliveryBranch, changes, strictCtx, body: "",
      checklist: requiredChecklist({ kind, headRef: "stage-0", changes, strictCtx }), task: "stage-0", cwd: io.root, cleanup() {},
    };
  }
  const pr = ghPr(io, number);
  const changes = listChanges(io, number);
  const head = pr.headRefOid;
  if (tryGit(io, ["cat-file", "-e", head + "^{commit}"]) === null) tryGit(io, ["fetch", "origin", `pull/${number}/head`]);
  const baseRef = pr.baseRefName;
  const strictCtx = { headBranch: pr.headRefName, readBlob: blobReaderGit({ git: (args) => io.git(args), baseRev: `origin/${baseRef}`, headRev: head }) };
  const kind = kindOf({ baseRef, headRef: pr.headRefName, deliveryBranch });
  const target = {
    mode: "pr", pr: number, headSha: head, baseRef, headRef: pr.headRefName, kind, tier, executor, deliveryBranch, changes, strictCtx, body: pr.body ?? "", task: taskOf(pr.headRefName),
    cwd: io.root, detachedDir: null, cleanup() {},
  };
  target.required = reviewRequired({ kind, tier, headRef: pr.headRefName, changes, strictCtx });
  if (target.required) {
    target.baseSha = io.git(["rev-parse", `origin/${baseRef}`]).trim();
    target.diffBase = io.git(["merge-base", `origin/${baseRef}`, head]).trim();
    target.checklist = requiredChecklist({ kind, headRef: pr.headRefName, changes, strictCtx });
  }
  target.detached = Boolean(detached);
  return target;
}

// 工作树：不带 --detached 时要求 HEAD 等于 PR 头、工作区干净、cezar-ci-head 若存在也等于 HEAD；带 --detached 时建一个分离工作树，审完删除。
function prepareWorktree(io, target) {
  if (target.mode !== "pr") return;
  if (!target.detached) {
    const head = tryGit(io, ["rev-parse", "HEAD"])?.trim();
    // 报错里给出两种接着做的办法：把这个工作树对到 PR 头，或者加 --detached 让脚本自己检出一个临时工作树来审（脚本驱动审查时用后者）。
    if (head !== target.headSha) {
      throw new Stop(20, "worktree-mismatch", "HEAD 不是 PR 当前提交 " + target.headSha.slice(0, 12) + "：在 " + target.headRef + " 的任务工作树里运行 git fetch origin " +
        target.headRef + " && git merge --ff-only FETCH_HEAD 再重跑；或者在这条命令后加 --detached，脚本自己检出 PR 头到临时工作树来审");
    }
    if ((tryGit(io, ["status", "--porcelain"]) ?? "x").trim() !== "") throw new Stop(20, "worktree-mismatch", "工作区不干净");
    const marker = tryGit(io, ["rev-parse", "--git-path", "cezar-ci-head"])?.trim();
    if (marker) {
      const path = resolve(io.root, marker);
      if (existsSync(path) && readFileSync(path, "utf8").trim() !== head) throw new Stop(20, "worktree-mismatch", "cezar-ci-head 与 HEAD 不一致");
    }
    return;
  }
  const directory = join(reviewRoot(io), "wt-" + target.pr);
  if (existsSync(directory)) tryGit(io, ["worktree", "remove", "--force", directory]);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(dirname(directory), { recursive: true });
  try {
    io.git(["worktree", "add", "--detach", directory, target.headSha]);
  } catch {
    throw new Stop(20, "worktree-mismatch", "建不出被审提交的分离工作树");
  }
  target.cwd = directory;
  target.cleanup = () => {
    tryGit(io, ["worktree", "remove", "--force", directory]);
    rmSync(directory, { recursive: true, force: true });
  };
}

// ───────── 作者家族 ─────────

const GRAPH_FILES = Object.freeze(["module-delivery.yaml", "foundation-delivery.yaml"]);

function graphFamily(io, local) {
  for (const name of local ? [GRAPH_FILES[1], GRAPH_FILES[0]] : GRAPH_FILES) {
    const text = tryGit(io, ["show", `${mainRev(io)}:.ai/cezar/workflows/${name}`]);
    if (text === null) continue;
    const lines = text.split(/\r?\n/);
    const at = lines.findIndex((line) => /^\s*-\s*id:\s*"?implement"?\s*$/.test(line) || /^\s*-\s*\{\s*id:\s*"?implement"?[,\s]/.test(line));
    if (at < 0) continue;
    for (const line of lines.slice(at, at + 8)) {
      const runner = /runner:\s*"?(\w+)"?/.exec(line)?.[1];
      if (runner && Object.hasOwn(CLI_FAMILY, runner)) return CLI_FAMILY[runner];
    }
  }
  return null;
}

// 依次取参数、PR 描述第一行标记、云端图的 implement runner；参数与标记冲突就拒绝；作者会话自审时再核对本机信号。返回 { family, source }。
export function resolveAuthor(io, { flagAuthor, body, local, detached }) {
  const marker = local ? null : /^<!-- author-family: (anthropic|openai|google|other) -->/.exec(String(body ?? "").split(/\r?\n/, 1)[0])?.[1] ?? null;
  if (flagAuthor && marker && flagAuthor !== marker) throw new Stop(20, "author-mismatch", `--author ${flagAuthor} 与 PR 描述里的标记 ${marker} 不同`);
  let family = flagAuthor ?? marker;
  let source = flagAuthor ? "argument" : marker ? "pr-body" : null;
  if (!family) {
    family = graphFamily(io, local);
    source = family ? "graph" : null;
  }
  if (!family) throw new Stop(20, "author-unknown", "作者家族不明：加 --author，或在 PR 描述第一行写 <!-- author-family: <家族> -->");
  if (!detached) {
    const signals = Object.keys(SESSION_FAMILY_ENV).filter((name) => io.env[name]);
    if (signals.length === 1 && SESSION_FAMILY_ENV[signals[0]] !== family) throw new Stop(20, "author-mismatch", `本机环境显示这是 ${SESSION_FAMILY_ENV[signals[0]]} 的会话，但作者家族是 ${family}`);
  }
  return { family, source };
}

// ───────── 材料 ─────────

function runCopyScript(io, directory, script, args, { cwd, timeoutMs = 120000, runner = process.execPath, runnerArgs = [] } = {}) {
  if (!existsSync(join(directory, script))) return { text: "未取到：可信副本里没有 " + script };
  const result = io.spawn(runner, [...runnerArgs, join(directory, script), ...args], { cwd: cwd ?? io.root, timeoutMs });
  if (result.error || result.signal) return { text: "未取到：" + (result.error ?? "超时") };
  return { status: result.status, text: (result.stdout + result.stderr).trim() };
}

function section(index, title, body) {
  return `## ${index}. ${title}\n\n${body.trim() === "" ? "（空）" : body.trim()}\n`;
}

const E2E_DIRS = Object.freeze(["e2e/acceptance/", "e2e/support/", "e2e/fixtures/"]);

function buildMaterials(io, target, dir) {
  const parts = ["# 审查材料\n"];
  parts.push(section(1, "PR 描述", target.body.slice(0, 20000)));
  // 第 2 节：检查状态
  let checks = "未取到：gh pr checks 失败";
  if (target.mode === "pr") {
    const result = io.gh(["pr", "checks", String(target.pr), "--json", "name,state,link"]);
    try {
      const rows = JSON.parse(result.stdout);
      checks = "| 检查 | 状态 | 链接 |\n|---|---|---|\n" + rows.map((row) => `| ${row.name} | ${row.state} | ${row.link ?? ""} |`).join("\n");
    } catch {
      checks = "未取到：gh pr checks 没有可读的输出";
    }
    const marker = tryGit(io, ["rev-parse", "--git-path", "cezar-ci-head"])?.trim();
    const recorded = marker && existsSync(resolve(io.root, marker)) ? readFileSync(resolve(io.root, marker), "utf8").trim() : null;
    if (recorded === target.headSha) checks += "\n\n`wait-checks.sh` 已在这个提交上核对 `verify`、`guard`、`e2e`、`Vercel`。";
  } else {
    const log = join(io.root, "local", "review", "stage-0", "verify.log");
    checks = target.executor === "cloud" ? "`verify` 节点已在这个工作树上通过。" : existsSync(log) ? "本地 `pnpm verify` 的输出在 local/review/stage-0/verify.log（末尾 40 行）：\n\n```\n" + readFileSync(log, "utf8").trimEnd().split("\n").slice(-40).join("\n") + "\n```" : "未取到：local/review/stage-0/verify.log 不存在";
  }
  parts.push(section(2, "检查状态", checks));
  // 第 3 节：改动
  const stat = tryGit(io, ["diff", "--stat", target.diffBase, target.mode === "local" ? "HEAD" : target.headSha]) ?? "未取到：git diff --stat 失败";
  const lines = target.changes === null ? "改动列表达到接口上限（3000 个），只有上面的 `git diff --stat`。" : target.changes.map((change) => `${change.status} ${change.path}`).join("\n");
  parts.push(section(3, "改动", "```\n" + stat.trimEnd() + "\n```\n\n" + lines));
  // 第 4 节：预演（类别不是 module、foundation）
  let copy = null;
  const mainSha = pinnedMain.get(io) ?? io.git(["rev-parse", "origin/main"]).trim();
  const copyDir = () => (copy ??= io.env.TRUSTED_DIR ? io.env.TRUSTED_DIR : ensureTrustedCopy(io, mainSha));
  if (target.kind !== "module" && target.kind !== "foundation") {
    const preview = runCopyScript(io, copyDir(), ".github/scripts/release-preview.mjs", ["--pr", String(target.pr)], { cwd: io.root });
    parts.push(section(4, "预演（release-preview，可信副本）", preview.text));
  }
  // 第 5 节：e2e 报告
  let e2e = "未取到：不是 PR 审查，没有预览站的报告。清单第 9 条按“无法核对”处理，不因此给 must。";
  if (target.mode === "pr") {
    const listed = io.gh(["run", "list", "--commit", target.headSha, "--workflow", "e2e.yml", "--event", "deployment_status", "--json", "databaseId,conclusion", "--limit", "5"]);
    let first = null;
    try {
      first = JSON.parse(listed.stdout)[0] ?? null;
    } catch {
      first = null;
    }
    if (first) {
      const target5 = join(dir, "e2e");
      mkdirSync(target5, { recursive: true });
      const got = io.gh(["run", "download", String(first.databaseId), "--name", "playwright-" + target.headSha, "--dir", target5]);
      e2e = got.status === 0 ? `运行 ${first.databaseId}（结论 ${first.conclusion}）的报告已下载到 ${target5}` : `未取到：下载运行 ${first.databaseId} 的报告失败。清单第 9 条按“无法核对”处理，不因此给 must。`;
    } else {
      e2e = "未取到：这个提交没有 e2e 运行。清单第 9 条按“无法核对”处理，不因此给 must。";
    }
  }
  parts.push(section(5, "e2e 报告", e2e));
  // 第 6 节：附加（要运行脚本的一律用可信副本里的，不运行被审提交里的版本）
  const extra = [];
  const closing = [];
  for (const change of target.changes ?? []) {
    if (!/^docs\/decisions\/.+\.md$/.test(change.path) || change.status === "D") continue;
    const diff = tryGit(io, ["diff", "-U0", target.diffBase, target.headSha, "--", change.path]) ?? "";
    for (const line of diff.split("\n")) if (line.startsWith("+- 债务关闭 D-")) closing.push(line.slice(1));
  }
  extra.push("### 声称关闭的遗留\n" + (closing.length > 0 ? closing.join("\n") : "（无）"));
  if (target.kind === "release") {
    const open = runCopyScript(io, copyDir(), ".ai/bin/debt.mjs", ["list", "--open"], { cwd: io.root });
    extra.push("### 未关闭的审查遗留（debt.mjs list --open）\n" + open.text);
  }
  if (target.kind === "d1") {
    const gate = runCopyScript(io, copyDir(), ".ai/bin/validate_intake.py", ["--d1-gate", "docs/intake-checklist.json"], { cwd: target.cwd, runner: "python", runnerArgs: ["-I", "-B"] });
    extra.push("### D1 校验器（--d1-gate）\n" + gate.text);
  }
  const triggers = target.changes === null ? [] : strictReviewTriggers(target.changes, target.strictCtx);
  if (triggers.some((path) => E2E_DIRS.some((prefix) => String(path).startsWith(prefix)))) {
    const proof = runCopyScript(io, copyDir(), ".ai/bin/required-tests.mjs", ["diff", target.diffBase, target.headSha, "--trusted-ref", mainSha], { cwd: io.root, timeoutMs: 60000 });
    const known = proof.status === 0 || proof.status === 10 || proof.status === 20;
    extra.push("### 锁定测试的机械证据（required-tests.mjs diff）\n" + (known ? `退出码 ${proof.status}\n\n${proof.text}` : `${proof.text.startsWith("未取到") ? proof.text : "未取到：退出码 " + proof.status}\n\nS3 按附录 B.4 逐项人工核对，不用 PR 自带的输出代替。`));
  }
  parts.push(section(6, "附加", extra.join("\n\n")));
  return parts.join("\n");
}

// ───────── 提示词 ─────────

const PROMPT_BODY = Object.freeze({ module: "module-review.md", foundation: "foundation-review.md" });

function buildPrompt(io, target, { dir, dismissedSection = "", chunkSection = "", round = null }) {
  const bodyName = PROMPT_BODY[target.kind] ?? "maintainer-review.md";
  const parts = [readPrompt(io, bodyName).trimEnd()];
  if (target.checklist === "strict") parts.push(readPrompt(io, "strict-review.md").trimEnd());
  // 板块审查（标准清单）：项目的必修范围与同类收敛规则。地基、维护者审查各有自己的范围；更严清单（改测试、CI、迁移这类）的 S1～S8 照旧都能挡合并，不套范围。
  if (target.kind === "module" && target.checklist !== "strict") {
    const earlier = round === null ? { categories: [], swept: [] } : earlierRounds(io, target.task, round, target.headSha);
    const converge = convergenceSection({ scope: readScope(io), ...earlier });
    if (converge) parts.push(converge);
  }
  const subject = target.mode === "pr" ? `PR #${target.pr}，目标 \`${target.baseRef}\`` : "地基的本地提交（分支 stage-0，目标 `main`）";
  parts.push([
    `只审这个提交号：\`${target.headSha}\`（${subject}），只看它相对 \`${target.diffBase}\` 的改动。`,
    "只审查，不改文件，不提交，不推送，不用 GitHub 写命令；不联网，需要的 GitHub 信息已放进材料。",
    `材料在 \`${join(dir, "materials.md")}\`；各检查在这个提交上的状态见材料第 2 节。`,
  ].join("\n"));
  if (dismissedSection) parts.push(dismissedSection.trimEnd());
  if (chunkSection) parts.push(chunkSection.trimEnd());
  parts.push(readPrompt(io, "review-output.md").trimEnd());
  return parts.join("\n\n") + "\n";
}

// ───────── 选审查命令行并调用 ─────────

// Windows 上 .cmd、.bat 要经 cmd.exe；返回 { command, args, windowsVerbatimArguments }。judge.mjs 也用它。
export function buildCommand(io, cli, args) {
  if (io.platform !== "win32") return { command: cli, args, windowsVerbatimArguments: false };
  const found = io.spawn("where.exe", [cli], { timeoutMs: 20000 });
  const first = String(found.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (found.status !== 0 || !first) return { command: cli, args, windowsVerbatimArguments: false };
  if (/\.(cmd|bat)$/i.test(first)) return { command: "cmd.exe", args: ["/d", "/s", "/c", `"${first}" ${args.map((arg) => `"${arg}"`).join(" ")}`], windowsVerbatimArguments: true };
  return { command: first, args, windowsVerbatimArguments: false };
}

function cliAvailable(io, cli) {
  const call = buildCommand(io, cli, ["--version"]);
  const result = io.spawn(call.command, call.args, { timeoutMs: 20000, windowsVerbatimArguments: call.windowsVerbatimArguments });
  return result.status === 0;
}

// 候选：先是可用的另一家，再是（同家族允许时的）作者那一款。
// avoidFamily（仲裁用：原审查者的家族）：候选里有别的选择时排到后面；排除作者家族的规则不变。会话总是新的，原审查者的会话不会被复用。
function chooseCandidates(io, target, authorFamily, forced, avoidFamily = null) {
  const others = (CLI_ORDER[authorFamily] ?? ["claude", "codex"]).filter((cli) => forced === "auto" || forced === cli)
    .sort((a, b) => Number(CLI_FAMILY[a] === avoidFamily) - Number(CLI_FAMILY[b] === avoidFamily));
  const list = others.filter((cli) => cliAvailable(io, cli));
  const own = CLI_OF_FAMILY[authorFamily];
  if (own && (forced === "auto" || forced === own) && !list.includes(own) && sameFamilyAllowed({ kind: target.kind, required: target.checklist, tier: target.tier, executor: target.executor }) && cliAvailable(io, own)) list.push(own);
  if (list.length === 0) throw new Stop(20, "no-independent-reviewer", "没有合规的审查者：另一家的命令行不可用，同家族审查也不在允许范围内");
  return list;
}
const CLI_ORDER = Object.freeze({ openai: ["claude"], anthropic: ["codex"], google: ["claude", "codex"], other: ["claude", "codex"] });

// 超长（too-long）时重问的提示：写明回执的上限，让审查者把意见写短，不用重新审一遍别的。
export const TOO_LONG_HINT = `上一次的回复超出了回执的大小限制：意见至多 ${REVIEW_LIMITS.findings} 项；repro 至多 ${REVIEW_LIMITS.repro} 字，path、summary 各至多 ${REVIEW_LIMITS.text} 字；` +
  "字符串里不能有换行和控制字符。把过长的意见写短（repro 优先用审查回执格式里列出的那几种写法），意见本身不变，按格式重新收尾。";

// 分块审查的一块回复：结论和意见对不上（approve 却有 must、changes 却没有 must、must 没写 repro）时重问的提示。
const VERDICT_HINT = "结论要和意见对得上：VERDICT: approve 时 findings 里不能有 must；VERDICT: changes 时至少一条 must；每条 must 都要写 repro。意见本身不变，按格式重新收尾。";

// 真实环境用 io.spawnAsync（几块审查可以同时跑）；测试注入的 io 没有它时退回同步的 io.spawn。
const spawnReviewer = (io, command, args, options) => (io.spawnAsync ? io.spawnAsync(command, args, options) : Promise.resolve(io.spawn(command, args, options)));

// 调一款命令行，格式不对或调用失败时同一款再调一次；返回 { cli, parsed, text } 或 { cli, failed: "cli-failed" | "format", errors }。
// 格式不对里含超长（too-long）：重问时附上上限。
async function invokeReviewer(io, cli, prompt, cwd, resultPath, parser = parseReviewerOutput) {
  const timeoutMs = Math.max(1, Number(io.env.REVIEW_TIMEOUT_MINUTES ?? 30) || 30) * 60000;
  const call = buildCommand(io, cli, [...CLI_ARGS[cli]]);
  let failed = "cli-failed";
  let errors = [];
  let hint = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const text = hint ? prompt + "\n" + hint + "\n" : prompt;
    const result = await spawnReviewer(io, call.command, call.args, { cwd, input: text, timeoutMs, windowsVerbatimArguments: call.windowsVerbatimArguments });
    if (result.status !== 0 || result.signal || result.error) {
      failed = "cli-failed";
      hint = "";
      continue;
    }
    writeFileSync(resultPath, result.stdout);
    const parsed = parser(result.stdout);
    if (parsed.errors.length === 0) return { cli, parsed, text: result.stdout };
    failed = "format";
    errors = parsed.errors;
    hint = parsed.errors.includes("too-long") ? TOO_LONG_HINT
      : parsed.errors.some((code) => code === "verdict-findings" || code === "missing-repro") ? VERDICT_HINT
        : `上一次的回复没有按格式收尾（${parsed.errors.join("、")}），只按最后的格式收尾。`;
  }
  return { cli, failed, errors };
}

// ───────── 回执 ─────────

const FINDING_FIELDS = Object.freeze(["id", "kind", "severity", "risk", "path", "summary", "repro", "gate"]);

// 审查者给的意见只留八个已知字段，处置按种类定：must 为 open，suggest 为 deferred。
function normalizeFindings(list) {
  return list.map((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    const out = {};
    for (const key of FINDING_FIELDS) if (Object.hasOwn(item, key)) out[key] = item[key];
    out.disposition = out.kind === "must" ? "open" : "deferred";
    return out;
  });
}

// 本任务之前的轮次里处置为 deferred、本轮没有重新提出（path 与 summary 都相同算重提）的建议项一并带入，id 改为 R<原轮次>-<原 id>。
export function carriedSuggestions(prior, fresh) {
  const seen = new Set(fresh.filter((item) => item && typeof item === "object").map((item) => item.path + "\0" + item.summary));
  const out = [];
  for (const { round, receipt } of prior) {
    for (const item of receipt.findings ?? []) {
      if (item?.disposition !== "deferred" || item.kind !== "suggest") continue;
      const key = item.path + "\0" + item.summary;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...item, id: /^R[1-9][0-9]*-/.test(item.id) ? item.id : `R${round}-${item.id}` });
    }
  }
  return out;
}

const receiptChars = (receipt) => Buffer.from(JSON.stringify(receipt), "utf8").toString("base64url").length;
const payloadSize = (receipt, pr) => JSON.stringify({ pr: String(pr ?? 0), nonce: "0".repeat(16), receipt: Buffer.from(JSON.stringify(receipt), "utf8").toString("base64url") }).length;

// 超长时先丢带入的建议项（最旧的先丢），再丢本轮的建议项（P3 先丢），每丢一项 truncated 加一；must 一项不丢。仍超长返回 null。
// 两道上限都要过：整个触发载荷不超过 MAX_PAYLOAD；编码后的回执不超过签发侧的 MAX_RECEIPT_CHARS（review-record.mjs，签发时按它拒收）。
// dropMusts（分块审查合成的回执）：建议项丢完仍超长、结论又不是 approve 时，再从最后往前丢必修项（P3 先丢），changes 至少留一条。
// 丢掉的必修项不进签发记录，但全部写在 latest.md 和 chunks.json 里，照样要修；结论不受影响（changes 仍是 changes）。
export function fitReceipt(receipt, pr, { dropMusts = false } = {}) {
  const next = { ...receipt, findings: [...receipt.findings] };
  const lastIndex = (test) => {
    for (let i = next.findings.length - 1; i >= 0; i -= 1) if (test(next.findings[i])) return i;
    return -1;
  };
  const droppable = () => {
    const carried = next.findings.findIndex((item) => item?.kind === "suggest" && /^R[1-9][0-9]*-/.test(String(item.id)));
    if (carried >= 0) return carried;
    for (const severity of ["P3", "P2", "P1"]) {
      const at = next.findings.findIndex((item) => item?.kind === "suggest" && item.severity === severity);
      if (at >= 0) return at;
    }
    if (!dropMusts || next.verdict === "approve") return -1;
    const open = next.findings.filter((item) => item?.kind === "must" && item.disposition === "open").length;
    if (next.verdict === "changes" && open <= 1) return -1;
    for (const severity of ["P3", "P2", "P1"]) {
      const at = lastIndex((item) => item?.kind === "must" && item.disposition === "open" && item.severity === severity);
      if (at >= 0) return at;
    }
    return -1;
  };
  while (next.findings.length > MAX_FINDINGS || payloadSize(next, pr) > MAX_PAYLOAD || receiptChars(next) > MAX_RECEIPT_CHARS) {
    const at = droppable();
    if (at < 0) return null;
    next.findings.splice(at, 1);
    next.truncated += 1;
  }
  return next;
}

function validationContext(target) {
  if (target.mode === "local") {
    return { mode: "local", local: { head: target.headSha, branch: "stage-0", mainSha: target.baseSha }, changes: target.changes, strictCtx: target.strictCtx, tier: target.tier, executor: target.executor };
  }
  return {
    mode: "pr", inputPr: target.pr, pr: { number: target.pr, headSha: target.headSha, baseRef: target.baseRef, headRef: target.headRef, sameRepo: true, state: "open" },
    changes: target.changes, strictCtx: target.strictCtx, tier: target.tier, executor: target.executor, deliveryBranch: target.deliveryBranch,
    actor: "precheck", maintainer: "precheck", machine: "precheck",
  };
}

function sessionOf(io, flags, task) {
  const candidates = [flags["author-session"], io.env.CEZ_RUN_ID, "local-" + task];
  return candidates.find((value) => typeof value === "string" && SESSION.test(value)) ?? "local-task";
}

// ───────── 提交给签发工作流并核对 ─────────

// 触发签发工作流。签发只认维护者或机器账号触发（review-record.mjs V4）：云端服务器上 agent 自己的登录是开发令牌，所以装了可信入口
// （/usr/local/bin/cezar-trust，手册 D3 第 1 步）、而且入口给这个仓库存了机器账号令牌时，经 sudo 交给入口触发；没装（本地版、还没配的项目）就照旧用自己的登录。
// 入口和它的系统用户可以用 CEZAR_TRUST_ENTRY、CEZAR_TRUST_USER 换位置和名字。返回形状同 io.gh。
export function dispatchReceipt(io, payload, { manual = false } = {}) {
  const input = JSON.stringify(payload);
  // 手动回执只认维护者本人触发（review-record.mjs 的 manual-actor）：不经入口
  if (manual) return io.gh(["workflow", "run", "independent-review.yml", "--ref", "main", "--json"], { input });
  const entry = io.env.CEZAR_TRUST_ENTRY || "/usr/local/bin/cezar-trust";
  const user = io.env.CEZAR_TRUST_USER || "cezar-trust";
  if (io.platform !== "win32" && existsSync(entry)) {
    const named = io.env.GITHUB_REPOSITORY;
    const viewed = typeof named === "string" && /^[\w.-]+\/[\w.-]+$/.test(named) ? null : io.gh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
    const repo = viewed === null ? named : viewed.status === 0 && /^[\w.-]+\/[\w.-]+$/.test(String(viewed.stdout).trim()) ? String(viewed.stdout).trim() : null;
    // 入口回答"这个仓库没存令牌"（退出 3）才用自己的登录；sudo 要密码、入口坏了这类别的错直接停下说清楚，不悄悄换成会被签发拒收的开发令牌。
    if (repo) {
      const has = io.spawn("sudo", ["-n", "-u", user, entry, "has", repo], { timeoutMs: 30000 });
      if (has.status === 0) return io.spawn("sudo", ["-n", "-u", user, entry, "dispatch-review", repo], { input, timeoutMs: 120000 });
      if (has.status !== 3) {
        throw new Stop(21, "trust-entry", "可信入口 " + entry + " 用不了（" + (String(has.stderr || has.error || "退出 " + has.status).trim().slice(0, 160)) +
          "）：按手册 D3 第 1 步\"可信入口怎么装\"核对 sudo 规则，或者运行 sudo -n -u " + user + " " + entry + " check " + repo);
      }
    }
  }
  return io.gh(["workflow", "run", "independent-review.yml", "--ref", "main", "--json"], { input });
}

// arbitration 为真时提交的是仲裁记录：运行结论应是 success；它不写 independent-review 状态，所以不核对头提交上的最新状态（逐条裁决的状态由调用方核对）。
async function dispatchAndVerify(io, { receipt, pr, dir, tag = "", exempt = false, arbitration = false }) {
  const file = join(dir, `dispatch${tag}.json`);
  let record = readJson(file);
  const fresh = record && typeof record.dispatchedAt === "string" && io.now().getTime() - Date.parse(record.dispatchedAt) < DISPATCH_FRESH_MS && typeof record.nonce === "string";
  if (!fresh) {
    const nonce = io.randomHex(16);
    const payload = { pr: String(pr), nonce, receipt: Buffer.from(JSON.stringify(receipt), "utf8").toString("base64url") };
    const result = dispatchReceipt(io, payload, { manual: receipt?.reviewerTool === "manual" });
    if (result.status !== 0) throw new Stop(21, "dispatch-failed", "触发 independent-review 失败：" + String(result.stderr).trim().slice(0, 200));
    record = { nonce, dispatchedAt: nowIso(io) };
    writeJson(file, record);
  }
  const since = Date.parse(record.dispatchedAt) - 60000;
  const started = io.now().getTime();
  let found = null;
  for (;;) {
    const listed = io.gh(["run", "list", "--workflow", "independent-review.yml", "--event", "workflow_dispatch", "--branch", "main", "--json", "databaseId,displayTitle,status,conclusion,createdAt", "--limit", "100"]);
    let rows = [];
    try {
      rows = JSON.parse(listed.stdout);
    } catch {
      rows = [];
    }
    found = rows.find((row) => Date.parse(row.createdAt) >= since && row.displayTitle === "independent review " + record.nonce && row.status === "completed") ?? null;
    if (found || io.now().getTime() - started > RUN_WAIT_MS) break;
    await io.sleep(POLL_MS);
  }
  if (!found) throw new Stop(21, "run-not-found", "15 分钟内没有等到 independent-review 的运行结束");
  const link = `运行 ${found.databaseId}`;
  if (found.conclusion === "cancelled") throw new Stop(21, "run-cancelled", link + " 被取消");
  const status = exempt || arbitration ? { state: "success" } : statusOf(receipt);
  const expected = status.state === "success" ? "success" : "failure";
  if (found.conclusion !== expected) throw new Stop(21, "run-mismatch", `${link} 的结论是 ${found.conclusion}，回执应得 ${expected}`);
  if (arbitration) return found.databaseId;
  const latest = readLatestStatus(receipt.headSha, io);
  const targetId = /\/actions\/runs\/([1-9][0-9]*)$/.exec(String(latest?.target_url ?? ""))?.[1];
  if (!latest || Number(targetId) !== found.databaseId) throw new Stop(21, "superseded", `头提交上最新的 independent-review 状态不是 ${link} 给的（可能被后一轮覆盖）`);
  if (latest.state !== status.state || (exempt && latest.description !== "exempt " + receipt.kind)) throw new Stop(21, "status-mismatch", `${link} 给出的状态与回执不符`);
  if (!exempt && receipt.verdict === "approve") {
    const signed = readReviewRecord({ pr, sha: receipt.headSha, artifact: "review" }, io);
    if (!signed.ok || signed.data?.verdict !== "approve") throw new Stop(21, "artifact-mismatch", `${link} 没有产出可读的 review-<头> 产物`);
  }
  return found.databaseId;
}

// ───────── review ─────────

function exitCodeOf(verdict, escalate) {
  return verdict === "approve" ? 0 : verdict === "human" ? 11 : escalate ? 12 : 10;
}

function writeLatest(io, task, lines) {
  mkdirSync(taskDir(io, task), { recursive: true });
  writeFileSync(join(taskDir(io, task), "latest.md"), lines.join("\n") + "\n");
}

function newRound(io, task) {
  const round = (roundNumbers(io, task).at(-1) ?? 0) + 1;
  const dir = roundDir(io, task, round);
  mkdirSync(dir, { recursive: true });
  return { round, dir };
}

// 已有结论：receipt 产物签发过 approve，且按当前档位与改动重跑 validateReceipt 仍合规。
function alreadySigned(io, target) {
  try {
    const record = readReviewRecord({ pr: target.pr, sha: target.headSha, artifact: "receipt" }, io);
    if (!record.ok || record.data === null || record.data.verdict !== "approve") return false;
    return validateReceipt(originalReceipt(record.data), { ...validationContext(target) }).ok;
  } catch {
    return false;
  }
}

// 材料、提示词与清单（review 与 prepare-manual 共用），返回 { round, dir, prompt }。
function prepareRound(io, target, author, extra = {}) {
  const { round, dir } = newRound(io, target.task);
  writeFileSync(join(dir, "materials.md"), buildMaterials(io, target, dir));
  const prompt = buildPrompt(io, target, { dir, dismissedSection: extra.dismissedSection ?? "", round });
  writeFileSync(join(dir, "prompt.md"), prompt);
  writeJson(join(dir, "manifest.json"), {
    repo: io.env.GITHUB_REPOSITORY ?? null, pr: target.pr, headSha: target.headSha, baseRef: target.baseRef, baseSha: target.baseSha, diffBase: target.diffBase, kind: target.kind,
    checklist: target.checklist, round, authorFamily: author.family, authorSource: author.source, task: target.task, promptSha256: sha256(prompt), createdAt: nowIso(io),
  });
  return { round, dir, prompt };
}

function buildReceipt(io, target, { round, author, reviewer, parsed, prior, flags, dismissed = [] }) {
  const fresh = normalizeFindings(parsed.findings);
  const carried = carriedSuggestions(prior, fresh);
  const receipt = {
    schema: 1, pr: target.pr, headSha: target.headSha, baseRef: target.baseRef, baseSha: target.baseSha, diffBase: target.diffBase, kind: target.kind,
    authorFamily: author.family, authorSource: author.source, authorSession: sessionOf(io, flags, target.task),
    reviewerFamily: reviewer.family, reviewerSession: reviewer.session, reviewerTool: reviewer.tool,
    checklist: target.checklist, round, verdict: parsed.verdict, findings: [...fresh, ...carriedDismissed(dismissed, fresh), ...carried], closesDebt: parsed.closes, truncated: 0, createdAt: nowIso(io),
  };
  return receipt;
}

// 不分块时：更严清单或地基，之前在两个不同的被审提交上都给过 changes，这一轮仍是 changes → 升级（退出 12）。
// 地基不论清单轻重都这样算：地基的审查修复不占失败次数（foundation.md 第 6 步），审查这一侧的上限就是这一条。
function escalates(prior, receipt) {
  if (receipt.verdict !== "changes" || (receipt.checklist !== "strict" && receipt.kind !== "foundation")) return false;
  const heads = new Set(prior.filter(({ receipt: item }) => item.verdict === "changes").map(({ receipt: item }) => item.headSha));
  return heads.size >= 2;
}

// 打印每条意见的一行摘要供人读。
function summaryLines(receipt, extra = []) {
  const musts = receipt.findings.filter((item) => item.kind === "must");
  return [
    `# 审查结果（任务第 ${receipt.round} 轮）`, `被审提交：${receipt.headSha}`, `清单：${receipt.checklist}；结论：${receipt.verdict}；审查者：${receipt.reviewerTool}（${receipt.reviewerFamily}）`,
    ...musts.map((item) => `- [${item.disposition}] ${item.id} ${item.severity} ${item.path}：${item.summary}（repro：${item.repro}）`), ...extra,
  ];
}

// 升级判定、提交与核对、写 latest.md、按结论退出（review 与续跑共用）。这一轮是分块审查时（dir 里有 chunks.json），升级按块算，latest.md 写每块一行和全部必修项。
// 同一类问题第二次出现（本轮的必修类别在前几轮也有）：修之前先按类别把整个板块扫一遍，而不是只改这几处。
export function sweepLines(categories) {
  if (!categories?.length) return [];
  return ["", "## 同类问题第二次出现：先按类别把整个板块扫一遍（" + categories.join("、") + "）",
    "不要只改上面这几处：按这些类别把本板块可写路径里的每个入口都查一遍（列出检查过的文件和函数，写进决策文件的\"同类扫查\"一节），一次修完。之后的审查只收新出现的 P1。"];
}

async function finishReview(io, target, { receipt, dir, prior }) {
  const chunks = readJson(join(dir, "chunks.json"));
  const outcome = chunks ? chunkOutcome(prior, chunks.chunks, receipt) : null;
  const escalate = outcome ? outcome.escalate : escalates(prior, receipt);
  const sweep = !chunks && receipt.verdict === "changes" ? readJson(join(dir, "sweep.json"))?.categories ?? [] : [];
  if (target.mode === "pr") {
    const runId = await dispatchAndVerify(io, { receipt, pr: target.pr, dir });
    writeJson(join(dir, "signed.json"), { runId, at: nowIso(io) });
  }
  writeLatest(io, target.task, outcome ? chunkSummaryLines(receipt, chunks, outcome.notes)
    : summaryLines(receipt, [...sweepLines(sweep), ...(escalate ? ["之前在两个不同的被审提交上都给过 changes，这一轮仍是 changes：修了两轮还没过，升级（退出 12）。"] : [])]));
  say(io, "VERDICT: " + receipt.verdict);
  return exitCodeOf(receipt.verdict, escalate);
}

// 上一次在提交或等签发的途中中断（有这个提交的回执和 dispatch.json、没有 signed.json）：接着提交与核对，不重新审查。
function resumableRound(io, target, prior) {
  const last = prior.at(-1);
  if (!last || last.receipt.headSha !== target.headSha || last.receipt.pr !== target.pr) return null;
  if (!existsSync(join(last.dir, "dispatch.json")) || existsSync(join(last.dir, "signed.json"))) return null;
  return last;
}

async function reviewCommand(io, parsed) {
  const { pr, local, flags } = parsed;
  const target = gatherTarget(io, { pr, local, detached: flags.detached });
  try {
    if (target.mode === "pr" && !target.required) {
      say(io, "review not-required " + (target.kind ?? "unknown"));
      return 0;
    }
    prepareWorktree(io, target);
    if (target.mode === "pr" && alreadySigned(io, target)) {
      say(io, "review ok (already signed)");
      return 0;
    }
    const prior = priorRounds(io, target.task, target.headSha);
    const again = target.mode === "pr" ? resumableRound(io, target, prior) : null;
    if (again) return await finishReview(io, target, { receipt: again.receipt, dir: again.dir, prior: prior.filter((item) => item.round !== again.round) });
    const author = resolveAuthor(io, { flagAuthor: flags.author, body: target.body, local: target.mode === "local", detached: flags.detached });
    const dismissed = dismissedEntries(io, target.task, target.headSha, { pr: target.mode === "pr" ? target.pr : null });
    const previous = lastChunkRecord(prior);
    const plan = planChunks({ changes: target.changes, isGenerated: generatedMatcher(tryGit(io, ["show", target.headSha + ":.gitattributes"])), previous });
    if (plan) return await chunkedReview(io, target, { plan, previous, prior, author, dismissed, flags });
    const prepared = prepareRound(io, target, author, { dismissedSection: dismissedSection(dismissed) });
    const candidates = chooseCandidates(io, target, author.family, flags.cli ?? "auto");
    let receipt = null;
    let failure = "cli-failed";
    let failureErrors = [];
    for (const cli of candidates) {
      const attempt = await invokeReviewer(io, cli, prepared.prompt, target.cwd, join(prepared.dir, "result.md"));
      if (attempt.failed) {
        failure = attempt.failed;
        failureErrors = attempt.errors ?? [];
        continue;
      }
      const reviewer = { family: CLI_FAMILY[cli], tool: cli + "-cli", session: `${cli}-${io.randomHex(12)}` };
      const fitted = fitReceipt(buildReceipt(io, target, { round: prepared.round, author, reviewer, parsed: attempt.parsed, prior, flags, dismissed }), target.pr);
      if (!fitted) throw new Stop(20, "too-large", `回执超过签发上限（编码后 ${MAX_RECEIPT_CHARS} 字），丢掉所有建议项后仍然放不下`);
      const verdict = validateReceipt(fitted, validationContext(target));
      if (!verdict.ok) throw new Stop(20, "invalid", verdict.errors.join("、") + "（审查者的回复原文在 " + join(prepared.dir, "result.md") + "）");
      receipt = fitted;
      if (target.kind === "module" && target.checklist !== "strict") {
        const current = mustCategories(attempt.parsed.findings);
        writeJson(join(prepared.dir, "categories.json"), { musts: current });
        const repeated = repeatedCategories(current, earlierRounds(io, target.task, prepared.round, target.headSha).categories);
        if (repeated.length && fitted.verdict === "changes") writeJson(join(prepared.dir, "sweep.json"), { round: prepared.round, categories: repeated });
      }
      break;
    }
    if (!receipt) {
      const why = failureErrors.length ? "（" + failureErrors.join("、") + "；回复原文在 " + join(prepared.dir, "result.md") + "）" : "";
      throw new Stop(20, failure, (failure === "format" ? "审查者两次都没有按格式收尾" : "审查命令行调用失败") + why);
    }
    writeJson(join(prepared.dir, "receipt.json"), receipt);
    return await finishReview(io, target, { receipt, dir: prepared.dir, prior });
  } finally {
    target.cleanup();
  }
}

// ───────── submit-local / prepare-manual / submit-manual / exempt ─────────

async function submitLocalCommand(io, parsed) {
  const pr = ghPr(io, parsed.pr);
  const dirTask = taskDir(io, "stage-0");
  let chosen = null;
  for (const round of roundNumbers(io, "stage-0").reverse()) {
    const receipt = readJson(join(roundDir(io, "stage-0", round), "receipt.json"));
    if (receipt?.verdict === "approve") {
      chosen = { round, receipt };
      break;
    }
  }
  if (!chosen) throw new Stop(20, "no-approval", "local/review/stage-0/ 里没有结论为 approve 的回执");
  if (pr.headRefName !== "stage-0" || pr.baseRefName !== "main" || pr.headRefOid !== chosen.receipt.headSha) throw new Stop(20, "stale-head", "PR 头不是回执审过的 stage-0 提交（或目标不是 main）");
  const receipt = { ...chosen.receipt, pr: parsed.pr };
  const target = gatherTarget(io, { pr: parsed.pr, local: false, detached: false });
  if (!target.required) throw new Stop(20, "invalid", "kind");
  const verdict = validateReceipt(receipt, validationContext(target));
  if (!verdict.ok) throw new Stop(20, "invalid", verdict.errors.join("、"));
  const dir = roundDir(io, "stage-0", chosen.round);
  writeJson(join(dir, "receipt-pr.json"), receipt);
  await dispatchAndVerify(io, { receipt, pr: parsed.pr, dir, tag: "-pr" });
  void dirTask;
  say(io, "VERDICT: " + receipt.verdict);
  return 0;
}

async function prepareManualCommand(io, parsed) {
  const { flags } = parsed;
  const target = gatherTarget(io, { pr: parsed.pr, local: false, detached: false });
  if (!target.required) {
    say(io, "review not-required " + (target.kind ?? "unknown"));
    return 0;
  }
  const author = resolveAuthor(io, { flagAuthor: flags.author, body: target.body, local: false, detached: true });
  const prepared = prepareRound(io, target, author);
  say(io, "提示词：" + join(prepared.dir, "prompt.md"));
  say(io, `提交命令（审查完把回复存成文件后由你自己运行）：node .ai/bin/review-run.mjs submit-manual --manifest ${join(prepared.dir, "manifest.json")} --result <你保存回复的文件> --reviewer-family <审查者的家族>`);
  return 0;
}

async function submitManualCommand(io, parsed) {
  const { flags } = parsed;
  const manifest = readJson(resolve(io.root, flags.manifest));
  if (!manifest || !Number.isSafeInteger(manifest.pr) || !SHA40.test(String(manifest.headSha))) throw new Stop(20, "manifest", "清单读不出来或字段不合规");
  const manifestDir = dirname(resolve(io.root, flags.manifest));
  const promptFile = join(manifestDir, "prompt.md");
  if (!existsSync(promptFile) || sha256(readFileSync(promptFile, "utf8")) !== manifest.promptSha256) throw new Stop(20, "manifest", "清单旁的 prompt.md 与清单记的摘要不符");
  const target = gatherTarget(io, { pr: manifest.pr, local: false, detached: false });
  if (target.headSha !== manifest.headSha || target.baseRef !== manifest.baseRef) throw new Stop(20, "stale-head", "PR 当前头或目标与清单不同，请重新 prepare-manual");
  if (!target.required) throw new Stop(20, "invalid", "kind");
  if (manifest.kind !== "module" || manifest.checklist === "strict") {
    if (!io.isTTY.stdin || !io.isTTY.stdout) throw new Stop(2, "usage", "这一类 PR 的手动回执要在终端里运行，并输入被审提交号的前 7 位");
    const typed = await io.ask(`输入被审提交号的前 7 位（${manifest.headSha.slice(0, 7)}）确认你审的就是它：`);
    if (typed !== manifest.headSha.slice(0, 7)) throw new Stop(2, "usage", "输入的提交号前 7 位不符");
  }
  const resultText = readFileSync(resolve(io.root, flags.result), "utf8");
  const answer = parseReviewerOutput(resultText);
  if (answer.errors.length > 0) throw new Stop(20, "format", "回复没有按格式收尾：" + answer.errors.join("、"));
  const prior = priorRounds(io, target.task, target.headSha);
  const reviewer = { family: flags["reviewer-family"], tool: "manual", session: `manual-${io.randomHex(12)}` };
  const author = { family: manifest.authorFamily, source: manifest.authorSource };
  const built = buildReceipt(io, { ...target, baseSha: manifest.baseSha, diffBase: manifest.diffBase, checklist: manifest.checklist }, { round: manifest.round, author, reviewer, parsed: answer, prior, flags });
  const receipt = fitReceipt(built, target.pr);
  if (!receipt) throw new Stop(20, "too-large", "回执超长");
  // 手动回执只接受维护者账号提交：本地预校验按"提交者就是你自己"跳过 V4，真正的核对在工作流里。
  const verdict = validateReceipt(receipt, validationContext({ ...target, checklist: manifest.checklist }));
  if (!verdict.ok) throw new Stop(20, "invalid", verdict.errors.join("、"));
  writeJson(join(manifestDir, "receipt.json"), receipt);
  const escalate = escalates(prior, receipt);
  await dispatchAndVerify(io, { receipt, pr: target.pr, dir: manifestDir });
  writeLatest(io, target.task, summaryLines(receipt));
  say(io, "VERDICT: " + receipt.verdict);
  return exitCodeOf(receipt.verdict, escalate);
}

async function exemptCommand(io, parsed) {
  const pr = ghPr(io, parsed.pr);
  const tier = tierOrNull(io);
  const deliveryBranch = deliveryBranchFor(tier);
  const kind = kindOf({ baseRef: pr.baseRefName, headRef: pr.headRefName, deliveryBranch });
  if (kind !== "report" && kind !== "approval") throw new Stop(2, "usage", "exempt 只用于 report、approval 两类");
  const receipt = { schema: 1, pr: parsed.pr, headSha: pr.headRefOid, baseRef: pr.baseRefName, kind, verdict: "exempt", createdAt: nowIso(io) };
  const changes = listChanges(io, parsed.pr);
  const verdict = validateExempt(receipt, {
    mode: "pr", inputPr: parsed.pr, pr: { number: parsed.pr, headSha: pr.headRefOid, baseRef: pr.baseRefName, headRef: pr.headRefName, sameRepo: true, state: "open" },
    changes, tier, deliveryBranch, actor: "precheck", maintainer: "precheck", machine: "precheck",
  });
  if (!verdict.ok) throw new Stop(20, "invalid", verdict.errors.join("、"));
  const { dir } = newRound(io, taskOf(pr.headRefName));
  writeJson(join(dir, "receipt-exempt.json"), receipt);
  await dispatchAndVerify(io, { receipt, pr: parsed.pr, dir, tag: "-exempt", exempt: true });
  say(io, "review exempt " + kind);
  return 0;
}

// ───────── 复现与仲裁（M6B 2.20） ─────────

const REPRO_LIMIT = 5;
const REPRO_TIMEOUT_MS = 10 * 60 * 1000;
// 含这些字符的 repro 一律不运行：shell 元字符、反斜线、换行；% 与 ^ 在 Windows 的 cmd.exe 里也会被展开，一并拒绝。
const SHELL_CHARS = /[;|&$`<>(){}\\%^\r\n]/;
const REPRO_ENV_KEEP = Object.freeze(["PATH", "HOME", "USERPROFILE", "SystemRoot", "COREPACK_HOME", "PNPM_HOME"]);
const NO_MATCH = /No test files found|No test found in suite|no tests to run|No tests found/i;
const FAILED_MARK = /\bFAIL\s|Test Files\s.*\bfailed\b|# fail [1-9]|error TS\d+|\b[1-9][0-9]* problems?\b/;

// 按空白切分，双引号里的空格不切；引号没配对返回 null。
function tokenize(text) {
  const out = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const char of text) {
    if (char === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && /\s/.test(char)) {
      if (started) out.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (quoted) return null;
  if (started) out.push(current);
  return out;
}

// 审查者给的 repro 只认八种形状（M6B-RD-5）：返回 { ok: true, command, args } 或 { ok: false, reason: "shell" | "not-allowed" }。
// tracked 是被审提交里已跟踪的文件路径集合；路径必须在里面、不以 - 开头、不含 ..；-t 后面的用例名不以 - 开头。
export function reproShape(text, tracked) {
  if (typeof text !== "string" || text.trim() === "") return { ok: false, reason: "not-allowed" };
  if (SHELL_CHARS.test(text)) return { ok: false, reason: "shell" };
  const tokens = tokenize(text.trim());
  if (tokens === null || tokens.length === 0) return { ok: false, reason: "not-allowed" };
  if (tokens[0] === "corepack") tokens.shift();
  const fileOk = (path) => typeof path === "string" && tracked.has(path) && !path.startsWith("-") && !path.split("/").includes("..");
  const nameOk = (rest) => rest.length === 0 || (rest.length === 2 && rest[0] === "-t" && rest[1] !== "" && !rest[1].startsWith("-"));
  const pnpm = (args) => ({ ok: true, command: "corepack", args: ["pnpm", ...args] });
  const [a, b, c, d, ...tail] = tokens;
  if (a === "pnpm" && b === "vitest" && c === "run" && fileOk(d) && nameOk(tail)) return pnpm(["vitest", "run", d, ...tail]);
  if (a === "pnpm" && b === "exec" && c === "vitest" && d === "run" && fileOk(tail[0]) && nameOk(tail.slice(1))) return pnpm(["exec", "vitest", "run", tail[0], ...tail.slice(1)]);
  if (a === "pnpm" && b === "test" && c === "--" && fileOk(d) && nameOk(tail)) return pnpm(["test", "--", d, ...tail]);
  if (a === "pnpm" && b === "test" && fileOk(c) && tokens.length === 3) return pnpm(["test", c]);
  if (a === "pnpm" && b === "typecheck" && tokens.length === 2) return pnpm(["typecheck"]);
  if (a === "pnpm" && b === "lint" && tokens.length === 2) return pnpm(["lint"]);
  if (a === "pnpm" && b === "exec" && c === "tsc" && d === "--noEmit" && tail.length === 0) return pnpm(["exec", "tsc", "--noEmit"]);
  if (a === "node" && b === "--test" && fileOk(c) && tokens.length === 3) return { ok: true, command: "node", args: ["--test", c] };
  return { ok: false, reason: "not-allowed" };
}

// 一次运行的结果：退出码 0 → not-reproduced；超时、起不来 → unverified；非 0 时看输出：没有匹配的测试 → no-match；有失败标记 → reproduced；其余 → env。
export function judgeRun({ status, signal, error, output }) {
  if (error || signal) return { result: "unverified", reason: signal ? "timeout" : "spawn" };
  if (status === 0) return { result: "not-reproduced", reason: "" };
  if (NO_MATCH.test(output)) return { result: "unverified", reason: "no-match" };
  if (FAILED_MARK.test(output)) return { result: "reproduced", reason: "" };
  return { result: "unverified", reason: "env" };
}

const cleanTail = (text) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").split(/\r?\n/).slice(-40).join("\n").slice(-6000);

// 本任务最新一轮（有 receipt.json 的最大轮次）；没有返回 null。
function latestRound(io, task) {
  for (const round of roundNumbers(io, task).reverse()) {
    const dir = roundDir(io, task, round);
    const receipt = readJson(join(dir, "receipt.json"));
    if (receipt) return { round, dir, receipt };
  }
  return null;
}

function reproTarget(io, parsed) {
  if (parsed.local) {
    const head = tryGit(io, ["rev-parse", "HEAD"])?.trim();
    if (!SHA40.test(String(head))) throw new Stop(2, "usage", "读不到 HEAD");
    return { task: "stage-0", head };
  }
  const pr = ghPr(io, parsed.pr);
  return { task: taskOf(pr.headRefName), head: pr.headRefOid };
}

function appendLatest(io, task, lines) {
  const file = join(taskDir(io, task), "latest.md");
  let existing = "";
  try {
    existing = readFileSync(file, "utf8").trimEnd() + "\n\n";
  } catch {
    existing = "";
  }
  mkdirSync(taskDir(io, task), { recursive: true });
  writeFileSync(file, existing + lines.join("\n") + "\n");
}

// repro：在被审提交的独立工作树里逐条运行必修项的 repro。退出码 0 = 至少一条复现了（进修复、计失败次数）；10 = 没有一条复现（交仲裁、不计次数）；2 = 没有可用的回执或提交已变；20 = 建不出工作树。
async function reproCommand(io, parsed) {
  const { task, head } = reproTarget(io, parsed);
  const latest = latestRound(io, task);
  if (!latest) throw new Stop(2, "usage", "local/review/" + task + "/ 里没有回执");
  if (latest.receipt.headSha !== head) throw new Stop(2, "usage", "被审提交已经变了，先重新审查");
  if (latest.receipt.verdict !== "changes") throw new Stop(2, "usage", "最新一轮的结论不是 changes，没有可复现的必修项");
  const musts = (latest.receipt.findings ?? []).filter((item) => item?.kind === "must" && item.disposition === "open");
  const tracked = new Set(io.git(["ls-tree", "-r", "--name-only", "-z", head]).split("\0").filter(Boolean));
  const results = musts.map((item, index) => {
    const base = { id: item.id, key: findingKey(item), repro: item.repro, result: "unverified", reason: "", exitCode: null, tail: "" };
    if (index >= REPRO_LIMIT) return { ...base, reason: "limit", shape: null };
    const shape = reproShape(item.repro, tracked);
    return shape.ok ? { ...base, shape } : { ...base, reason: shape.reason, shape: null };
  });
  const runnable = results.filter((item) => item.shape);
  if (runnable.length > 0) {
    const directory = join(latest.dir, "repro-wt");
    const temp = join(latest.dir, "repro-tmp");
    if (existsSync(directory)) tryGit(io, ["worktree", "remove", "--force", directory]);
    rmSync(directory, { recursive: true, force: true });
    rmSync(temp, { recursive: true, force: true });
    mkdirSync(temp, { recursive: true });
    try {
      io.git(["worktree", "add", "--detach", directory, head]);
    } catch {
      throw new Stop(20, "worktree-mismatch", "建不出被审提交的独立工作树");
    }
    try {
      // 子进程环境只留白名单，不带任何令牌、GH_*、GITHUB_*、数据库连接串。
      const env = {};
      for (const name of REPRO_ENV_KEEP) if (io.env[name] !== undefined) env[name] = io.env[name];
      Object.assign(env, { CI: "1", TMPDIR: temp, TEMP: temp, TMP: temp });
      const run = (command, args) => {
        const call = buildCommand(io, command, args);
        const done = io.spawn(call.command, call.args, { cwd: directory, env, timeoutMs: REPRO_TIMEOUT_MS, windowsVerbatimArguments: call.windowsVerbatimArguments });
        return { status: done.status, signal: done.signal, error: done.error, output: String(done.stdout ?? "") + String(done.stderr ?? "") };
      };
      const install = run("corepack", ["pnpm", "install", "--frozen-lockfile", "--offline"]);
      if (install.error || install.signal || install.status !== 0) {
        for (const item of runnable) Object.assign(item, { result: "unverified", reason: "install", tail: cleanTail(install.output) });
      } else {
        for (const item of runnable) {
          const done = run(item.shape.command, item.shape.args);
          Object.assign(item, judgeRun(done), { exitCode: done.status, tail: cleanTail(done.output) });
        }
      }
    } finally {
      tryGit(io, ["worktree", "remove", "--force", directory]);
      rmSync(directory, { recursive: true, force: true });
    }
  }
  const final = results.map(({ shape, ...rest }) => {
    void shape;
    return rest;
  });
  writeJson(join(latest.dir, "repro.json"), { headSha: head, round: latest.round, results: final });
  const reproduced = final.filter((item) => item.result === "reproduced").length;
  appendLatest(io, task, [
    `## 复现核对（第 ${latest.round} 轮）`, ...final.map((item) => `- ${item.id}：${item.result}${item.reason ? "（" + item.reason + "）" : ""}`),
    reproduced > 0 ? "至少一条复现了：进入修复，计一次失败。" : "没有一条复现：交 arbitrate 仲裁，不计失败次数。",
  ]);
  say(io, `repro: ${reproduced} reproduced, ${final.length - reproduced} not`);
  return reproduced > 0 ? 0 : 10;
}

// 仲裁者的回复：最后一个独占一行的 ARBITRATION 与其后第一个 END-ARBITRATION 之间是 JSON 数组，之后只允许一行 RULING: done；每条意见恰有一项。
export function parseArbitration(text, ids) {
  const failed = (errors) => ({ rulings: [], errors });
  if (typeof text !== "string") return failed(["no-block"]);
  const lines = text.split(/\r?\n/);
  let start = -1;
  for (let i = lines.length - 1; i >= 0 && start < 0; i -= 1) if (lines[i].trim() === "ARBITRATION") start = i;
  if (start < 0) return failed(["no-block"]);
  const end = lines.findIndex((line, index) => index > start && line.trim() === "END-ARBITRATION");
  if (end < 0) return failed(["no-block"]);
  const after = lines.slice(end + 1).filter((line) => line.trim() !== "");
  if (after.length !== 1 || after[0].trim() !== "RULING: done") return failed(["bad-ending"]);
  let list;
  try {
    list = JSON.parse(lines.slice(start + 1, end).join("\n"));
  } catch {
    return failed(["bad-json"]);
  }
  if (!Array.isArray(list)) return failed(["not-array"]);
  const seen = new Set();
  for (const item of list) {
    if (item === null || typeof item !== "object" || Array.isArray(item) || typeof item.id !== "string" || !ids.includes(item.id) || seen.has(item.id) ||
        !["uphold", "dismiss"].includes(item.ruling) || typeof item.reason !== "string") return failed(["bad-item"]);
    seen.add(item.id);
  }
  if (seen.size !== ids.length) return failed(["missing-item"]);
  return { rulings: list.map((item) => ({ id: item.id, ruling: item.ruling, reason: item.reason.slice(0, 300) })), errors: [] };
}

// arbitrate：对没有复现的意见另起一次独立只读调用仲裁。退出码 0 = 至少一条维持（进修复、不计失败次数）；10 = 全部驳回（同一提交重审）；11 = 这个任务已仲裁过两次；
// 20 = 调不通或格式不对；21 = 驳回要提交给签发工作流留证据（PR 模式），提交或核对失败。
// 选人：另一次新开的只读调用（会话号全新，不会是作者的会话，也不会是原审查者的会话）；家族上排除作者（V8 允许同家族的情形除外），原审查者的家族排在最后（只有它可用时才用，会话仍是新的）。
// 驳回（dismiss）在 PR 模式里不是写一份本地文件就算数：执行器把裁决组成仲裁记录（绑定仓库、PR、头提交、原回执摘要、意见键、仲裁者家族与会话）交给
// main 上的签发工作流核对并发 independent-review-arbitration 状态，状态都在才把驳回写进 dismissed.json（带 digest）；没有 PR 的地基本地提交没处签发，
// 条目标 scope: local，只用于提示词里的"已仲裁"一节，不会进回执。
async function arbitrateCommand(io, parsed) {
  const { task, head } = reproTarget(io, parsed);
  const latest = latestRound(io, task);
  const repro = latest ? readJson(join(latest.dir, "repro.json")) : null;
  if (!latest || !repro) throw new Stop(2, "usage", "没有这一轮的 repro.json，先运行 repro");
  if (repro.headSha !== head || latest.receipt.headSha !== head) throw new Stop(2, "usage", "被审提交已经变了，先重新审查");
  const disputed = repro.results.filter((item) => item.result !== "reproduced");
  if (disputed.length === 0) throw new Stop(2, "usage", "每一条都复现了，不需要仲裁");
  const prior = priorRounds(io, task, head);
  if (prior.filter((item) => existsSync(join(item.dir, "arbitration.json"))).length >= 2) {
    say(io, "arbitrate: 这个任务已经仲裁过两次");
    return 11;
  }
  const target = gatherTarget(io, { pr: parsed.pr, local: parsed.local, detached: true });
  try {
    prepareWorktree(io, target);
    target.checklist ??= latest.receipt.checklist;
    const candidates = chooseCandidates(io, target, parsed.flags.author ?? latest.receipt.authorFamily, parsed.flags.cli ?? "auto", latest.receipt.reviewerFamily);
    const byId = new Map(latest.receipt.findings.map((item) => [item.id, item]));
    const bodies = disputed.map((item) => ({ ...(byId.get(item.id) ?? { id: item.id }), result: item.result, reason: item.reason, tail: item.tail }));
    const subject = target.mode === "pr" ? `PR #${target.pr}，目标 \`${target.baseRef}\`` : "地基的本地提交（分支 stage-0，目标 `main`）";
    const prompt = [
      readPrompt(io, "review-arbitrate.md").trimEnd(),
      "## 待仲裁的意见\n\n```json\n" + JSON.stringify(bodies, null, 2) + "\n```",
      [`只审这个提交号：\`${head}\`（${subject}），只看它相对 \`${latest.receipt.diffBase}\` 的改动。`, "只审查，不改文件，不提交，不推送，不用 GitHub 写命令；不联网，需要的 GitHub 信息已放进材料。"].join("\n"),
    ].join("\n\n") + "\n";
    const ids = disputed.map((item) => item.id);
    let outcome = null;
    let failure = "cli-failed";
    for (const cli of candidates) {
      const attempt = await invokeReviewer(io, cli, prompt, target.cwd, join(latest.dir, "arbitration-result.md"), (text) => parseArbitration(text, ids));
      if (attempt.failed) {
        failure = attempt.failed;
        continue;
      }
      outcome = { cli, rulings: attempt.parsed.rulings };
      break;
    }
    if (!outcome) throw new Stop(20, failure, failure === "format" ? "仲裁者两次都没有按格式收尾" : "仲裁命令行调用失败");
    const family = CLI_FAMILY[outcome.cli];
    const session = `${outcome.cli}-${io.randomHex(12)}`;
    const rulings = outcome.rulings.map((item) => ({ ...item, key: disputed.find((entry) => entry.id === item.id).key }));
    writeJson(join(latest.dir, "arbitration.json"), { headSha: head, round: latest.round, family, session, rulings });
    const dropped = rulings.filter((entry) => entry.ruling === "dismiss");
    const signed = new Map();
    if (dropped.length > 0 && target.mode === "pr") {
      const original = latest.receipt;
      const record = {
        schema: 1, pr: target.pr, headSha: head, baseRef: target.baseRef, kind: target.kind, verdict: "arbitration", round: original.round, authorFamily: original.authorFamily,
        reviewerFamily: original.reviewerFamily, reviewerSession: original.reviewerSession, mustKeys: openMustKeys(original), family, session,
        rulings: rulings.map(({ key, ruling }) => ({ key, ruling })).sort((a, b) => (a.key < b.key ? -1 : 1)), createdAt: nowIso(io),
      };
      const pre = validateArbitration(record, { ...validationContext(target), originDescriptions: undefined });
      if (!pre.ok) throw new Stop(20, "invalid", "仲裁记录 " + pre.errors.join("、"));
      await dispatchAndVerify(io, { receipt: record, pr: target.pr, dir: latest.dir, tag: "-arb", arbitration: true });
      for (const item of arbitrationEntries(record)) {
        const recorded = (() => {
          try {
            return arbitrationRecorded(io, { pr: target.pr, headSha: head, key: item.key, round: original.round, family, digest: item.digest });
          } catch {
            return false;
          }
        })();
        if (!recorded) throw new Stop(21, "arbitration-not-recorded", `签发工作流没有为意见 ${item.key} 留下裁决状态`);
        signed.set(item.key, item.digest);
      }
    }
    const dismissedFile = join(taskDir(io, task), "dismissed.json");
    const dismissed = readJson(dismissedFile) ?? [];
    for (const item of dropped) {
      const source = byId.get(item.id) ?? {};
      dismissed.push({
        key: item.key, id: item.id, kind: source.kind, severity: source.severity, risk: source.risk, path: source.path, summary: source.summary, repro: source.repro, gate: source.gate,
        reason: item.reason, round: latest.round, headSha: head, family, session, scope: target.mode === "pr" ? "pr" : "local", ...(signed.has(item.key) ? { digest: signed.get(item.key) } : {}),
      });
    }
    if (dropped.length > 0) writeJson(dismissedFile, dismissed);
    const upheld = rulings.filter((item) => item.ruling === "uphold").length;
    appendLatest(io, task, [
      `## 仲裁（第 ${latest.round} 轮，${outcome.cli}）`, ...rulings.map((item) => `- ${item.id}：${item.ruling}（${item.reason}）`),
      upheld > 0 ? "至少一条维持：进入修复，不计失败次数。" : "全部驳回：同一提交重审，驳回的意见写进下一轮提示词的“已仲裁”一节。",
    ]);
    say(io, `arbitrate: ${upheld} upheld, ${rulings.length - upheld} dismissed`);
    return upheld > 0 ? 0 : 10;
  } finally {
    target.cleanup();
  }
}

// review 的两处补充：dismissed.json 里经得起核对的条目。
// 每条都要：文字与键对得上（findingKey 重算）、headSha 是当前被审提交的祖先（含相等）；PR 模式再要 scope 为 pr、带 digest，且签发工作流在 headSha 上确有这条裁决的状态
// （读不到当没有）；本地模式（没有 PR）要 scope 为 local，并与那一轮本地的 receipt.json（确有这条必修意见）、arbitration.json（确有这条 dismiss）互相对得上。
// 伪造的、改过文字的、别的 PR 的条目一律不进"已仲裁"一节，也不进回执。
export function dismissedEntries(io, task, head, { pr = null } = {}) {
  const entries = readJson(join(taskDir(io, task), "dismissed.json"));
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry) => {
    if (entry === null || typeof entry !== "object" || !SHA40.test(String(entry.headSha)) || !(entry.headSha === head || tryGit(io, ["merge-base", "--is-ancestor", entry.headSha, head]) !== null)) return false;
    if (typeof entry.path !== "string" || typeof entry.summary !== "string" || entry.key !== findingKey(entry) || !Number.isSafeInteger(entry.round) || !FAMILIES.includes(entry.family)) return false;
    if (pr !== null) {
      if (entry.scope !== "pr" || !/^[0-9a-f]{16}$/.test(String(entry.digest))) return false;
      try {
        return arbitrationRecorded(io, { pr, headSha: entry.headSha, key: entry.key, round: entry.round, family: entry.family, digest: entry.digest });
      } catch {
        return false;
      }
    }
    if (entry.scope !== "local") return false;
    const dir = roundDir(io, task, entry.round);
    const original = readJson(join(dir, "receipt.json"));
    const ruling = readJson(join(dir, "arbitration.json"));
    return original?.headSha === entry.headSha && ruling?.headSha === entry.headSha && ruling.rulings?.some((item) => item?.key === entry.key && item.ruling === "dismiss") === true &&
      (original.findings ?? []).some((item) => item?.kind === "must" && item.path === entry.path && item.summary === entry.summary);
  });
}

// 提示词里的"已仲裁"一节；没有条目返回空串。
function dismissedSection(entries) {
  if (entries.length === 0) return "";
  return "## 已仲裁（不要原样再提）\n\n以下意见已被独立仲裁驳回，不要原样再提，除非给出新的、能失败的 repro：\n" +
    entries.map((entry) => `- ${entry.id} ${entry.path}：${entry.summary}（驳回理由：${entry.reason}）`).join("\n") + "\n";
}

// 本轮审查者没有重新提出（key 相同算重提）的已仲裁意见，追加进 findings：处置 dismissed，带仲裁的轮次、家族、头提交与摘要（V12 核对，签发端再按状态核对）。
// 重新提出且给了新 repro 的，照常按 open 处理。只带 scope 为 pr 的条目（本地模式没有处签发，回执里不出现 dismissed）。
function carriedDismissed(entries, fresh) {
  const raised = new Set(fresh.filter((item) => item && typeof item === "object").map((item) => findingKey(item)));
  return entries.filter((entry) => entry.scope === "pr" && !raised.has(entry.key)).map((entry) => ({
    id: `R${entry.round}-${entry.id}`, kind: entry.kind, severity: entry.severity, risk: entry.risk, path: entry.path, summary: entry.summary, repro: entry.repro, gate: entry.gate,
    disposition: "dismissed", arbitration: { round: entry.round, family: entry.family, headSha: entry.headSha, digest: entry.digest },
  }));
}

// ───────── 分块审查（改动太大、一遍看不完时） ─────────
//
// 手写的改动（不算删掉的文件，也不算根目录 .gitattributes 里标 linguist-generated 的文件）超过 CHUNK_TRIGGER 个文件，就按目录分成
// 每块至多 CHUNK_MAX 个文件的几块，外加"块与块之间"一块，有生成的文件时再加"生成的数据"一块。每块由一次单独的只读调用审查，
// 几块同时跑（至多 REVIEW_PARALLEL 个，默认 3）；结论合成一份回执，格式不变，签发照旧。
// 这个任务一旦分过块，之后每轮都分块，块的划分沿用第一次的（新文件按目录归进原来的块，归不进的放进"后来新增的文件"）。
// 之后各轮：一块自上次审查以来没改、上次通过 → 沿用通过，不再审；改了、或上次没通过 → 复审，只看上次的必修项修好没有、这一块自上次以来的改动。
// 熔断按块算：同一块在三个不同的被审提交上都要求修改（修了两轮还没过），或分块审查已经修了 MAX_CHUNKED_FIX_ROUNDS 轮仍是 changes，退出 12。
// 每一轮的记录在 r<k>/chunks.json（每块的文件、这一轮怎么审的、结论、全部意见），每块的提示词和回复在 r<k>/chunks/<块>/；
// 审到一半停下（某块调用失败、额度用完）再原样运行时，同一个被审提交上已审完的块不再审。

export const CHUNK_TRIGGER = 60;
export const CHUNK_MAX = 40;
export const MAX_CHUNKED_FIX_ROUNDS = 5;
const DEFAULT_PARALLEL = 3;
const isOpenMust = (item) => item?.kind === "must" && item.disposition === "open";

// .gitattributes 的一个模式换成正则（gitignore 的写法：不含 / 的按文件名在任何一层匹配，含 / 的从仓库根算；* 不跨目录，** 跨目录）。
// 以 / 结尾的模式在 .gitattributes 里不匹配文件；带引号、以 ! 开头的不认：都返回 null。
export function attrPattern(pattern) {
  if (typeof pattern !== "string" || pattern === "" || pattern.endsWith("/") || pattern.startsWith('"') || pattern.startsWith("!")) return null;
  const anchored = pattern.includes("/");
  const text = pattern.startsWith("/") ? pattern.slice(1) : pattern;
  let source = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 2;
    } else if (text.startsWith("/**", i) && i + 3 === text.length) {
      source += "/.*";
      i += 2;
    } else if (text[i] === "*") {
      if (text[i + 1] === "*") {
        source += ".*";
        i += 1;
      } else source += "[^/]*";
    } else if (text[i] === "?") source += "[^/]";
    else if (text[i] === "[") {
      const end = text.indexOf("]", i + 2);
      if (end < 0) source += "\\[";
      else {
        const body = text.slice(i + 1, end).replace(/\\/g, "\\\\");
        source += "[" + (body.startsWith("!") ? "^" + body.slice(1) : body) + "]";
        i = end;
      }
    } else source += text[i].replace(/[.+^${}()|\\\]]/g, "\\$&");
  }
  return new RegExp("^" + (anchored ? "" : "(?:.*/)?") + source + "$");
}

// 按 .gitattributes 的原文给出"这个路径是不是生成的文件"：linguist-generated 或 =true 记为是，-linguist-generated、!linguist-generated、=false 记为不是，后写的行优先。
export function generatedMatcher(text) {
  const rules = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [pattern, ...attrs] = line.split(/\s+/);
    let value = null;
    for (const attr of attrs) {
      if (attr === "linguist-generated" || attr === "linguist-generated=true") value = true;
      else if (attr === "-linguist-generated" || attr === "!linguist-generated" || attr === "linguist-generated=false") value = false;
    }
    const regex = value === null ? null : attrPattern(pattern);
    if (regex) rules.push({ regex, value });
  }
  return (path) => {
    let out = false;
    for (const rule of rules) if (rule.regex.test(path)) out = rule.value;
    return out;
  };
}

// 按目录把文件分块：一个目录（连同子目录）不超过 max 个文件就整个放进一份；超过就按下一层拆，直接放在这一层的文件按 max 个一段；
// 然后按路径顺序把相邻的几份拼进同一块，每块不超过 max。返回 [{ prefixes, files }]，prefixes 是目录（以 / 结尾）或单个文件的路径。
export function splitChunks(files, max = CHUNK_MAX) {
  const units = [];
  const walk = (prefix, list) => {
    if (list.length <= max && prefix !== "") {
      units.push({ prefixes: [prefix], files: list });
      return;
    }
    const direct = [];
    const sub = new Map();
    for (const file of list) {
      const rest = file.slice(prefix.length);
      const at = rest.indexOf("/");
      if (at < 0) direct.push(file);
      else {
        const dir = prefix + rest.slice(0, at + 1);
        if (!sub.has(dir)) sub.set(dir, []);
        sub.get(dir).push(file);
      }
    }
    const entries = [...direct.map((file) => ({ key: file, file })), ...[...sub].map(([dir, items]) => ({ key: dir, dir, items }))].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    let run = [];
    const flush = () => {
      for (let i = 0; i < run.length; i += max) units.push({ prefixes: run.slice(i, i + max), files: run.slice(i, i + max) });
      run = [];
    };
    for (const entry of entries) {
      if (entry.file) run.push(entry.file);
      else {
        flush();
        walk(entry.dir, entry.items);
      }
    }
    flush();
  };
  walk("", [...new Set(files)].sort());
  const chunks = [];
  for (const unit of units) {
    const last = chunks.at(-1);
    if (last && last.files.length + unit.files.length <= max) {
      last.prefixes.push(...unit.prefixes);
      last.files.push(...unit.files);
    } else chunks.push({ prefixes: [...unit.prefixes], files: [...unit.files] });
  }
  return chunks;
}

// 块的名字：前三个目录（单个文件取它所在的目录），多的写"等 N 处"。
function chunkTitle(prefixes) {
  const shown = [...new Set(prefixes.map((path) => (path.endsWith("/") ? path : posix.dirname(path) === "." ? path : posix.dirname(path) + "/")))];
  return shown.slice(0, 3).join("、") + (shown.length > 3 ? ` 等 ${shown.length} 处` : "");
}

// 一个路径归哪一块：前缀最长的那一块（目录前缀要以它开头，文件前缀要完全相同）；都不是返回 null。
function chunkOfPath(defs, path) {
  let best = null;
  let length = -1;
  for (const def of defs) {
    for (const prefix of def.prefixes) {
      const hit = prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix;
      if (hit && prefix.length > length) {
        best = def.id;
        length = prefix.length;
      }
    }
  }
  return best;
}

// 块在意见编号和 latest.md 里的标签：C1、C2……，后来新增的文件 CX，生成的数据 G，块与块之间 S。
export const chunkTag = (id) => (id === "extra" ? "CX" : id === "gen" ? "G" : id === "seam" ? "S" : "C" + String(id).slice(1));

// 这一轮的分块；返回 null 表示不用分块。changes 是 [{ path, status }]（列不全为 null，不分块）；previous 是上一次分块审查的记录（沿用块的划分）。
// 每块：{ id, kind: "dir" | "gen" | "seam", title, prefixes, files（现有的文件）, touched（这次改动里归这一块的全部路径，含删掉的）}。
export function planChunks({ changes, isGenerated = () => false, previous = null }) {
  if (!Array.isArray(changes)) return null;
  const hand = changes.filter((change) => !isGenerated(change.path));
  const live = hand.filter((change) => change.status !== "D").map((change) => change.path);
  const generated = changes.filter((change) => isGenerated(change.path));
  const generatedLive = generated.filter((change) => change.status !== "D").map((change) => change.path).sort();
  if (!previous && live.length <= CHUNK_TRIGGER) return null;
  const defs = previous
    ? previous.chunks.filter((chunk) => chunk.kind === "dir" && chunk.id !== "extra").map(({ id, title, prefixes }) => ({ id, title, prefixes }))
    : splitChunks(live).map((chunk, index) => ({ id: "c" + (index + 1), title: chunkTitle(chunk.prefixes), prefixes: chunk.prefixes }));
  const byId = new Map(defs.map((def) => [def.id, { ...def, kind: "dir", files: [], touched: [] }]));
  const extra = { id: "extra", kind: "dir", title: "后来新增的文件", prefixes: [], files: [], touched: [] };
  for (const change of hand) {
    const id = chunkOfPath(defs, change.path);
    const chunk = id ? byId.get(id) : extra;
    chunk.touched.push(change.path);
    if (change.status !== "D") chunk.files.push(change.path);
  }
  const chunks = [...byId.values(), extra].filter((chunk) => chunk.files.length > 0).map((chunk) => ({ ...chunk, files: chunk.files.sort() }));
  if (generatedLive.length > 0) chunks.push({ id: "gen", kind: "gen", title: "生成的数据", prefixes: [], files: generatedLive, touched: generated.map((change) => change.path) });
  chunks.push({ id: "seam", kind: "seam", title: "块与块之间", prefixes: [], files: [], touched: changes.map((change) => change.path) });
  return { hand: live.length, generated: generatedLive.length, chunks };
}

// 上一次分块审查的记录：之前各轮里最近一个有 chunks.json 的。
function lastChunkRecord(prior) {
  for (const item of [...prior].reverse()) {
    const record = readJson(join(item.dir, "chunks.json"));
    if (record?.schema === 1 && Array.isArray(record.chunks)) return record;
  }
  return null;
}

// 这一块这一轮怎么审：full（第一次，从头审）、delta（复审）或 carried（自上次审查以来没改、上次通过，沿用）。
// 上次没通过、但它的必修项都已被仲裁驳回、文件也没改的，同样沿用（算通过）。changedSince(提交号) 给出那个提交以来改过的路径，读不出为 null（当作改过）。
export function decideChunk(chunk, previous, { changedSince, dismissedKeys = new Set() }) {
  const prev = previous?.chunks?.find((item) => item.id === chunk.id) ?? null;
  if (!prev || !SHA40.test(String(prev.reviewedHead))) return { mode: "full", since: null, prior: [], prev: null };
  const relevant = new Set([...chunk.touched, ...(Array.isArray(prev.files) ? prev.files : [])]);
  const moved = changedSince(prev.reviewedHead);
  const changed = moved === null || moved.some((path) => relevant.has(path));
  const prior = (Array.isArray(prev.findings) ? prev.findings : []).filter((item) => isOpenMust(item) && !dismissedKeys.has(findingKey(item)));
  if (!changed && (prev.verdict === "approve" || (prev.verdict === "changes" && prior.length === 0))) return { mode: "carried", since: prev.reviewedHead, prior: [], prev };
  return { mode: "delta", since: prev.reviewedHead, prior, prev };
}

// 分块审查的一块回复：格式同 parseReviewerOutput；另外结论要和意见对得上（approve 不能有 must，changes 至少一条 must，must 都有 repro），对不上按格式不对重问一次。
export function parseChunkOutput(text) {
  const parsed = parseReviewerOutput(text);
  if (parsed.errors.length > 0) return parsed;
  const musts = parsed.findings.filter((item) => item !== null && typeof item === "object" && item.kind === "must");
  const errors = [];
  if ((parsed.verdict === "approve" && musts.length > 0) || (parsed.verdict === "changes" && musts.length === 0)) errors.push("verdict-findings");
  if (musts.some((item) => typeof item.repro !== "string" || item.repro.trim() === "")) errors.push("missing-repro");
  return errors.length > 0 ? { verdict: null, findings: [], closes: [], errors } : parsed;
}

const INLINE_FILES = 60;
const fileList = (files, chunkDir) => (files.length <= INLINE_FILES ? files.map((path) => "- `" + path + "`").join("\n") : `清单在 \`${join(chunkDir, "chunk.md")}\`（共 ${files.length} 个）。`);

// 一块的提示词里附在格式说明之前的那一节。
function chunkSectionText(target, plan, chunk, decision, chunkDir) {
  const tag = chunkTag(chunk.id);
  const lines = [
    "## 分块审查：这一次只审其中一块", "",
    `这次改动有 ${plan.hand} 个手写文件${plan.generated > 0 ? `，另有 ${plan.generated} 个标成生成的文件` : ""}，一遍看不完，分成 ${plan.chunks.length} 块，每块由一次单独的审查负责：`,
    ...plan.chunks.map((item) => `- ${chunkTag(item.id)} ${item.title}${item.kind === "seam" ? "" : `（${item.files.length} 个文件）`}`), "",
  ];
  if (chunk.kind === "dir") {
    lines.push(`你负责 ${tag}「${chunk.title}」，这一块的文件：`, fileList(chunk.files, chunkDir), "",
      "需要时可以打开别的文件弄清上下文，但只报这一块文件里的问题（path 写这一块里的文件）；跨块的接口不一致，报在属于这一块的那一边。别的块、生成的数据、块与块之间的衔接另有审查，不用管。");
  } else if (chunk.kind === "gen") {
    lines.push(`你负责 ${tag}「生成的数据」：下面这些文件在 .gitattributes 里标成了生成的文件（linguist-generated），不逐行审：`, fileList(chunk.files, chunkDir), "",
      "找到生成它们的脚本，审生成规则：和对应的验收（金额、角色、边界、时区）对得上没有；抽查 3 到 5 个文件（锁定验收用到的优先），核对内容确实按规则生成。找不到生成脚本、或标成生成的文件里混进了手写内容，给 must。");
  } else {
    lines.push(`你负责 ${tag}「块与块之间」：其余各块只看自己的文件，块内部的问题不用报。你只看跨块的事：共享的接口、类型和数据契约在提供的一边和调用的一边是否一致；` +
      "接线表（docs/wiring.md，有的话）和实际实现是否对得上；全局配置、依赖、脚本和计划是否一致；docs/ 下的说明和实际改动是否一致。");
  }
  lines.push("");
  if (decision.mode === "full") {
    lines.push("这一块只由你审：把必修问题尽量列全，之后不会再有人从头看这一块。");
  } else {
    const range = chunk.kind === "seam" ? `\`git diff ${decision.since} ${target.headSha}\`` : `\`git diff ${decision.since} ${target.headSha} -- <上面这一块的文件>\``;
    lines.push(`这是复审：这一块在提交 \`${decision.since}\` 上审过。这次只看两件事：`,
      "1. 上次的必修项（下面列出）逐条核对修好没有；没修好的照原样再报，path 和 summary 一字不改。",
      `2. 这一块自上次以来的改动有没有带来新问题：${range}。`,
      "没改的部分上次已经完整审过，不要从头再看；那里的问题只有 P1、并且给得出在被审提交上会失败的 repro，才报。", "", "上次的必修项：",
      ...(decision.prior.length > 0 ? decision.prior.map((item) => `- ${item.id} ${item.severity} \`${item.path}\`：${item.summary}（repro：${item.repro}）`) : ["（没有）"]));
  }
  return lines.join("\n") + "\n";
}

// 上一次分块审查在审完之前停下（最后一轮有 chunk-plan.json、被审提交相同、还没有 receipt.json）：接着用那一轮，已审完的块不再审。
function openChunkRound(io, target) {
  const last = roundNumbers(io, target.task).at(-1);
  if (last !== undefined) {
    const dir = roundDir(io, target.task, last);
    const saved = readJson(join(dir, "chunk-plan.json"));
    if (saved?.headSha === target.headSha && !existsSync(join(dir, "receipt.json"))) return { round: last, dir, saved };
  }
  return { ...newRound(io, target.task), saved: null };
}

// 至多 limit 个同时跑，结果按 items 的顺序。
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

const parallelism = (io) => Math.min(8, Math.max(1, Math.floor(Number(io.env.REVIEW_PARALLEL ?? DEFAULT_PARALLEL)) || DEFAULT_PARALLEL));

// 按块的升级判定：{ escalate, notes }。records 是这一轮每块的记录（chunks.json 的 chunks）。
function chunkOutcome(prior, records, receipt) {
  const notes = [];
  if (receipt.verdict !== "changes") return { escalate: false, notes };
  for (const record of records) {
    if (record.verdict === "changes" && Array.isArray(record.changesHeads) && record.changesHeads.length >= 3) {
      notes.push(`${chunkTag(record.id)} ${record.title} 在三个不同的被审提交上都要求修改：修了两轮还没过，升级（退出 12）。`);
    }
  }
  const heads = new Set(prior.filter(({ dir, receipt: item }) => item.verdict === "changes" && existsSync(join(dir, "chunks.json"))).map(({ receipt: item }) => item.headSha));
  heads.add(receipt.headSha);
  if (heads.size > MAX_CHUNKED_FIX_ROUNDS) notes.push(`分块审查已经修了 ${MAX_CHUNKED_FIX_ROUNDS} 轮还没通过，升级（退出 12）。`);
  return { escalate: notes.length > 0, notes };
}

const modeText = (record) => (record.mode === "full" ? "完整审查" : record.mode === "delta" ? `复审（自 ${String(record.since).slice(0, 12)}）` : `沿用（自 ${String(record.since).slice(0, 12)} 起没改）`);

// 分块审查的 latest.md：每块一行，再列全部必修项（回执放不下的也列，照样要修）。
function chunkSummaryLines(receipt, chunks, notes) {
  const records = chunks.chunks;
  const musts = records.flatMap((record) => (record.mode === "carried" ? [] : record.findings.filter(isOpenMust)));
  return [
    `# 审查结果（任务第 ${receipt.round} 轮，分块审查）`, `被审提交：${receipt.headSha}`, `清单：${receipt.checklist}；结论：${receipt.verdict}；审查者：${receipt.reviewerTool}（${receipt.reviewerFamily}）`, "",
    `手写 ${chunks.hand} 个文件${chunks.generated > 0 ? `、生成的 ${chunks.generated} 个` : ""}，分 ${records.length} 块：`, "",
    "| 块 | 文件 | 这一轮 | 结论 | 必修 |", "|---|---|---|---|---|",
    ...records.map((record) => `| ${chunkTag(record.id)} ${record.title} | ${record.kind === "seam" ? "—" : record.files.length} | ${modeText(record)} | ${record.verdict} | ${record.mode === "carried" ? 0 : record.findings.filter(isOpenMust).length} |`), "",
    ...(musts.length > 0 ? ["必修项（全部）："] : []),
    ...musts.map((item) => `- [open] ${item.id} ${item.severity} ${item.path}：${item.summary}（repro：${item.repro}）`),
    ...(receipt.truncated > 0 ? [`回执的大小有上限，有 ${receipt.truncated} 条意见没放进回执；上面列的必修项是全的，照样要修。`] : []),
    ...notes,
  ];
}

async function chunkedReview(io, target, { plan, previous, prior, author, dismissed, flags }) {
  const dismissedKeys = new Set(dismissed.map((entry) => entry.key));
  const moved = new Map();
  const changedSince = (since) => {
    if (!moved.has(since)) {
      const out = tryGit(io, ["diff", "--no-renames", "--name-only", "-z", since, target.headSha]);
      moved.set(since, out === null ? null : out.split("\0").filter(Boolean));
    }
    return moved.get(since);
  };
  const decisions = plan.chunks.map((chunk) => decideChunk(chunk, previous, { changedSince, dismissedKeys }));
  const { round, dir, saved } = openChunkRound(io, target);
  if (!saved || !existsSync(join(dir, "materials.md"))) writeFileSync(join(dir, "materials.md"), buildMaterials(io, target, dir));
  const candidates = chooseCandidates(io, target, author.family, flags.cli ?? "auto");
  const cli = saved && candidates.includes(saved.cli) ? saved.cli : candidates[0];
  const session = saved && saved.cli === cli && SESSION.test(String(saved.session)) ? saved.session : `${cli}-${io.randomHex(12)}`;
  writeJson(join(dir, "chunk-plan.json"), {
    headSha: target.headSha, cli, session, hand: plan.hand, generated: plan.generated, createdAt: saved?.createdAt ?? nowIso(io),
    chunks: plan.chunks.map((chunk, index) => ({ id: chunk.id, title: chunk.title, files: chunk.files.length, mode: decisions[index].mode })),
  });
  const todo = plan.chunks.map((chunk, index) => ({ chunk, decision: decisions[index] })).filter(({ decision }) => decision.mode !== "carried");
  const count = (mode) => decisions.filter((item) => item.mode === mode).length;
  say(io, `分块审查：手写 ${plan.hand} 个文件${plan.generated > 0 ? `、生成的 ${plan.generated} 个` : ""}，分 ${plan.chunks.length} 块；这一轮审 ${todo.length} 块（完整 ${count("full")}、复审 ${count("delta")}），沿用 ${count("carried")} 块的通过。`);
  let finished = 0;
  const section = dismissedSection(dismissed);
  const results = await mapLimit(todo, parallelism(io), async ({ chunk, decision }) => {
    const chunkDir = join(dir, "chunks", chunk.id);
    const answerFile = join(chunkDir, "answer.json");
    const done = readJson(answerFile);
    if (done && done.headSha === target.headSha && done.cli === cli && done.mode === decision.mode && done.parsed) {
      finished += 1;
      return { chunk, decision, parsed: done.parsed };
    }
    mkdirSync(chunkDir, { recursive: true });
    writeFileSync(join(chunkDir, "chunk.md"), `# ${chunkTag(chunk.id)} ${chunk.title}\n\n` + (chunk.files.length > 0 ? chunk.files.map((path) => "- " + path).join("\n") : "（不按文件分）") + "\n");
    const prompt = buildPrompt(io, target, { dir, dismissedSection: section, chunkSection: chunkSectionText(target, plan, chunk, decision, chunkDir) });
    writeFileSync(join(chunkDir, "prompt.md"), prompt);
    const resultPath = join(chunkDir, "result.md");
    const attempt = await invokeReviewer(io, cli, prompt, target.cwd, resultPath, parseChunkOutput);
    finished += 1;
    say(io, `分块审查进度：${finished}/${todo.length}（${chunkTag(chunk.id)} ${attempt.failed ? "没审成" : attempt.parsed.verdict}）`);
    if (attempt.failed) return { chunk, decision, failed: attempt.failed, errors: attempt.errors ?? [], resultPath };
    const parsed = { verdict: attempt.parsed.verdict, findings: attempt.parsed.findings, closes: attempt.parsed.closes };
    writeJson(answerFile, { headSha: target.headSha, cli, mode: decision.mode, parsed });
    return { chunk, decision, parsed };
  });
  const failed = results.filter((item) => item.failed);
  if (failed.length > 0) {
    const first = failed[0];
    const why = first.errors.length > 0 ? "（" + first.errors.join("、") + "；回复原文在 " + first.resultPath + "）" : "";
    throw new Stop(20, first.failed, `${failed.map((item) => chunkTag(item.chunk.id)).join("、")} 没审成：` +
      (first.failed === "format" ? "审查者两次都没有按格式收尾" : "审查命令行调用失败") + why + `。已审完的块存在 ${join(dir, "chunks")}，原样再运行只补审没审成的块。`);
  }
  const got = new Map(results.map((item) => [item.chunk.id, item]));
  const records = [];
  const fresh = [];
  const closes = new Set();
  plan.chunks.forEach((chunk, index) => {
    const decision = decisions[index];
    const base = { id: chunk.id, kind: chunk.kind, title: chunk.title, prefixes: chunk.prefixes, files: chunk.files, mode: decision.mode, since: decision.since };
    const result = got.get(chunk.id);
    if (!result) {
      records.push({ ...base, reviewedHead: decision.prev.reviewedHead, verdict: "approve", findings: [], changesHeads: decision.prev.changesHeads ?? [] });
      return;
    }
    const tag = chunkTag(chunk.id);
    const findings = normalizeFindings(result.parsed.findings).map((item, n) => ({ ...item, id: `${tag}-F${n + 1}` }));
    fresh.push(...findings);
    for (const item of result.parsed.closes ?? []) closes.add(item);
    const heads = [...(decision.prev?.changesHeads ?? [])];
    if (result.parsed.verdict === "changes" && !heads.includes(target.headSha)) heads.push(target.headSha);
    records.push({ ...base, reviewedHead: target.headSha, verdict: result.parsed.verdict, findings, changesHeads: heads });
  });
  const verdict = records.some((record) => record.verdict === "human") ? "human" : fresh.some(isOpenMust) ? "changes" : "approve";
  const reviewer = { family: CLI_FAMILY[cli], tool: cli + "-cli", session };
  const built = buildReceipt(io, target, { round, author, reviewer, parsed: { verdict, findings: fresh, closes: [...closes] }, prior, flags, dismissed });
  const receipt = fitReceipt(built, target.pr, { dropMusts: true });
  if (!receipt) throw new Stop(20, "too-large", `回执超过签发上限（编码后 ${MAX_RECEIPT_CHARS} 字），丢掉能丢的意见后仍然放不下`);
  const checked = validateReceipt(receipt, validationContext(target));
  if (!checked.ok) throw new Stop(20, "invalid", checked.errors.join("、") + "（每块的回复原文在 " + join(dir, "chunks") + "）");
  writeJson(join(dir, "chunks.json"), { schema: 1, headSha: target.headSha, hand: plan.hand, generated: plan.generated, chunks: records });
  writeJson(join(dir, "receipt.json"), receipt);
  return await finishReview(io, target, { receipt, dir, prior });
}

// ───────── 后台作业 ─────────

function jobDir(io, task) {
  return join(taskDir(io, task), "jobs");
}

function jobFiles(io, task) {
  try {
    return readdirSync(jobDir(io, task)).filter((name) => name.endsWith(".json")).map((name) => ({ name, key: name.slice(0, -5) }));
  } catch {
    return [];
  }
}

// 作业键 = <子命令>-<任务>-<被审提交前 12 位>-r<序号>；序号在同一任务的全部作业里递增，已消费的作业不复用。
function jobTarget(io, parsed) {
  if (parsed.cmd === "submit-manual") {
    const manifest = readJson(resolve(io.root, parsed.flags.manifest));
    if (!manifest) throw new Stop(20, "manifest", "清单读不出来");
    return { task: manifest.task ?? "manual", head: manifest.headSha };
  }
  if (parsed.local) {
    return { task: "stage-0", head: io.git(["rev-parse", "HEAD"]).trim() };
  }
  const pr = ghPr(io, parsed.pr);
  return { task: taskOf(pr.headRefName), head: pr.headRefOid };
}

async function viaJob(io, argv, parsed) {
  const { task, head } = jobTarget(io, parsed);
  const prefix = `${parsed.cmd}-${task}-${head.slice(0, 12)}-r`;
  const files = jobFiles(io, task);
  const seqOf = (key) => Number(/-r([0-9]+)$/.exec(key)?.[1] ?? 0);
  const mine = files.filter(({ key }) => key.startsWith(prefix)).sort((a, b) => seqOf(a.key) - seqOf(b.key));
  const stripped = argv.filter((_, i, all) => all[i] !== "--wait-minutes" && all[i - 1] !== "--wait-minutes");
  const start = (seq, restarts) => {
    const key = prefix + seq;
    const file = join(jobDir(io, task), key + ".json");
    mkdirSync(jobDir(io, task), { recursive: true });
    const record = { pid: null, startedAt: nowIso(io), argv: stripped, state: "running", exitCode: null, finishedAt: null, restarts, consumed: false };
    writeJson(file, record);
    const pid = io.spawnDetached(process.execPath, [io.scriptPath, "__job", file], { cwd: io.root, env: io.env, logFile: file.replace(/\.json$/, ".log") });
    writeJson(file, { ...(readJson(file) ?? record), pid });
    return file;
  };
  let file;
  const latest = mine.at(-1);
  if (latest && readJson(join(jobDir(io, task), latest.name))?.consumed !== true) file = join(jobDir(io, task), latest.name);
  else file = start(Math.max(0, ...files.map(({ key }) => seqOf(key))) + 1, 0);
  const deadline = io.now().getTime() + parsed.waitMinutes * 60000;
  for (;;) {
    const job = readJson(file);
    if (!job) throw new Stop(20, "job-died", "作业文件读不出来");
    if (job.state === "done" && job.consumed !== true) {
      try {
        const log = readFileSync(file.replace(/\.json$/, ".log"), "utf8").trimEnd().split("\n").slice(-20).join("\n");
        if (log) say(io, log);
      } catch {
        // 没有日志也照常返回退出码
      }
      writeJson(file, { ...job, consumed: true });
      return job.exitCode ?? 20;
    }
    if (job.state === "running" && !io.isAlive(job.pid)) {
      if ((job.restarts ?? 0) >= 1) throw new Stop(20, "job-died", "后台作业的进程已经不在，重启过一次仍然没有结果");
      writeJson(file, { ...job, pid: null, restarts: (job.restarts ?? 0) + 1 });
      const pid = io.spawnDetached(process.execPath, [io.scriptPath, "__job", file], { cwd: io.root, env: io.env, logFile: file.replace(/\.json$/, ".log") });
      writeJson(file, { ...(readJson(file) ?? job), pid });
    }
    if (io.now().getTime() >= deadline) break;
    await io.sleep(POLL_MS);
  }
  // 分块审查要跑好几块：把后台作业最近一行"分块审查……"带出来，调用方据此判断进度在不在走。
  try {
    const line = readFileSync(file.replace(/\.json$/, ".log"), "utf8").split(/\r?\n/).filter((text) => text.startsWith("分块审查")).at(-1);
    if (line) say(io, line);
  } catch {
    // 还没有日志
  }
  say(io, "审查还在后台运行，原样再运行这条命令。");
  return 5;
}

async function jobProcess(io, jobFile) {
  const file = resolve(io.root, jobFile);
  const job = readJson(file);
  if (!job || !Array.isArray(job.argv)) return 2;
  let code;
  try {
    code = await run(job.argv, io, { inJob: true });
  } catch (error) {
    say(io, "review-run: internal " + String(error?.message ?? error));
    code = 20;
  }
  writeJson(file, { ...(readJson(file) ?? job), state: "done", exitCode: code, finishedAt: nowIso(io) });
  return code;
}

// ───────── 入口 ─────────

const handlers = {
  review: reviewCommand, "submit-local": submitLocalCommand, "prepare-manual": prepareManualCommand, "submit-manual": submitManualCommand, exempt: exemptCommand,
  repro: reproCommand, arbitrate: arbitrateCommand,
};
export async function run(argv, io = defaultIo(), internal = {}) {
  try {
    const parsed = parseArgs(argv);
    if (parsed.cmd === "__job") return await jobProcess(io, parsed.jobFile);
    if (tryGit(io, ["check-ignore", "-q", "local/"]) === null) throw new Stop(20, "local-not-ignored", "local/ 没有被 Git 忽略，审查产物会被提交");
    if (tryGit(io, ["fetch", "origin", "--prune"]) === null) throw new Stop(20, "fetch-failed", "git fetch origin --prune 失败");
    // 刷新之后立刻把 origin/main 固定成一个提交号：这一次运行读到的提示词、档位、执行器、副本都出自同一个提交。
    const mainSha = tryGit(io, ["rev-parse", "origin/main"])?.trim() ?? "";
    if (!SHA40.test(mainSha)) throw new Stop(20, "trusted-missing", "读不到 origin/main");
    pinnedMain.set(io, mainSha);
    if (!internal.inJob) {
      const trusted = await trustGate(io, argv, mainSha);
      if (trusted !== null) return trusted;
    }
    if (parsed.waitMinutes !== undefined && !internal.inJob) return await viaJob(io, argv, parsed);
    const handler = handlers[parsed.cmd];
    return await handler(io, parsed);
  } catch (error) {
    if (error instanceof Stop) {
      say(io, `review-run: ${error.reason}${error.detail ? " " + error.detail : ""}`);
      return error.code;
    }
    say(io, "review-run: internal " + String(error?.message ?? error));
    if (io.env.REVIEW_RUN_DEBUG) say(io, String(error?.stack ?? ""));
    return 20;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2));
}
