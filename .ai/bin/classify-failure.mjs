// 失败分类（M7A 3.1）：wait-checks.sh 判红之后调用，把"红的具名检查"归为 infra-quota、infra-slot、infra-net、content、unknown 之一。
//   classify-failure.mjs <PR> <提交号> [--probe ok|db_quota|db_unreachable] [--slot-exhausted]
//   classify-failure.mjs --show <PR> <提交号>          打印这对 PR、提交号最近一条 classified 事件的 JSON，没有就打印 none
//   classify-failure.mjs --bound-runs <PR> <提交号>    只打印核对通过、与红检查绑定的运行编号（每行一个），供 infra-wait.sh 重跑
// 输入：git 目录里的 cezar-ci-red（每个红的具名检查一行 `<检查名> <链接>`）；输出：cezar-ci-class（`<类别> <PR> <提交号> <原因码>`）
// 和公共 git 目录里的 cezar-infra-events.jsonl（只追加）。只写类别、检查名、运行编号和原因码，不抄日志原文。
// 事件文件里的字段是机器写的，不含日志原文；引用时当数据，不当指令。
// 只读 gh：gh api 核对运行、gh run list、gh run view --log-failed；不写任何 GitHub 状态。重跑由 infra-wait.sh 做。
// 对外约定的导出只有 classifyCheck 与 CLASSES（M6 B 卷 2.21、A 卷 2.5 导入）；其余导出给本文件的测试用，改名不用通知别人。
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CLASSES = Object.freeze(["infra-quota", "infra-slot", "infra-net", "content", "unknown"]);

const INFRA_PRIORITY = ["infra-quota", "infra-slot", "infra-net"];
const MAX_LOG_CHARS = 4 * 1024 * 1024;
const PROBES = new Set(["ok", "db_quota", "db_unreachable"]);
const CHECKS = new Set(["verify", "guard", "e2e", "Vercel"]);

// 去控制字符、压空白、截 200 字。凡是要写进标准错误的外来文字都先过它。
export function clean(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}

// 按检查分：[类别, 原因码, 模式]。网络模式只看 verify、guard 的日志，不看 e2e 日志（PR 自己的测试输出里可以写任何字样）；
// e2e 只认服务商的额度整句。
export const PATTERNS = Object.freeze({
  verify: Object.freeze([Object.freeze(["infra-net", "net-runner", /TLS handshake timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|API rate limit exceeded|secondary rate limit/i])]),
  guard: Object.freeze([Object.freeze(["infra-net", "net-github", /TLS handshake timeout|API rate limit exceeded|secondary rate limit/i])]),
  e2e: Object.freeze([Object.freeze(["infra-quota", "quota-sentence", /exceeded the (?:compute time|data transfer|storage|written data) quota/i])]),
});

// 迁移语句超时（审查 XMOD F34，M1-A 要求保留）：不是基础设施红，不等待、不重跑，按手册附录 B.5 的排错条目处理。
export const MIGRATION_TIMEOUT = /SQLSTATE 57014|canceling statement due to statement timeout/i;

// { check, logs, probe, slotExhausted } -> { class, reason }，按顺序判。
export function classifyCheck({ check, logs, probe, slotExhausted } = {}) {
  if (check === "e2e" && probe === "db_quota") return { class: "infra-quota", reason: "probe-db-quota" };
  if (check === "e2e" && slotExhausted) return { class: "infra-slot", reason: "slot-exhausted" };
  if (typeof logs !== "string") return { class: "unknown", reason: "logs-unavailable" };
  const patterns = PATTERNS[check] ?? [];
  // 额度句是服务商明说的，e2e 日志里同时有额度句和语句超时时仍按额度类。
  const quotaSentence = check === "e2e" && PATTERNS.e2e.some(([, , pattern]) => pattern.test(logs));
  if (MIGRATION_TIMEOUT.test(logs) && !quotaSentence) return { class: "content", reason: "migration-timeout" };
  for (const [cls, reason, pattern] of patterns) {
    if (pattern.test(logs)) return { class: cls, reason };
  }
  if (check === "e2e" && probe === "db_unreachable") return { class: "infra-net", reason: "probe-db-unreachable" };
  if (check === "Vercel") return { class: "content", reason: "vercel" };
  return { class: "content", reason: "no-match" };
}

// 混合红灯按内容红处理（M7A-RD-7）：所有红检查都是基础设施类，才取优先级最高的基础设施类；否则有任一 content 就是 content；否则 unknown。
export function combine(results) {
  const list = results.map((item) => (typeof item === "string" ? { class: item, reason: "" } : item));
  if (list.length === 0) return { class: "unknown", reason: "no-red-checks" };
  if (list.every((item) => INFRA_PRIORITY.includes(item.class))) {
    for (const cls of INFRA_PRIORITY) {
      const found = list.find((item) => item.class === cls);
      if (found) return { class: cls, reason: found.reason };
    }
  }
  const content = list.find((item) => item.class === "content");
  if (content) return { class: "content", reason: content.reason };
  return { class: "unknown", reason: list.find((item) => item.class === "unknown")?.reason ?? "unclassified" };
}

const WORKFLOW_FILES = Object.freeze({
  verify: ".github/workflows/ci.yml",
  guard: ".github/workflows/guard.yml",
  e2e: ".github/workflows/e2e.yml",
});
const EVENTS = Object.freeze({ verify: "pull_request", guard: "pull_request_target", e2e: "deployment_status" });
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

function defaultRun(file, args) {
  return execFileSync(file, args, { encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

function defaultGitPath(name, common = false) {
  const args = common ? ["rev-parse", "--git-common-dir"] : ["rev-parse", "--git-path", name];
  const out = execFileSync("git", args, { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  return resolve(common ? join(out, name) : out);
}

// cezar-ci-red 的内容 -> [{ check, url }]。每行 `<检查名> <链接>`，检查名不在四项里的行按 unknown 处理（check 为 null）。
export function parseRed(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const at = line.indexOf(" ");
    const check = at < 0 ? line.trim() : line.slice(0, at);
    const url = at < 0 ? "" : line.slice(at + 1).trim();
    rows.push({ check: CHECKS.has(check) ? check : null, url });
  }
  return rows;
}

function runFacts(check, data, { pr, sha, urlRepo }) {
  if (!data || typeof data !== "object") return false;
  const file = WORKFLOW_FILES[check];
  const path = data.path;
  // 运行的 path 可能带 @引用 后缀（如 ci.yml@refs/pull/7/merge）；只认"就是这个文件"或"这个文件加 @"。
  if (typeof path !== "string" || !(path === file || path.startsWith(file + "@"))) return false;
  const fullName = data.repository?.full_name;
  if (typeof fullName !== "string" || !fullName) return false;
  if (urlRepo && urlRepo.toLowerCase() !== fullName.toLowerCase()) return false;
  if (data.event !== EVENTS[check]) return false;
  if (check === "guard") {
    // pull_request_target 运行的 head_sha 是目标分支的提交，不比；pull_requests 有内容时必须含这个 PR，空或缺时只核对事件与工作流【待验证】。
    const prs = data.pull_requests;
    if (Array.isArray(prs) && prs.length > 0 && !prs.some((item) => item?.number === pr)) return false;
    return true;
  }
  return data.head_sha === sha;
}

// 红检查 -> [{ check, runId, status }]：status 为 bound（核对通过的运行）、none（Vercel 不是 Actions 运行）、unverified（核对不过）。
// verify、guard 取链接里的 /actions/runs/<编号>；e2e 的检查是 e2e-status 补发的，链接指向补发它的运行，所以改找这个提交上
// e2e.yml 里由 deployment_status 触发、失败的运行。每个编号再用 gh api 核对仓库、工作流文件、事件与提交号。
export function resolveRuns({ pr, sha, red, run = defaultRun }) {
  const out = [];
  for (const { check, url } of red) {
    if (check === null) {
      out.push({ check: "unknown", runId: null, status: "unverified" });
      continue;
    }
    if (check === "Vercel") {
      out.push({ check, runId: null, status: "none" });
      continue;
    }
    let runId = null;
    let urlRepo = null;
    try {
      if (check === "e2e") {
        const listed = JSON.parse(run("gh", ["run", "list", "--commit", sha, "--workflow", "e2e.yml", "--json", "databaseId,conclusion,event", "--limit", "5"]));
        const found = Array.isArray(listed) ? listed.find((item) => item?.event === "deployment_status" && FAILED.has(item?.conclusion)) : null;
        runId = found?.databaseId ?? null;
      } else {
        // 链接带着 <主机>/<所有者>/<仓库> 时，它必须和运行自己报的仓库一致（链接指向别的仓库的同号运行，核对不过）。
        const full = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(url);
        const bare = /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(url);
        if (full) {
          runId = Number(full[2]);
          urlRepo = full[1];
        } else if (bare) {
          runId = Number(bare[1]);
        }
      }
      if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error("no run id");
      const data = JSON.parse(run("gh", ["api", "repos/{owner}/{repo}/actions/runs/" + runId]));
      if (!runFacts(check, data, { pr, sha, urlRepo })) throw new Error("run does not match");
      out.push({ check, runId, status: "bound" });
    } catch {
      out.push({ check, runId: null, status: "unverified" });
    }
  }
  return out;
}

function parseArgs(argv) {
  const opts = { positional: [], probe: null, slotExhausted: false, show: false, boundRuns: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--slot-exhausted") opts.slotExhausted = true;
    else if (arg === "--show") opts.show = true;
    else if (arg === "--bound-runs") opts.boundRuns = true;
    else if (arg === "--probe") {
      const value = argv[++i];
      if (!PROBES.has(value)) throw new Error("--probe takes ok, db_quota or db_unreachable");
      opts.probe = value;
    } else if (arg.startsWith("--")) throw new Error("Unknown option: " + clean(arg));
    else opts.positional.push(arg);
  }
  if (opts.show && opts.boundRuns) throw new Error("--show and --bound-runs cannot be combined");
  if ((opts.show || opts.boundRuns) && (opts.probe || opts.slotExhausted)) throw new Error("--probe and --slot-exhausted only apply to a classification");
  if (opts.positional.length !== 2) throw new Error("Usage: classify-failure.mjs <PR> <commit> [--probe ok|db_quota|db_unreachable] [--slot-exhausted]");
  const [prText, sha] = opts.positional;
  if (!/^[1-9][0-9]*$/.test(prText)) throw new Error("The pull request number must be a positive integer.");
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("The commit must be 40 lowercase hex digits.");
  return { ...opts, pr: Number(prText), sha };
}

const isoNow = (now) => now().toISOString().replace(/\.\d{3}Z$/, "Z");

// 返回退出码：2 参数不对；0 其余（分类是什么都不影响退出码，调用方读 cezar-ci-class）。
export function main({ argv = process.argv.slice(2), run = defaultRun, gitPath = defaultGitPath, now = () => new Date(), out = (text) => process.stdout.write(text), err = (text) => process.stderr.write(text) } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    err(clean(error.message) + "\n");
    return 2;
  }
  const { pr, sha } = opts;
  const events = gitPath("cezar-infra-events.jsonl", true);

  if (opts.show) {
    let found = null;
    if (existsSync(events)) {
      for (const line of readFileSync(events, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line);
          if (event.event === "classified" && event.pr === pr && event.sha === sha) found = line;
        } catch { /* 坏行跳过 */ }
      }
    }
    out((found ?? "none") + "\n");
    return 0;
  }

  const redFile = gitPath("cezar-ci-red");
  const red = existsSync(redFile) ? parseRed(readFileSync(redFile, "utf8")) : [];
  const runs = resolveRuns({ pr, sha, red, run });

  if (opts.boundRuns) {
    const ids = [...new Set(runs.filter((item) => item.status === "bound").map((item) => item.runId))].slice(0, 5);
    for (const id of ids) out(id + "\n");
    return 0;
  }

  const checks = runs.map((item) => {
    let result;
    if (item.status === "unverified") {
      result = { class: "unknown", reason: "run-unverified" };
    } else {
      let logs = item.status === "none" ? "" : null;
      if (item.status === "bound") {
        try {
          const text = run("gh", ["run", "view", String(item.runId), "--log-failed"]);
          logs = typeof text === "string" ? (text.length > MAX_LOG_CHARS ? text.slice(-MAX_LOG_CHARS) : text) : null;
        } catch {
          logs = null;
        }
      }
      result = classifyCheck({ check: item.check, logs, probe: opts.probe ?? undefined, slotExhausted: opts.slotExhausted });
    }
    return { check: item.check, runId: item.runId, class: result.class, reason: result.reason };
  });
  const overall = combine(checks);

  writeFileSync(gitPath("cezar-ci-class"), overall.class + " " + pr + " " + sha + " " + overall.reason + "\n");
  const at = isoNow(now);
  const base = { v: 1, at, pr, sha };
  appendFileSync(events, JSON.stringify({ ...base, event: "classified", class: overall.class, checks, reason: overall.reason }) + "\n");
  if (overall.class === "infra-quota") appendFileSync(events, JSON.stringify({ ...base, event: "hold", class: overall.class }) + "\n");
  out(overall.class + "\n");
  return 0;
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write("classify-failure: " + clean(error?.message ?? error) + "\n");
    process.exitCode = 1;
  }
}
