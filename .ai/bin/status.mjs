// 一行状态（M6B 2.21）：读批次台账（有就读）、GitHub、认领看板和基础设施事件，输出一行摘要；--json 输出细节（含每个条目一行的 rows），兼作交接快照（7.2）。
//   node .ai/bin/status.mjs [--batch <批次>] [--project <项目名>] [--json] [--executor cloud|local]
// 只读：不写任何文件，不调 GitHub 的写接口，不执行工作树里的任何脚本（认领看板直接用 GitHub 的只读内容接口读 ops-board 分支的 board.json）。台账读不到（例如在你的电脑上查云端项目）不报错，只给 GitHub 上的数字（摘要写 ledger none）。
// 台账里的文字、PR 标题、事件文件字段都当数据：摘要里只放任务名、数字、类别和固定词，不抄备注原文（备注只进 --json 且截 80 字）。
// 退出码：0 输出了摘要；1 台账文件存在但读不出或不合法；2 用法错误。
// 状态映射（A 卷 2.5 的状态表）：A 卷再加状态名时在 CLOUD_STATUS、LOCAL_STATUS 里加行；不认识的归 unknown，算需要关注。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readLedger, workingParents } from "./batch-state.mjs";
import { allowsDirectMain, readTier } from "../../.github/scripts/tier.mjs";

export const CLOUD_STATUS = Object.freeze({
  pending: "pending", submitting: "running", running: "running", external: "running", merged: "merged",
  parked: "parked", "needs-human": "parked", blocked: "blocked", skipped: "skipped", reconcile: "reconcile",
});
export const LOCAL_STATUS = Object.freeze({
  待开工: "pending", 进行中: "running", 外部处理中: "running", 已合并: "merged", 搁置: "parked", 熔断: "blocked", 跳过: "skipped", 待对账: "reconcile",
});
export const INFRA_WINDOW_MS = 60 * 60 * 1000;
const EVIDENCE_PREFIX = "merge-evidence:";
const LOCAL_EVIDENCE_PREFIX = "合并凭据缺：";
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA = /^[a-f0-9]{40}$/;

const clip = (text, length) => String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, length);
const isTime = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));

// 停因码：云端在台账的 parkCause，本地在备注里的 park=<码>；不认识的一律当 other。ai-deferred 是"AI 已决定先往后放，不用你回"。
const PARK_CAUSE = /^(?:contract-missing|schema-change|spec-suspect|type-sync|infra|ai-deferred|judge-ask|judge-error|other|must-human:[1-7])$/;
export const parkCauseOf = (value) => (typeof value === "string" && PARK_CAUSE.test(value) ? value : "other");
export const waitsForYou = (row) => row?.cls === "parked" && row.cause !== "ai-deferred";

// ───────── 台账读取 → 统一的行 ─────────

function reconcileInfo(ref, attempt, text, localEvidence) {
  const reason = String(text ?? "");
  const evidence = localEvidence ? reason.startsWith(LOCAL_EVIDENCE_PREFIX) : reason.startsWith(EVIDENCE_PREFIX);
  if (evidence) {
    const rest = reason.slice(localEvidence ? LOCAL_EVIDENCE_PREFIX.length : EVIDENCE_PREFIX.length).trim();
    const why = clip(rest.split(/[:：\s]/)[0], 40);
    return { kind: "evidence", note: "待核对：" + ref + "，合并凭据缺：" + why };
  }
  return { kind: "mismatch", note: "待对账：" + ref + " 第 " + attempt + " 次尝试（" + clip(reason, 80) + "）" };
}

// 云端：batch-state.mjs 的 readLedger（v1 自动升级、校验）。返回 { batch, planSha, startedAt, rows }。
export function rowsFromCloud(ledger) {
  const working = workingParents(ledger);
  const rows = [...ledger.modules, ...(ledger.repairs ?? [])].map((entry) => {
    const kind = ["module", "carried", "repair", "child", "event"].includes(entry.kind) ? entry.kind : "unknown";
    // 搁置后开了子任务的板块（handling child:<子任务>）：AI 还在处理，按"在跑"显示，备注写子任务。
    const child = working.has(entry.ref) ? entry.handling.slice("child:".length) : null;
    const cls = child ? "running" : CLOUD_STATUS[entry.status] ?? "unknown";
    const attempt = Number.isSafeInteger(entry.attempt) ? entry.attempt : null;
    const row = {
      ref: String(entry.ref ?? entry.id ?? ""), kind, cls, rawStatus: String(entry.status ?? ""), attempt,
      prNumber: Number.isSafeInteger(entry.prNumber) && entry.prNumber > 0 ? entry.prNumber : null,
      branch: typeof entry.expectedBranch === "string" ? entry.expectedBranch : null,
      since: (cls === "parked" ? entry.parkedAt : cls === "reconcile" ? entry.reconcileSince : null) ?? null,
      attemptStartedAt: [...(entry.history ?? [])].reverse().map((item) => item?.endedAt).find(isTime) ?? ledger.startedAt ?? null,
      reconcile: null, note: clip(child ? "子任务 " + child + " 在做（搁置后自动处理）" : entry.reason ?? entry.waitReason ?? "", 80),
      cause: cls === "parked" ? parkCauseOf(entry.parkCause) : null,
      child,
    };
    if (cls === "reconcile") row.reconcile = reconcileInfo(row.ref, attempt ?? 1, entry.reconcileReason, false);
    return row;
  });
  return { batch: ledger.batch, planSha: ledger.planSha ?? null, startedAt: ledger.startedAt ?? null, rows };
}

const splitRow = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((part) => part.trim().replace(/\\\|/g, "|"));

// 本地：module.md 第三节的 Markdown 表，按表头名取列。
export function rowsFromLocal(text, batch) {
  const lines = String(text).split(/\r?\n/);
  const startedAt = /开始：\s*(\S+)/.exec(lines.find((line) => line.includes("开始：")) ?? "")?.[1] ?? null;
  const planSha = /计划提交：\s*([a-f0-9]{40})/.exec(String(text))?.[1] ?? null;
  const headerAt = lines.findIndex((line) => line.trim().startsWith("|") && line.includes("任务"));
  if (headerAt < 0) throw new Error("The local ledger has no table header");
  const header = splitRow(lines[headerAt]);
  const column = (name) => header.indexOf(name);
  for (const required of ["任务", "状态"]) if (column(required) < 0) throw new Error("The local ledger table lacks the column " + required);
  const rows = [];
  for (const line of lines.slice(headerAt + 1)) {
    if (!line.trim().startsWith("|") || /^\|\s*:?-{2,}/.test(line.trim())) continue;
    const cells = splitRow(line);
    const get = (name) => (column(name) >= 0 ? (cells[column(name)] ?? "") : "");
    const ref = get("任务");
    if (ref === "") continue;
    const note = get("备注");
    const cls = LOCAL_STATUS[get("状态")] ?? "unknown";
    const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
    let kind = "unknown";
    if (/^integration@[0-9a-f]{12}$/.test(ref)) kind = "event";
    else if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*@(?:[0-9a-f]{12}|manual-[1-9][0-9]*)$/.test(ref)) kind = "repair";
    else if (slug.test(ref)) kind = note.startsWith("承接") ? "carried" : "module";
    const attemptText = get("尝试");
    const attempt = /^[1-9][0-9]*$/.test(attemptText) ? Number(attemptText) : 1;
    const prText = get("PR").replace("#", "").trim();
    const waitSince = get("等待集成起始");
    const row = {
      ref, kind, cls, rawStatus: get("状态"), attempt,
      prNumber: /^[1-9][0-9]*$/.test(prText) ? Number(prText) : null,
      branch: get("分支") || null,
      since: isTime(waitSince) && (cls === "parked" || cls === "reconcile") ? waitSince : null,
      attemptStartedAt: startedAt, reconcile: null, note: clip(note, 80),
      cause: cls === "parked" ? parkCauseOf(/(?:^|[\s；;，,])park=([a-z0-9:-]+)/.exec(note)?.[1]) : null,
    };
    if (cls === "reconcile") row.reconcile = reconcileInfo(ref, attempt, note, true);
    rows.push(row);
  }
  return { batch, planSha, startedAt, rows };
}

// ───────── 基础设施事件 ─────────

// 60 分钟内、类别以 infra- 开头、其后没有同一 pr 与 sha 的 recovered 事件的 classified 行（新的在前）。
export function recentInfraEvents(events, nowMs) {
  const list = (Array.isArray(events) ? events : []).filter((event) => event && typeof event === "object" && Number.isFinite(Date.parse(event.at)));
  return list
    .filter((event) => event.event === "classified" && typeof event.class === "string" && event.class.startsWith("infra-"))
    .filter((event) => { const age = nowMs - Date.parse(event.at); return age >= -60_000 && age <= INFRA_WINDOW_MS; })
    .filter((event) => !list.some((other) => other.event === "recovered" && other.pr === event.pr && other.sha === event.sha && Date.parse(other.at) >= Date.parse(event.at)))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((event) => ({ class: clip(event.class, 20), pr: Number.isSafeInteger(event.pr) ? event.pr : null, sha: SHA.test(event.sha ?? "") ? event.sha : null, at: event.at, minutesAgo: Math.max(0, Math.floor((nowMs - Date.parse(event.at)) / 60000)) }));
}

// ───────── 计数 ─────────

// rows 的 githubMerged 为真：当前尝试的 PR 已在 GitHub 合并（主程序查出来填，纯函数不碰网络）。
// 返回 summary（--json 的主体）；oneLine 再把它写成一行。
export function summarize({ rows = [], prs = { open: [] }, claims = null, events = [], now, ledger = null, github = { errors: 0 } } = {}) {
  const nowMs = Date.parse(now);
  const boards = rows.filter((row) => row.kind === "module" || row.kind === "carried");
  const merged = (row) => row.cls === "merged" || row.githubMerged === true;
  const counts = {
    merged: boards.filter(merged).length, total: boards.length,
    carried: rows.filter((row) => row.kind === "carried").length,
    repairs: rows.filter((row) => row.kind === "repair" || row.kind === "child").length, repairsMerged: rows.filter((row) => (row.kind === "repair" || row.kind === "child") && merged(row)).length,
    pending: rows.filter((row) => ["module", "repair", "child"].includes(row.kind) && row.cls === "pending" && !merged(row)).length,
    // 台账说在跑、GitHub 上当前尝试的 PR 已合并的行，算已合并（并计入 outside-merged），不再算在跑。
    running: rows.filter((row) => ["module", "repair", "child"].includes(row.kind) && row.cls === "running" && !merged(row)).length,
    parked: rows.filter((row) => row.cls === "parked").length,
    blocked: rows.filter((row) => row.kind !== "event" && row.cls === "blocked").length,
    skipped: rows.filter((row) => row.kind !== "event" && row.cls === "skipped").length,
    reconcile: rows.filter((row) => row.cls === "reconcile").length,
    outsideMerged: rows.filter((row) => row.githubMerged === true && row.cls !== "merged").length,
    unknown: rows.filter((row) => row.cls === "unknown" || row.kind === "unknown").length,
  };
  const waiting = rows.filter((row) => row.cls === "parked" || row.cls === "reconcile");
  const parked = rows.filter((row) => row.cls === "parked").map((row) => ({ task: row.ref, note: row.note ?? "", since: row.since ?? null }));
  const reconcile = rows.filter((row) => row.cls === "reconcile").map((row) => ({ ref: row.ref, attempt: row.attempt ?? null, kind: row.reconcile?.kind ?? "mismatch", note: row.reconcile?.note ?? "待对账：" + row.ref }));
  const evidence = reconcile.filter((item) => item.kind === "evidence").length;
  const waits = waiting.map((row) => ({ ref: row.ref, since: row.since })).sort((a, b) => a.ref.localeCompare(b.ref));
  const withSince = waits.filter((item) => isTime(item.since)).sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
  const oldestWait = withSince.length > 0
    ? { ref: withSince[0].ref, hours: Math.max(0, Math.floor((nowMs - Date.parse(withSince[0].since)) / 3600000)), since: withSince[0].since }
    : waits.length > 0 ? { ref: waits[0].ref, hours: null, since: null } : null;
  const recent = recentInfraEvents(events, nowMs);
  const attention = [];
  for (const item of reconcile) {
    attention.push(item.kind === "evidence"
      ? item.note + "；用 ledger.sh amend " + item.ref + " --accept-evidence --reason \"<一句话>\" 认可，或 amend " + item.ref + " --set status=skipped 放弃"
      : item.note);
  }
  if (counts.outsideMerged > 0) attention.push("台账没记已合并、但当前尝试的 PR 已在 GitHub 合并：" + rows.filter((row) => row.githubMerged === true && row.cls !== "merged").map((row) => row.ref).join("、"));
  if (recent.length > 0) attention.push("基础设施红：" + recent[0].class + " " + recent[0].minutesAgo + " 分钟前");
  if (counts.unknown > 0) attention.push("有台账行的状态或写法认不出（" + counts.unknown + " 行）");
  if (github.errors > 0) attention.push("GitHub 上有 " + github.errors + " 处读不出，已合并数可能偏低");
  return {
    batch: ledger?.batch ?? null, status: attention.length > 0 ? "attention" : "ok", counts,
    parked, reconcile, evidencePending: evidence, oldestWait, attention,
    claims: claims ?? [], openPrs: prs.open ?? [], infra: { recent }, now,
  };
}

const minute = (iso) => new Date(iso).toISOString().slice(0, 16) + "Z";

// 一行摘要。有台账：<批次> ok|attention | merged x/y | [carried n |] [repairs m/n |] running n | parked n [名单] | [oldest-wait 名 Nh |] blocked n | skipped n | reconcile n | outside-merged n | infra … | at …
// 没有台账：<交付分支> ledger none | [attention |] open-prs n | claims n | infra … | at …
export function oneLine(summary, { ledgerNone = false, branch = "integration" } = {}) {
  const infra = summary.infra.recent.length > 0 ? "infra " + summary.infra.recent[0].class + " " + summary.infra.recent[0].minutesAgo + "m ago" : "infra ok";
  const at = "at " + minute(summary.now);
  if (ledgerNone) {
    return [branch + " ledger none", ...(summary.status === "attention" ? ["attention"] : []), "open-prs " + summary.openPrs.length,
      "claims " + (summary.claimsKnown === false ? "?" : summary.claims.length), infra, at].join(" | ");
  }
  const c = summary.counts;
  const parked = "parked " + c.parked + (summary.parked.length > 0 ? " [" + summary.parked.map((item) => item.task).join(", ") + "]" : "");
  const wait = summary.oldestWait ? ["oldest-wait " + summary.oldestWait.ref + " " + (summary.oldestWait.hours === null ? "n/a" : summary.oldestWait.hours + "h")] : [];
  return [
    summary.batch + " " + summary.status, "merged " + c.merged + "/" + c.total,
    ...(c.carried > 0 ? ["carried " + c.carried] : []), ...(c.repairs > 0 ? ["repairs " + c.repairsMerged + "/" + c.repairs] : []),
    "running " + c.running, parked, ...wait, "blocked " + c.blocked, "skipped " + c.skipped,
    "reconcile " + c.reconcile + (summary.evidencePending > 0 ? "（待核对 " + summary.evidencePending + "）" : ""),
    "outside-merged " + c.outsideMerged, infra, at,
  ].join(" | ");
}

// ───────── 主程序 ─────────

function defaultIo(root) {
  const run = (file, args) => execFileSync(file, args, { cwd: root, encoding: "utf8", timeout: 60_000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  return {
    root, env: process.env, home: process.env.HOME ?? homedir(), now: () => new Date().toISOString(),
    git: (args) => run("git", args).trim(), show: (spec) => run("git", ["show", spec]), gh: (args) => run("gh", args),
  };
}

function parseArgs(argv) {
  const options = { json: false, batch: null, project: null, executor: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (["--batch", "--project", "--executor"].includes(arg)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) return { error: arg + " 需要一个值" };
      options[arg.slice(2)] = value;
    } else return { error: "不认识的参数：" + clip(arg, 40) };
  }
  if (options.batch !== null && !SLUG.test(options.batch)) return { error: "批次名只能是小写字母、数字和连字符" };
  if (options.project !== null && !SLUG.test(options.project)) return { error: "项目名只能是小写字母、数字和连字符" };
  if (options.executor !== null && !["cloud", "local"].includes(options.executor)) return { error: "--executor 只能是 cloud 或 local" };
  return { options };
}

function newestFile(dir, pattern) {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((name) => pattern.test(name)).map((name) => ({ name, time: statSync(join(dir, name)).mtimeMs }));
  files.sort((a, b) => b.time - a.time || (a.name < b.name ? -1 : 1));
  return files[0]?.name ?? null;
}

// 找台账文件：cloud 取 ~/cezar-state/<项目>/ 下最新的（或 --batch 指定的），local 取 local/batch/ 下最新的 *-ledger.md。approvals.mjs 也用它。
export function findLedger({ io, options, executor }) {
  if (executor === "cloud") {
    // 项目名：参数、环境变量，否则是副本目录名（服务器上 ~/projects/<项目名>，手册 3.5.3"提交服务的设置"）。不读别处的设置文件：一台服务器
    // 上有几个项目时，那可能是另一个项目的。
    let project = options.project ?? io.env.CEZAR_PROJECT_NAME ?? null;
    const state = join(io.home, "cezar-state");
    if (project === null && SLUG.test(basename(io.root)) && existsSync(join(state, basename(io.root)))) project = basename(io.root);
    if (project === null || !SLUG.test(project)) return null;
    const dir = join(state, project);
    const name = options.batch !== null ? options.batch + ".json" : newestFileNotSummary(dir);
    return name && existsSync(join(dir, name)) ? { file: join(dir, name), kind: "cloud" } : null;
  }
  const dir = join(io.root, "local", "batch");
  const name = options.batch !== null ? options.batch + "-ledger.md" : newestFile(dir, /^[a-z0-9]+(?:-[a-z0-9]+)*-ledger\.md$/);
  return name && existsSync(join(dir, name)) ? { file: join(dir, name), kind: "local", batch: name.replace(/-ledger\.md$/, "") } : null;
}

function newestFileNotSummary(dir) {
  return newestFile(dir, /^(?!.*-summary\.json$)[a-z0-9]+(?:-[a-z0-9]+)*\.json$/);
}

function safe(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function readEvents(io) {
  const common = safe(() => io.git(["rev-parse", "--git-common-dir"]));
  if (!common) return [];
  const file = resolve(io.root, common, "cezar-infra-events.jsonl");
  if (!existsSync(file)) return [];
  const events = [];
  for (const line of readFileSync(file, "utf8").split("\n").filter((text) => text.trim() !== "").slice(-500)) {
    const event = safe(() => JSON.parse(line));
    if (event && event.v === 1) events.push(event);
  }
  return events;
}

// 认领看板（M6A 2.6）：GitHub 上 ops-board 分支的 board.json，只用 GitHub 的只读内容接口直接读，不执行工作树里的任何脚本（claim.mjs 在任务分支上可以被改）。
// 格式见 plan/M6/PLAN-A.md 任务 2.6 阶段 1 第 2 条：{ version: 1, claims: [没释放的认领…], released: […], seq, mergeLocks }；格式变了在 parseBoardClaims 同步。
// 返回认领数组；看板还没建（404）是空数组；读不出（没权限、网络、格式不对）返回 null（摘要写 claims ?）。
const BOARD_ENDPOINT = "repos/{owner}/{repo}/contents/board.json?ref=ops-board";

export function parseBoardClaims(text, nowMs = Date.now()) {
  const board = JSON.parse(String(text));
  if (!board || typeof board !== "object" || board.version !== 1 || !Array.isArray(board.claims)) throw new Error("board.json 格式不对");
  return board.claims.filter((claim) => claim && typeof claim === "object" && !claim.releasedAt).map((claim) => {
    const expires = Date.parse(claim.expiresAt);
    return {
      id: clip(claim.id, 40), module: clip(claim.module, 60), kind: clip(claim.kind, 12), branch: clip(claim.branch, 100), holder: clip(claim.holder, 100),
      expiresAt: Number.isFinite(expires) ? new Date(expires).toISOString() : null, expired: Number.isFinite(expires) ? expires < nowMs : null,
      pr: Number.isSafeInteger(claim.pr) && claim.pr > 0 ? claim.pr : null,
    };
  });
}

function readClaims(io, nowMs) {
  let raw;
  try {
    raw = io.gh(["api", "--method", "GET", BOARD_ENDPOINT]);
  } catch (error) {
    return /HTTP 404/.test(String(error?.stderr ?? error?.message ?? "")) ? [] : null;
  }
  return safe(() => {
    const response = JSON.parse(raw);
    if (response?.encoding !== "base64" || typeof response.content !== "string") return null;
    return parseBoardClaims(Buffer.from(response.content, "base64").toString("utf8"), nowMs);
  }, null);
}

// 返回 { branch, sha, prs: { open }, errors }；每一行是否在 GitHub 合并写在 row.githubMerged 上。
function readGithub(io, rows, ledgerStartedAt) {
  const tier = safe(() => (io.tier ? io.tier() : readTier("origin/main", { git: io.git, show: io.show })), "high");
  const branch = allowsDirectMain(tier) ? "main" : "integration";
  const sha = safe(() => io.git(["rev-parse", "origin/" + branch]));
  let errors = 0;
  const list = (args) => {
    try {
      const value = JSON.parse(io.gh(args));
      return Array.isArray(value) ? value : (errors++, null);
    } catch {
      errors++;
      return null;
    }
  };
  const open = (list(["pr", "list", "--state", "open", "--base", branch, "--limit", "100", "--json", "number,headRefName,headRefOid,isDraft"]) ?? [])
    .map((pr) => ({ number: pr.number, branch: clip(pr.headRefName, 100), head: pr.headRefOid, draft: pr.isDraft === true }));
  for (const row of rows) {
    if (row.cls === "merged" || (row.kind !== "module" && row.kind !== "repair")) continue;
    if (row.prNumber !== null) {
      try {
        const pr = JSON.parse(io.gh(["pr", "view", String(row.prNumber), "--json", "number,state,mergedAt,headRefOid"]));
        if (pr?.state === "MERGED" && isTime(pr.mergedAt)) row.githubMerged = true;
      } catch {
        errors++;
      }
    } else if (row.branch) {
      const merged = list(["pr", "list", "--head", row.branch, "--state", "merged", "--limit", "20", "--json", "number,mergedAt"]);
      const since = Date.parse(row.attemptStartedAt ?? ledgerStartedAt ?? "");
      if (merged && Number.isFinite(since) && merged.some((pr) => isTime(pr.mergedAt) && Date.parse(pr.mergedAt) > since)) row.githubMerged = true;
    }
  }
  return { branch, sha: SHA.test(sha ?? "") ? sha : null, open, errors };
}

export function main(argv = process.argv.slice(2), { io = null, out = (text) => process.stdout.write(text), err = (text) => process.stderr.write(text) } = {}) {
  const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  io ??= defaultIo(root);
  const parsed = parseArgs(argv);
  if (parsed.error) {
    err("status: " + parsed.error + "\n");
    return 2;
  }
  const { options } = parsed;
  const executor = options.executor ?? safe(() => readFileSync(join(io.root, ".ai", "executor"), "utf8").trim());
  if (executor !== "cloud" && executor !== "local") {
    err("status: 读不出执行器（.ai/executor）：加 --executor cloud 或 --executor local\n");
    return 2;
  }
  let ledger = null;
  const found = findLedger({ io, options, executor });
  if (found) {
    try {
      ledger = found.kind === "cloud" ? rowsFromCloud(readLedger(found.file)) : rowsFromLocal(readFileSync(found.file, "utf8"), found.batch);
      ledger.file = basename(found.file);
    } catch (error) {
      err("status: 台账 " + basename(found.file) + " 读不出或不合法：" + clip(error?.message, 100) + "\n");
      return 1;
    }
  }
  const now = io.now();
  const rows = ledger?.rows ?? [];
  const github = readGithub(io, rows, ledger?.startedAt);
  const claims = readClaims(io, Date.parse(now));
  const summary = summarize({ rows, prs: { open: github.open }, claims, events: readEvents(io), now, ledger, github });
  summary.claimsKnown = claims !== null;
  const line = oneLine(summary, { ledgerNone: ledger === null, branch: github.branch });
  if (options.json) {
    out(JSON.stringify({
      batch: ledger?.batch ?? null, startedAt: ledger?.startedAt ?? null, executor, status: summary.status, counts: summary.counts, parked: summary.parked, reconcile: summary.reconcile,
      oldestWait: summary.oldestWait, attention: summary.attention, planSha: ledger?.planSha ?? null, baseline: { branch: github.branch, sha: github.sha },
      claims: summary.claims, openPrs: summary.openPrs, infra: summary.infra,
      sources: { ledger: ledger?.file ?? null, claims: claims !== null ? "ops-board" : null, prsAt: github.errors === 0 ? now : null },
      generatedAt: now, line,
      // 每个条目一行（仪表盘逐行画；progress.mjs 原样转出）：只放名字、类别、编号和时间，不放备注原文
      rows: rows.map((r) => ({ ref: r.ref, kind: r.kind, cls: r.cls, rawStatus: r.rawStatus, attempt: r.attempt, prNumber: r.prNumber, since: r.since, cause: r.cause ?? null })),
    }, null, 2) + "\n");
  } else {
    out(line + "\n");
  }
  return 0;
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) process.exitCode = main();
