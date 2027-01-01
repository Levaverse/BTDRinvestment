// 开发进度快照，E 到 F 阶段、云端版和本地版都能用：一次输出一份 JSON，给你电脑上 Claude Code 的进度侧边栏读，你自己也能直接看。
//   node .ai/bin/progress.mjs [--repo <项目副本>] [--project <项目名>] [--api <Cezar 地址>] [--executor cloud|local] [--no-log] [--text]
// 读这些（都只读）：
//   1. 云端版：Cezar 的运行列表（默认 http://127.0.0.1:4321，或 CEZAR_API_URL、--api）：工作流、状态、当前步骤、开始时间、用量
//      （字段名按 batch-watch.mjs 的读法：steps 里最后一个 running 的 id 或 currentStep、startedAt、tokensUsed【待验证】）。本地版没有这一样。
//   2. 项目副本的 git：stage-0 比 origin/main 多的提交（提交说明"地基 3/5：…"认作第几段，共几段），正在做的任务分支的提交和改动，
//      改动文件最近一次修改的时间（看还在不在动）。本地版读执行副本 local/run/（没有就读主副本）。
//   3. 计划 docs/plan.md 里"地基分段"一节（共几段、每段做什么）和 docs/modules.json 的规模估计（F 阶段按它折算各板块的工作量）。
//   4. 批次台账（F 阶段）：在同一副本里运行 node .ai/bin/status.mjs --json，原样放进 batch。
// 只写一样东西：估算记录（estimate.mjs 的 start、tick、end 行，追加写；--no-log 不写）。云端版在 ~/cezar-state/<项目名>/estimates.jsonl
//   （修正时连同这台服务器上别的项目的记录一起用），本地版在主副本 local/estimates/estimates.jsonl。不改项目里的任何文件。
// 输出里有：阶段路线（roadmap）、一句话状况（health）、地基分段（foundation）、预计完成时间（estimate：最初估计、已跑多久、完成占比、
//   现在预计的大概时间和最晚时间、按几次历史修正过）、运行、任务分支、批次。没有令牌、地址和本机路径；提交说明只取第一行、截 80 字。
// 旧版模板的项目没有这个脚本：把本文件和 estimate.mjs 一起拷到服务器的 ~/cezar-bin/，加 --repo 指向项目副本运行。
// 云端版要以运行 Cezar 的系统用户（agent）运行：项目副本、台账和 Cezar 都是它的。
// 退出码：0 输出了快照（哪一样读不到就记进 errors，照样输出）；2 用法错误。导入本文件没有副作用。
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULTS, parseLog, parseSegments, step as estimateStep } from "./estimate.mjs";

export const SCHEMA = "progress/1";
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TASK_BRANCH = /^(?:stage-0|(?:module|fix|report|smoke)\/[a-z0-9][a-z0-9-]*)$/;
export const ACTIVE = new Set(["queued", "pending", "running", "waiting", "paused", "submitting"]);
const WAITING = new Set(["waiting", "paused"]);
const FAILED = /fail|error|cancel|blocked|abort/i;
const STATUS_TEXT = { failed: "失败", failure: "失败", error: "出错", cancelled: "被取消", canceled: "被取消", blocked: "受阻", aborted: "中止" };
// 地基的正常顺序（只列会走到的步骤，失败分支不列）
export const FOUNDATION_PATH = ["implement", "verify", "review", "pr", "handoff"];
const TAIL = new Set(["verify", "reverify", "review", "review_changes", "repro_check", "arbitrate", "fix", "retry", "commit", "validate", "disarm",
  "push", "pr", "handoff", "submit_review", "notify", "judge_round", "round_move_on", "judge_next", "next_wait", "next_move_on", "judge_pause", "judge_retry", "judge_wait", "next_defer", "next_ask", "park_infra", "park_deferred", "park_ask", "park_error", "park_other", "review_round", "move_on_note", "reviewed", "land"]);
export const ROADMAP = Object.freeze([
  { key: "E1", label: "E1 地基" },
  { key: "E", label: "E1b～E3 验证与门禁" },
  { key: "F1", label: "F1 批量开发" },
  { key: "F2", label: "F2 验收" },
]);
const clip = (s, n = 80) => {
  const t = String(s ?? "").split(/\r?\n/, 1)[0].trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};
const isTime = (v) => typeof v === "string" && Number.isFinite(Date.parse(v));
const minutesSince = (isoTime, nowMs) => (isTime(isoTime) ? Math.max(0, Math.round((nowMs - Date.parse(isoTime)) / 60000)) : null);

export function stepOf(run) {
  if (Array.isArray(run?.steps)) {
    for (let k = run.steps.length - 1; k >= 0; k--) {
      const s = run.steps[k];
      if (s?.status === "running" && typeof s.id === "string" && s.id) return s.id;
    }
  }
  return typeof run?.currentStep === "string" && run.currentStep ? run.currentStep : null;
}

export function runRow(run, nowMs) {
  const started = isTime(run?.startedAt) ? Date.parse(run.startedAt) : null;
  return {
    id: clip(run?.id, 40),
    workflow: clip(run?.workflow, 40),
    task: clip(run?.task, 80),
    status: clip(run?.status, 20),
    step: stepOf(run),
    startedAt: started === null ? null : new Date(started).toISOString(),
    minutes: started === null ? null : Math.max(0, Math.floor((nowMs - started) / 60000)),
    // Cezar 报 0 也当作没报：用量没意义时不显示
    tokens: Number.isFinite(run?.tokensUsed) && run.tokensUsed > 0 ? run.tokensUsed : null,
    // 结束时间：字段名以所装 Cezar 为准【待验证】，都没有就是 null（估算记录会注明结束时间不确定）
    endedAt: ((t) => (t ? new Date(t).toISOString() : null))([run?.finishedAt, run?.endedAt, run?.completedAt].find(isTime)),
  };
}

export function pickRuns(runs, nowMs) {
  if (!Array.isArray(runs)) return [];
  const rows = runs.map((r) => runRow(r, nowMs));
  const t = (r) => (r.startedAt ? Date.parse(r.startedAt) : 0);
  rows.sort((a, b) => Number(ACTIVE.has(b.status)) - Number(ACTIVE.has(a.status)) || t(b) - t(a));
  return rows.slice(0, 12);
}

export function taskWorktrees(porcelain) {
  const out = [];
  let path = null;
  for (const line of String(porcelain ?? "").split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice(9).trim();
    else if (line.startsWith("branch refs/heads/") && path) {
      const branch = line.slice("branch refs/heads/".length).trim();
      if (TASK_BRANCH.test(branch)) out.push({ path, branch });
    } else if (line.trim() === "") path = null;
  }
  return out;
}

// git status --porcelain → { changed, untracked, paths }
export function countStatus(porcelain) {
  let changed = 0;
  let untracked = 0;
  const paths = [];
  for (const line of String(porcelain ?? "").split("\n")) {
    if (!line.trim()) continue;
    if (line.startsWith("??")) untracked++;
    else changed++;
    const p = line.slice(3).split(" -> ").pop().replace(/^"|"$/g, "");
    if (p) paths.push(p);
  }
  return { changed, untracked, paths };
}

// docs/plan.md 里标题含"地基分段"的那一节：按顺序的编号列表（1. 或 ①），每项一段。
// 没有这一节的旧计划：取第一句同时写了"地基"或"分段"、又有两个以上圈号（①～⑩）的话，按圈号拆开，
// 例如"分段交付：① 骨架 ② 数据库 ③ 适配器"。
export function planSegments(planText) {
  const lines = String(planText ?? "").split(/\r?\n/);
  const at = lines.findIndex((l) => /^#{1,6}\s.*地基分段/.test(l));
  if (at < 0) {
    for (const line of lines) {
      if (!/地基|分段/.test(line)) continue;
      const parts = [...line.matchAll(/[①-⑩]\s*([^①-⑩]+)/g)]
        .map((m) => m[1].split(/[。；;]/)[0].replace(/[\s，,、]+$/, "").trim()).filter(Boolean);
      if (parts.length >= 2) return parts.map((p) => clip(p, 40)).slice(0, 12);
    }
    return [];
  }
  const level = /^(#+)/.exec(lines[at])[1].length;
  const out = [];
  for (let k = at + 1; k < lines.length; k++) {
    const h = /^(#{1,6})\s/.exec(lines[k]);
    if (h && h[1].length <= level) break;
    const m = /^\s*(?:[-*]\s+)?(?:\d{1,2}[.)、]\s+|[①-⑩]\s*)(.+)$/.exec(lines[k]);
    if (m) out.push(clip(m[1], 40));
  }
  return out.slice(0, 12);
}

// 地基运行失败停下的（还没有 integration）仍算在 E1：要先把地基弄好才往后走
export function roadmapIndex({ batch, foundationActive, foundationFailed = false, foundationSeen }) {
  if (batch) return batch.finished ? 3 : 2;
  if (foundationActive || foundationFailed) return 0;
  if (foundationSeen) return 1;
  return -1;
}

// 一句话状况：level 是 done、error、you、waiting、stuck、ok、idle 之一
export function health({ work, batch, run, lastActivityAt, nowMs, segmentMin }) {
  if (batch) {
    const rows = batch.rows ?? [];
    // AI 已决定推迟到下一批（停因码 ai-deferred）的不算等你：不用你回，下一批新建台账时会带上它们
    const parked = rows.filter((r) => r.cls === "parked" && r.cause !== "ai-deferred").length;
    const deferred = rows.filter((r) => r.cls === "parked" && r.cause === "ai-deferred").length;
    const blocked = rows.filter((r) => r.cls === "blocked").length;
    if (parked) return { level: "you", text: "有 " + parked + " 个板块搁置，等你决定" + (deferred ? "（另有 " + deferred + " 个 AI 已决定推迟到下一批）" : "") };
    // 只剩推迟的（和排在它们后面的）、没有在跑的：这一批能做的做完了，不是卡住
    if (deferred && !rows.some((r) => r.cls === "running" || r.cls === "reconcile")) {
      return { level: "done", text: "这一批能做的做完了：" + deferred + " 个板块 AI 已决定推迟到下一批（不用你回）" + (blocked ? "，" + blocked + " 个熔断" : "") };
    }
    if (work?.finished) return { level: "done", text: "这一批跑完了" + (blocked ? "（" + blocked + " 个熔断）" : "") + "，按 F2 验收" };
    if (blocked) return { level: "error", text: "有 " + blocked + " 个板块熔断" };
  }
  if (!work) return { level: "idle", text: "现在没有在跑的任务" };
  const quietNow = minutesSince(lastActivityAt, nowMs);
  const quietLimit = Math.max(45, 2 * (segmentMin ?? 25));
  if (work.kind === "E1fix") {
    if (work.finished === "success") return { level: "done", text: "地基返修交接完成（驾驶舱外）：草稿 PR 等你按 E2 验收" };
    if (work.finished === "failed") return { level: "error", text: "地基返修停下了（驾驶舱外）：原因在返修工作树的 docs/stage0-report.md" };
    if (quietNow !== null && quietNow >= quietLimit) return { level: "stuck", text: "疑似卡住（地基返修，驾驶舱外）：" + quietNow + " 分钟没有新改动" };
    return { level: "ok", text: "地基返修中（驾驶舱外）" + (quietNow === null ? "" : quietNow <= 1 ? " · 刚刚还在改" : " · " + quietNow + " 分钟前有改动") };
  }
  if (work.kind === "E1") {
    if (work.finished === "success") return { level: "done", text: "地基跑完了：草稿 PR 等你按 E2 验收" };
    if (work.finished === "failed") return { level: "error", text: "地基这次运行停下了（" + (STATUS_TEXT[String(run?.status).toLowerCase()] ?? run?.status ?? "失败") + "）" };
  }
  if (run && WAITING.has(run.status)) return { level: "waiting", text: "在等：额度或外部服务恢复后自动继续" };
  if (quietNow !== null && quietNow >= quietLimit) return { level: "stuck", text: "疑似卡住：" + quietNow + " 分钟没有新改动" };
  return { level: "ok", text: "正常推进" + (quietNow === null ? "" : quietNow <= 1 ? " · 刚刚还在改" : " · " + quietNow + " 分钟前有改动") };
}

export function textLine(snap) {
  const e = snap.estimate;
  const hh = (t) => (isTime(t) ? new Date(t).toISOString().slice(11, 16) + "Z" : "?");
  const head = snap.health ? snap.health.text : "";
  const pct = e && typeof e.live.fraction === "number" ? Math.round(e.live.fraction * 100) : 0;
  const est = !e ? ""
    : e.kind === "E1fix" ? " · 已经跑了 " + Math.round(e.live.elapsedMin) + " 分钟 · 返修提交 " + e.fixCommits + " 次"
    : e.live.finishedAt ? (e.live.outcome === "failed" ? " · 停下时做到约 " + pct + "%" : " · " + hh(e.live.finishedAt) + " 完成")
      : " · 完成约 " + pct + "% · 预计 " + hh(e.live.p50At) + "，最晚 " + hh(e.live.p80At) + (e.humanWait > 0 ? "（不含等你的时间）" : "");
  const where = snap.roadmap.current >= 0 ? ROADMAP[snap.roadmap.current].label + " · " : "";
  return where + head + est;
}

// ---------------------------------------------------------------- 读取

export function defaultIo({ root, repo, api, env = process.env }) {
  const git = (args, cwd = repo) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20000 });
  return {
    now: () => new Date().toISOString(),
    home: homedir(),
    git,
    async cezarRuns() {
      const base = new URL(api || env.CEZAR_API_URL || "http://127.0.0.1:4321");
      const get = async (path) => {
        const res = await fetch(base.origin + path, { redirect: "error", signal: AbortSignal.timeout(8000) });
        if (res.status !== 200) throw new Error("Cezar 返回 HTTP " + res.status);
        return res.json();
      };
      const registry = await get("/api/v1/projects");
      const rootReal = realpathSync(repo);
      const match = (registry?.projects ?? []).filter((p) => p?.root === rootReal);
      if (match.length !== 1 || !/^[a-zA-Z0-9_-]+$/.test(String(match[0].id))) throw new Error("Cezar 里找不到登记的这个项目");
      return get("/api/v1/p/" + match[0].id + "/runs");
    },
    status(executor, project) {
      const args = [join(repo, ".ai", "bin", "status.mjs"), "--json", "--executor", executor, ...(project ? ["--project", project] : [])];
      return execFileSync(process.execPath, args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60000 });
    },
    exists: (p) => existsSync(p),
    read: (p) => readFileSync(p, "utf8"),
    mtime: (p) => statSync(p).mtimeMs,
    list: (dir) => readdirSync(dir),
    append(p, text) {
      mkdirSync(dirname(p), { recursive: true });
      appendFileSync(p, text, "utf8");
    },
    root,
  };
}

function safe(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

// 改动文件里最近一次修改的时间（最多看 200 个）
function newestChange(io, dir, paths) {
  let newest = null;
  for (const p of paths.slice(0, 200)) {
    const t = safe(() => io.mtime(join(dir, p)));
    if (Number.isFinite(t) && (newest === null || t > newest)) newest = t;
  }
  return newest === null ? null : new Date(newest).toISOString();
}

function projectName(io, root, repo, given, env) {
  if (given) return given;
  if (env.CEZAR_PROJECT_NAME && SLUG.test(env.CEZAR_PROJECT_NAME)) return env.CEZAR_PROJECT_NAME;
  // 不读别处的设置文件：一台服务器上有几个项目时，那可能是另一个项目的（手册 3.5.3"提交服务的设置"）。副本目录名就是项目名。
  const base = basename(root).toLowerCase();
  return SLUG.test(base) ? base : null;
}

export async function snapshot({ root, repo, executor, project = null, io, log = true, env = process.env }) {
  const errors = [];
  const now = io.now();
  const nowMs = Date.parse(now);
  const name = projectName(io, root, repo, project, env);

  // 1. Cezar 运行（只有云端版）
  let runs = [];
  if (executor === "cloud") {
    try {
      runs = pickRuns(await io.cezarRuns(), nowMs);
    } catch (error) {
      errors.push("Cezar：" + clip(error?.message, 100));
    }
  }

  // 2. git：任务分支、stage-0
  const has = (ref) => safe(() => (io.git(["rev-parse", "-q", "--verify", ref + "^{commit}"]), true), false);
  const hasIntegration = has("refs/remotes/origin/integration");
  const branches = [];
  const wts = safe(() => taskWorktrees(io.git(["worktree", "list", "--porcelain"])), null);
  if (wts === null) errors.push("git worktree：读不到");
  const logOf = (range) => io.git(["log", "--format=%h%x1f%cI%x1f%s", "-n", "40", range]).split("\n").filter(Boolean).map((l) => {
    const [sha, at, subject] = l.split("\x1f");
    return { sha: clip(sha, 12), at: isTime(at) ? new Date(at).toISOString() : null, subject: clip(subject) };
  });
  const pathOf = new Map();
  for (const { path, branch } of (wts ?? []).slice(0, 8)) {
    pathOf.set(branch, path);
    const base = branch === "stage-0" || !hasIntegration ? "refs/remotes/origin/main" : "refs/remotes/origin/integration";
    const row = { branch, base: base.replace("refs/remotes/", ""), commits: [], changed: 0, untracked: 0, lastChangeAt: null };
    try {
      row.commits = logOf(base + "..refs/heads/" + branch).slice(0, 20);
    } catch {
      errors.push(branch + " 的提交：读不到");
    }
    const st = safe(() => countStatus(io.git(["status", "--porcelain"], path)));
    if (st) {
      row.changed = st.changed;
      row.untracked = st.untracked;
      row.lastChangeAt = newestChange(io, path, st.paths);
    } else errors.push(branch + " 的工作树：读不到");
    branches.push(row);
  }

  // 3. 地基
  const plan = safe(() => io.read(join(repo, "docs", "plan.md")), "");
  const names = planSegments(plan);
  const stage0 = has("refs/heads/stage-0");
  const fCommits = stage0 ? safe(() => logOf("refs/remotes/origin/main..refs/heads/stage-0"), []) : [];
  const parsed = parseSegments([...fCommits].reverse());
  const totalSource = parsed.total ? "commits" : names.length ? "plan" : "default";
  const segments = {
    total: Math.max(parsed.total ?? (names.length || 5), parsed.done.length ? Math.max(...parsed.done.map((d) => d.n)) : 0),
    totalSource, done: parsed.done, names,
  };
  const fRun = runs.find((r) => r.workflow === "foundation-delivery") ?? null;
  const s0Row = branches.find((b) => b.branch === "stage-0") ?? null;
  const pushed = stage0 && safe(() => io.git(["rev-parse", "refs/heads/stage-0"]).trim() === io.git(["rev-parse", "refs/remotes/origin/stage-0"]).trim(), false);
  let fPhase = "implement";
  let fStep = null;
  let fFinished = null;
  let fActive = false;
  if (executor === "cloud") {
    if (fRun) {
      fStep = fRun.step;
      fActive = ACTIVE.has(fRun.status);
      if (TAIL.has(fStep)) fPhase = "tail";
      if (!fActive) fFinished = FAILED.test(fRun.status) ? "failed" : "success";
    }
  } else if (stage0) {
    const clean = s0Row ? s0Row.changed + s0Row.untracked === 0 : true;
    if (pushed && clean) {
      fFinished = "success";
    } else {
      fActive = Boolean(s0Row) || fCommits.length > 0;
      if (pushed) {
        fPhase = "tail";
        fStep = "pr";
      }
    }
  }
  // 驾驶舱外的地基返修（云端）：驾驶舱再提交 foundation-delivery 起不到已有的 stage-0 上，返修在驾驶舱外跑。最近一次 foundation-delivery
  // 已经结束，而 stage-0 在它结束之后还有新提交、或工作树里有比它更晚改过的文件，就算返修中。手动跑的、foundation-fix.mjs 跑的都算
  // （返修工作树也是项目副本的工作树，分支同样是 stage-0）；foundation-fix.mjs 的 state.json 在，就读出走到哪一步、走到终点没有。
  let fix = null;
  if (executor === "cloud" && fRun && !fActive && isTime(fRun.endedAt) && stage0) {
    const endMs = Date.parse(fRun.endedAt);
    const after = fCommits.filter((c) => isTime(c.at) && Date.parse(c.at) > endMs);
    const dirtyAfter = Boolean(s0Row && s0Row.changed + s0Row.untracked > 0 && isTime(s0Row.lastChangeAt) && Date.parse(s0Row.lastChangeAt) > endMs);
    if (after.length > 0 || dirtyAfter) {
      const tree = pathOf.get("stage-0");
      const state = tree ? safe(() => JSON.parse(io.read(join(tree, "local", "foundation-fix", "state.json")))) : null;
      const trail = Array.isArray(state?.trail) ? state.trail : [];
      const last = typeof trail[trail.length - 1]?.node === "string" ? trail[trail.length - 1].node : null;
      fix = {
        since: fRun.endedAt, count: after.length, commits: after.slice(0, 20),
        lastActivityAt: [after[0]?.at, dirtyAfter ? s0Row.lastChangeAt : null].filter(isTime).sort().pop() ?? null,
        tool: state ? "foundation-fix" : "manual", step: last ? clip(last, 40) : null,
        finished: last === "ok" ? "success" : last === "blocked" ? "failed" : null,
      };
      fActive = !fix.finished;
      fFinished = fix.finished;
      fStep = fix.step;
      fPhase = fix.step && TAIL.has(fix.step) ? "tail" : "implement";
    }
  }
  const lastCommitAt = parsed.done.length ? parsed.done.map((d) => d.at).filter(isTime).sort().pop() ?? null : fCommits[0]?.at ?? null;
  const lastActivityAt = fix ? fix.lastActivityAt : [lastCommitAt, s0Row?.lastChangeAt].filter(isTime).sort().pop() ?? null;
  const foundation = (stage0 || fRun) ? {
    segments, run: fRun, phase: fPhase, step: fStep, active: fActive, finished: fFinished, pushed, lastActivityAt, fix,
    next: FOUNDATION_PATH.slice(Math.max(0, FOUNDATION_PATH.indexOf(fPhase === "tail" ? (FOUNDATION_PATH.includes(fStep) ? fStep : "review") : "implement"))),
  } : null;

  // 4. 批次台账
  let batch = null;
  if (io.exists(join(repo, ".ai", "bin", "status.mjs"))) {
    try {
      const out = JSON.parse(io.status(executor, name));
      if (out && out.batch) batch = out;
    } catch {
      errors.push("批次状态：读不到");
    }
  }

  // 4b. F 阶段总览：侧边栏看整个 F 阶段，不只当前批次。计划里每个业务板块一行：当前批次有的照当前批次；
  //     没有的按别的批次台账里最近的一次记（合并过就是已合并；停在搁置、熔断、跳过就是"推迟到下一批"）；哪个台账都没有就是"未开始"。
  if (batch && executor === "cloud" && name) {
    const planned = (safe(() => JSON.parse(io.read(join(repo, "docs", "modules.json"))).modules, []) ?? [])
      .map((m) => m?.id).filter((id) => typeof id === "string" && id !== "foundation");
    const dir = join(io.home, "cezar-state", name);
    const others = (safe(() => io.list(dir), []) ?? [])
      .filter((f) => /^[a-z0-9]+(?:-[a-z0-9]+)*\.json$/.test(f) && f !== batch.batch + ".json")
      .map((f) => safe(() => JSON.parse(io.read(join(dir, f))), null))
      .filter((l) => l && Array.isArray(l.modules))
      .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
    const current = new Map((batch.rows ?? []).filter((r) => r.kind !== "event").map((r) => [r.ref, r]));
    batch.rows = [
      ...(batch.rows ?? []).filter((r) => r.kind === "event"),
      ...planned.map((ref) => {
        if (current.has(ref)) return current.get(ref);
        const seen = others.map((l) => l.modules.find((m) => m?.ref === ref)).filter(Boolean);
        const merged = seen.find((m) => m.status === "merged");
        if (merged) return { ref, kind: "carried", cls: "merged", rawStatus: "merged", attempt: merged.attempt ?? 0, prNumber: merged.prNumber ?? null, since: null };
        if (seen.length) return { ref, kind: "module", cls: "deferred", rawStatus: seen[0].status, attempt: seen[0].attempt ?? 0, prNumber: seen[0].prNumber ?? null, since: null };
        return { ref, kind: "module", cls: "todo", rawStatus: "todo", attempt: 0, prNumber: null, since: null };
      }),
      ...[...current.values()].filter((r) => !planned.includes(r.ref)),
    ];
    batch.view = "stage";
  }
  // 4c. 托管接手：~/cezar-state/<项目>/handling.state.json 里登记（名字里带点，status.mjs 不会把它当台账）的板块（{"<板块>": {"note": "…", "since": "…"}}），台账里是搁置也显示"AI 处理中"，
  //     不再算"等你"。接手的会话登记、处理完删掉；文件读不到就照台账原样。
  if (batch && executor === "cloud" && name) {
    const handling = safe(() => JSON.parse(io.read(join(io.home, "cezar-state", name, "handling.state.json"))), null);
    if (handling && typeof handling === "object") {
      batch.rows = (batch.rows ?? []).map((r) => (r.kind !== "event" && r.cls === "parked" && handling[r.ref]
        ? { ...r, cls: "handling", note: typeof handling[r.ref].note === "string" ? handling[r.ref].note.slice(0, 60) : null }
        : r));
    }
  }

  // 5. 估算
  let work = null;
  if (batch) {
    const sizes = safe(() => JSON.parse(io.read(join(repo, "docs", "modules.json"))).modules, []) ?? [];
    const sizeOf = (ref) => sizes.find((m) => m?.id === ref)?.estimate ?? null;
    const modules = (batch.rows ?? []).filter((r) => r.kind !== "event").map((r) => {
      const run = runs.find((x) => x.workflow === "module-delivery" && ACTIVE.has(x.status) && x.task.includes(r.ref));
      return { ref: r.ref, state: r.cls, step: run?.step ?? null, size: sizeOf(r.ref), cause: r.cause ?? null };
    });
    const open = modules.some((m) => ["pending", "running", "reconcile", "parked", "deferred", "todo", "handling"].includes(m.state));
    work = {
      kind: "F", id: "F:" + batch.batch, startedAt: isTime(batch.startedAt) ? batch.startedAt : now, modules,
      parallel: executor === "cloud" ? Number(env.CEZ_MAX_ACTIVE) || 2 : 1,
      finished: modules.length && !open ? (modules.some((m) => m.state === "blocked") ? "partial" : "success") : null,
    };
    batch.finished = work.finished;
  } else if (fix) {
    // 返修的提交写的是"地基返修：…"，没有分段可估：只照实写已经跑了多久和返修提交数，不估完成时间，也不进地基的估算记录（不是同一种活）
    work = { kind: "E1fix", id: "E1fix:" + fRun.id, startedAt: fix.since, finished: fix.finished, commits: fix.count };
  } else if (foundation && (foundation.active || foundation.finished)) {
    const firstSha = fCommits[fCommits.length - 1]?.sha ?? "local";
    work = {
      // 本地版没有运行记录：开始时间按第一次提交往前推一段（第一段是在那次提交之前写的）；还没有提交就按现在
      kind: "E1", id: "E1:" + (fRun?.id ?? firstSha),
      startedAt: fRun?.startedAt ?? (fCommits.length && isTime(fCommits[fCommits.length - 1].at)
        ? new Date(Date.parse(fCommits[fCommits.length - 1].at) - DEFAULTS.E1.segmentMin * 60000).toISOString() : now),
      segments, phase: fPhase, step: fStep, finished: foundation.finished,
      endedAt: executor === "cloud" ? fRun?.endedAt ?? null : lastCommitAt,
    };
  }
  let estimate = null;
  if (work?.kind === "E1fix") {
    const elapsed = Math.round(Math.max(0, nowMs - Date.parse(work.startedAt)) / 6000) / 10;
    estimate = {
      kind: "E1fix", id: work.id, startedAt: work.startedAt, logged: false, logNote: "fix-not-estimated", initial: null,
      live: { elapsedMin: elapsed, activeMin: elapsed, waitingMin: 0, fraction: null, p50At: null, p80At: null }, history: null, overdue: false, fixCommits: work.commits,
    };
  } else if (work) {
    const logFile = executor === "cloud"
      ? (name ? join(io.home, "cezar-state", name, "estimates.jsonl") : null)
      : join(root, "local", "estimates", "estimates.jsonl");
    const files = executor === "cloud"
      ? safe(() => io.list(join(io.home, "cezar-state")).map((d) => join(io.home, "cezar-state", d, "estimates.jsonl")), []).filter((f) => io.exists(f))
      : [logFile].filter((f) => io.exists(f));
    const records = files.flatMap((f) => safe(() => parseLog(io.read(f)), []));
    const waiting = Boolean(fRun && WAITING.has(fRun.status)) || runs.some((r) => r.workflow === "module-delivery" && WAITING.has(r.status));
    const out = estimateStep(records, work, nowMs, { waiting });
    // logged：这件事有没有进估算记录（记录里已有它，或这次写进去了）；没进的，logNote 说为什么
    let wrote = false;
    let logNote = !log ? "off" : !logFile ? "no-project" : out.skipped ?? null;
    if (log && logFile && out.lines.length) {
      try {
        io.append(logFile, out.lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
        wrote = true;
      } catch {
        errors.push("估算记录：写不进去");
        logNote = "write-failed";
      }
    }
    const logged = Boolean(log && logFile && (wrote || out.state.start));
    estimate = {
      kind: work.kind, id: work.id, startedAt: work.startedAt, logged, logNote: logged ? null : logNote,
      initial: out.initial, live: out.live, history: { n: out.cal.n, rateMedian: out.cal.rateMedian },
      overdue: !work.finished && nowMs > Date.parse(out.initial.p80At),
      // 搁置的板块按要重做算进剩余量，但等你的那段时间估不出来：有几个，预计时间就不含它们等你的时间
      humanWait: work.kind === "F" && !work.finished ? work.modules.filter((m) => m.state === "parked" && m.cause !== "ai-deferred").length : 0,
    };
  }

  const snap = {
    schema: SCHEMA,
    executor,
    project: name ?? clip(basename(root), 60),
    generatedAt: now,
    stage: batch ? "F" : "E",
    roadmap: {
      steps: ROADMAP,
      current: roadmapIndex({
        batch, foundationActive: Boolean(foundation?.active), foundationFailed: foundation?.finished === "failed" && !hasIntegration,
        foundationSeen: Boolean(foundation) || hasIntegration,
      }),
    },
    health: health({ work, batch, run: fRun, lastActivityAt, nowMs }),
    foundation,
    estimate,
    runs,
    branches,
    batch,
    errors,
  };
  snap.line = textLine(snap);
  return snap;
}

export function parseArgs(argv) {
  const opts = { repo: null, project: null, api: null, executor: null, text: false, log: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--text") opts.text = true;
    else if (a === "--json") continue;
    else if (a === "--no-log") opts.log = false;
    else if (a === "--repo" || a === "--project" || a === "--api" || a === "--executor") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) return { error: a + " 后面要跟一个值" };
      opts[a.slice(2)] = v;
    } else return { error: "不认识的参数：" + a };
  }
  if (opts.project !== null && !SLUG.test(opts.project)) return { error: "--project 只能是小写字母、数字和短横线" };
  if (opts.executor !== null && opts.executor !== "cloud" && opts.executor !== "local") return { error: "--executor 只能是 cloud 或 local" };
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    console.error("progress: " + opts.error + "\n用法：node .ai/bin/progress.mjs [--repo <项目副本>] [--project <项目名>] [--api <Cezar 地址>] [--executor cloud|local] [--no-log] [--text]");
    process.exit(2);
  }
  const root = resolve(opts.repo ?? join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
  const executor = opts.executor ?? safe(() => readFileSync(join(root, ".ai", "executor"), "utf8").trim(), null) ?? "cloud";
  // 本地版：git 和台账读执行副本 local/run/（D3 建）；还没有就读主副本
  const run = join(root, "local", "run");
  const repo = executor === "local" && existsSync(join(run, ".git")) ? run : root;
  const snap = await snapshot({ root, repo, executor, project: opts.project, io: defaultIo({ root, repo, api: opts.api }), log: opts.log });
  process.stdout.write(opts.text ? snap.line + "\n" : JSON.stringify(snap, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
