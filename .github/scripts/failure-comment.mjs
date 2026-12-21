// 红灯原因评论（M6B 2.21）：由 failure-comment.yml 在 main 上运行。ci、trusted guard、test preview e2e 以失败、超时或启动失败结束后，
// 找到这次运行对应的打开 PR，按 PR **当前头**上各检查的最新运行重建一条"红灯原因"评论（每个 PR 只有一条，每次整条重写）。
// 评论只含固定词表：检查、类别、原因码、下一步由谁、做什么、运行链接；日志只用来分类，不进评论（M6B-RD-11）。
// 不检出也不执行 PR 的代码；只写评论（只改、删自己发的）；不为自己的失败发评论。分类用 .ai/bin/classify-failure.mjs 的 classifyCheck。
// 退出码：0 做完或无需做；1 某次 API 调用失败（输出 step=<步骤> status=<HTTP 码>，只让本工作流变红）。
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CLASSES, classifyCheck } from "../../.ai/bin/classify-failure.mjs";

// 键是工作流路径去掉 @ 后缀；三个运行与 wait-checks.sh 的具名检查对应。
export const CHECK_OF = Object.freeze({
  ".github/workflows/ci.yml": "verify",
  ".github/workflows/guard.yml": "guard",
  ".github/workflows/e2e.yml": "e2e",
});
export const MARKER = "<!-- failure-reason v1 -->";
const ORDER = ["verify", "guard", "e2e"];
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const MAX_LOG_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 20;

export class ApiError extends Error {
  constructor(step, status) {
    super("step=" + step + " status=" + status);
    this.step = step;
    this.status = status;
  }
}

const pathOf = (value) => String(value ?? "").split("@")[0];
const isCheckPath = (path) => Object.prototype.hasOwnProperty.call(CHECK_OF, path);

// ───────── 下一步 ─────────

// { who, action }：who 只取"你""机器""会话"。
export function nextStep(check, cls) {
  if (cls === "infra-quota") return { who: "你", action: "额度用尽：执行器会搁置这个任务（infra-paused），不改代码；查服务商用量（docs/capacity-budget.md），处理后重提" };
  if (cls === "infra-slot") return { who: "机器", action: "预览槽位用完，执行器等释放后重跑" };
  if (cls === "infra-net") return { who: "机器", action: "网络或限流，执行器等待后重跑同一提交" };
  if (cls === "content" && check === "guard") return { who: "会话", action: "守卫拒绝：看同一 PR 的 release-preview；维护者类别按手册 3.1c 走合并入口，越界改动退回本板块范围" };
  if (cls === "content") return { who: "会话", action: "按运行里的失败修，计一次失败" };
  return { who: "会话", action: "日志读不到或没有匹配，打开“运行”链接看" };
}

// ───────── 正文 ─────────

const safeCode = (reason) => String(reason ?? "").replace(/[^a-z0-9-]/g, "").slice(0, 40) || "none";

// rows: [{ check, cls, reason, runId }]；serverUrl、repo 只用来拼运行链接（格式不对就用默认值，不照抄环境里的任意文字）。
export function renderComment({ headSha, rows = [], serverUrl, repo } = {}) {
  const short = String(headSha ?? "").slice(0, 7).replace(/[^0-9a-f]/g, "");
  const server = /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(serverUrl ?? "") ? serverUrl : "https://github.com";
  const slug = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo ?? "") ? repo : null;
  const sorted = [...rows].sort((a, b) => ORDER.indexOf(a.check) - ORDER.indexOf(b.check));
  const lines = [MARKER, "**红灯原因**（自动生成；只列当前提交 `" + short + "` 上的红灯，不含日志原文）", "",
    "| 检查 | 类别 | 原因码 | 下一步由谁 | 做什么 | 运行 |", "|---|---|---|---|---|---|"];
  for (const row of sorted) {
    const check = ORDER.includes(row.check) ? row.check : "unknown";
    const cls = CLASSES.includes(row.cls) ? row.cls : "unknown";
    const step = nextStep(check, cls);
    const run = slug && /^[1-9][0-9]*$/.test(String(row.runId ?? "")) ? "[运行](" + server + "/" + slug + "/actions/runs/" + row.runId + ")" : "-";
    lines.push("| " + [check, cls, safeCode(row.reason), step.who, step.action, run].join(" | ") + " |");
  }
  lines.push("", "槽位类红灯只在执行器侧能认出，这里可能显示为 content。");
  return lines.join("\n");
}

export function renderGreen({ headSha } = {}) {
  const short = String(headSha ?? "").slice(0, 7).replace(/[^0-9a-f]/g, "");
  return [MARKER, "**红灯原因**（自动生成）：当前提交 `" + short + "` 上没有红灯。"].join("\n");
}

// ───────── 读取 ─────────

function api(io, step, args, options) {
  const result = io.gh(args, options);
  if (result.code !== 0) throw new ApiError(step, /HTTP ([0-9]{3})/.exec(String(result.stderr ?? ""))?.[1] ?? "error");
  return result.stdout;
}

function apiJson(io, step, endpoint) {
  const text = api(io, step, ["api", endpoint]);
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(step, "bad-json");
  }
}

function apiPages(io, step, endpoint) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const list = apiJson(io, step, endpoint + (endpoint.includes("?") ? "&" : "?") + "per_page=100&page=" + page);
    if (!Array.isArray(list)) throw new ApiError(step, "bad-json");
    all.push(...list);
    if (list.length < 100) break;
  }
  return all;
}

const sameRepoOpen = (pr, repo) => pr?.state === "open" && typeof pr.head?.sha === "string" && pr.head?.repo?.full_name === repo;

// RUN_ID 对应的运行是否被名为 guard 的状态指着（guard.yml 的 publish 作业把状态发在 PR 头上）。
const runLink = (runId) => new RegExp("/actions/runs/" + runId + "(?![0-9])");

// 返回 PR 号数组。guard（pull_request_target 触发）：RUN_PRS 里的号，要求打开、同仓库，且 PR 当前头上名为 guard 的状态指向这次运行；
// RUN_PRS 为空返回空【待验证：这一字段对 pull_request_target 运行是否填充】。verify、e2e：头提交上打开的、同仓库、head.sha 等于头提交的 PR。
export function resolvePrs(env, io) {
  const repo = env.GITHUB_REPOSITORY;
  const check = CHECK_OF[pathOf(env.RUN_PATH)];
  if (check === "guard") {
    let listed;
    try {
      listed = JSON.parse(env.RUN_PRS || "[]");
    } catch {
      return [];
    }
    const numbers = [...new Set((Array.isArray(listed) ? listed : []).map((item) => item?.number).filter((n) => Number.isSafeInteger(n) && n > 0))];
    const found = [];
    for (const number of numbers) {
      const pr = apiJson(io, "resolve-pr", "repos/" + repo + "/pulls/" + number);
      if (!sameRepoOpen(pr, repo)) continue;
      const statuses = apiPages(io, "resolve-pr", "repos/" + repo + "/commits/" + pr.head.sha + "/statuses");
      if (statuses.some((status) => status?.context === "guard" && runLink(env.RUN_ID).test(String(status.target_url ?? "")))) found.push(number);
    }
    return found;
  }
  if (check === "verify" || check === "e2e") {
    const list = apiPages(io, "resolve-pr", "repos/" + repo + "/commits/" + env.HEAD_SHA + "/pulls");
    return list.filter((pr) => sameRepoOpen(pr, repo) && pr.head.sha === env.HEAD_SHA).map((pr) => pr.number);
  }
  return [];
}

// 一个 PR 当前头上各检查的最新运行（按工作流路径），再把触发本次的运行加进去（它属于这个 PR 时）。返回 [{ check, runId }] 里红的那些。
function redRuns(env, io, headSha) {
  const repo = env.GITHUB_REPOSITORY;
  const data = apiJson(io, "list-runs", "repos/" + repo + "/actions/runs?head_sha=" + headSha + "&per_page=100");
  const latest = new Map();
  for (const run of Array.isArray(data?.workflow_runs) ? data.workflow_runs : []) {
    const path = pathOf(run?.path);
    if (!isCheckPath(path) || !Number.isSafeInteger(run.id)) continue;
    const time = Date.parse(run.created_at ?? "") || 0;
    const kept = latest.get(path);
    if (!kept || time > kept.time || (time === kept.time && run.id > kept.id)) latest.set(path, { id: run.id, time, conclusion: run.conclusion });
  }
  const red = new Map();
  for (const [path, run] of latest) if (FAILED.has(run.conclusion)) red.set(path, run.id);
  const triggerPath = pathOf(env.RUN_PATH);
  const belongs = CHECK_OF[triggerPath] === "guard" || env.HEAD_SHA === headSha;
  if (belongs && Number.isSafeInteger(Number(env.RUN_ID))) {
    // 触发本次的运行取更新的那个：同一工作流在当前头上只认最新一次（触发本次的运行比列表里的更新时才换）。
    const kept = latest.get(triggerPath);
    if (!kept || Number(env.RUN_ID) >= kept.id) red.set(triggerPath, Number(env.RUN_ID));
  }
  // guard 是 pull_request_target 触发的，运行的头提交是目标分支的提交，按 head_sha 列不到；列表里没有 guard 时看 PR 头上最新的 guard 状态（它指向那次运行）。
  const guardPath = ".github/workflows/guard.yml";
  if (!latest.has(guardPath) && !red.has(guardPath)) {
    const statuses = apiPages(io, "list-runs", "repos/" + repo + "/commits/" + headSha + "/statuses");
    const newest = statuses.find((status) => status?.context === "guard");
    const runId = /\/actions\/runs\/([1-9][0-9]*)(?![0-9])/.exec(String(newest?.target_url ?? ""))?.[1];
    if (newest && (newest.state === "failure" || newest.state === "error") && runId) red.set(guardPath, Number(runId));
  }
  return [...red].map(([path, runId]) => ({ check: CHECK_OF[path], runId }));
}

function readLogs(io, repo, runId) {
  const result = io.gh(["run", "view", String(runId), "--repo", repo, "--log-failed"]);
  if (result.code !== 0 || typeof result.stdout !== "string") return null;
  const text = result.stdout;
  return Buffer.byteLength(text) > MAX_LOG_BYTES ? Buffer.from(text).subarray(-MAX_LOG_BYTES).toString("utf8") : text;
}

function markedComments(io, repo, number) {
  const comments = apiPages(io, "list-comments", "repos/" + repo + "/issues/" + number + "/comments");
  return comments
    .filter((comment) => comment?.user?.login === "github-actions[bot]" && String(comment.body ?? "").startsWith(MARKER) && Number.isSafeInteger(comment.id))
    .sort((a, b) => a.id - b.id);
}

function handlePr(env, io, number) {
  const repo = env.GITHUB_REPOSITORY;
  const pr = apiJson(io, "resolve-pr", "repos/" + repo + "/pulls/" + number);
  if (!sameRepoOpen(pr, repo)) return;
  const headSha = pr.head.sha;
  const rows = redRuns(env, io, headSha).map(({ check, runId }) => {
    const verdict = classifyCheck({ check, logs: readLogs(io, repo, runId) ?? undefined });
    return { check, cls: verdict.class, reason: verdict.reason, runId };
  });
  const existing = markedComments(io, repo, number);
  if (rows.length === 0 && existing.length === 0) return;
  const body = rows.length === 0 ? renderGreen({ headSha }) : renderComment({ headSha, rows, serverUrl: env.GITHUB_SERVER_URL, repo });
  if (existing.length > 0) api(io, "write-comment", ["api", "-X", "PATCH", "repos/" + repo + "/issues/comments/" + existing[0].id, "-f", "body=" + body]);
  else api(io, "write-comment", ["api", "-X", "POST", "repos/" + repo + "/issues/" + number + "/comments", "-f", "body=" + body]);
  // 两个运行同时发帖的竞态：写完再列一次，多于一条就删掉除最早那条之外的。
  const after = markedComments(io, repo, number);
  for (const extra of after.slice(1)) api(io, "delete-comment", ["api", "-X", "DELETE", "repos/" + repo + "/issues/comments/" + extra.id]);
}

// 返回退出码。io: { gh(args, { input }) -> { code, stdout, stderr }, log(text) }。
export function main(env = process.env, io = defaultIo()) {
  const path = pathOf(env.RUN_PATH);
  if (!/^[1-9][0-9]*$/.test(env.RUN_ID ?? "") || !/^[0-9a-f]{40}$/i.test(env.HEAD_SHA ?? "") || !isCheckPath(path)) {
    io.log("failure-comment: 运行编号、头提交或工作流路径不认识，不写评论。");
    return 0;
  }
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(env.GITHUB_REPOSITORY ?? "")) {
    io.log("failure-comment: 缺少仓库名，不写评论。");
    return 0;
  }
  try {
    const numbers = resolvePrs(env, io);
    if (numbers.length === 0) {
      io.log("failure-comment: 无法确定 PR，不写评论。");
      return 0;
    }
    for (const number of numbers) handlePr(env, io, number);
    return 0;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    io.log("failure-comment: " + error.message);
    return 1;
  }
}

export function defaultIo() {
  return {
    gh(args, { input } = {}) {
      const result = spawnSync("gh", args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
      return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    },
    log: (text) => process.stdout.write(text + "\n"),
  };
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) process.exitCode = main();
