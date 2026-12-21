// 预览 schema 槽位的工作流入口（M5 3.2 第 3 步）：preview-slots-apply.yml 与 preview-slots-reap.yml 调用它。
//
//   node .github/scripts/preview-slots-entry.mjs apply    workflow_run 触发：上游是 preview slots request（build 或 release），或 trusted preview status（drain）
//   node .github/scripts/preview-slots-entry.mjs reap     schedule 或 workflow_dispatch 触发：drain 一次，写回收回执
//
// 铁律：校验没有全部通过之前，一次数据库调用都不做（connectPreview 都不调）。校验不过只在作业摘要里写原因并正常结束（退出 0），不发状态、不连库。
// 请求只是提示：产物 slot-request 里的 PR 号与头 SHA 一律用 API 重新核实（同仓库、打开、目标 integration、头 SHA 相等），分类用可信基线上的候选树重算；
// 请求工作流不检出也不运行 PR 的任何内容。PR 头只作 Git 对象取回，只当数据读（迁移文件内容经 safeMigration 与 migrationProblem 核对）。
//
// 导入无副作用：不读环境变量、不起子进程、不读写文件、不连库；全部外部依赖（Git、GitHub 接口、数据库层、时间）都从参数传入，默认值只在命令行入口里接上。
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { MIGRATIONS_DIR, classify, migrationName } from "./change-classes.mjs";
import { SEED_FILE, collectBatches } from "./migrate-schema.mjs";
import * as database from "./preview-slots-db.mjs";
import { FREED_SET, statusText } from "./preview-slots-db.mjs";
import { DEFAULT_CONFIG, plan, summarize } from "./preview-slots.mjs";
import { collectPrFacts, migrationProblem } from "./release-preview.mjs";
import { defaultIo, findTrustedBase, readOnlyFetchConfig } from "./trusted-release.mjs";

const SHA = /^[0-9a-f]{40}$/;
const PR_NUMBER = /^[1-9][0-9]{0,8}$/;
const REQUEST_WORKFLOW = "preview-slots-request.yml";
const STATUS_WORKFLOW = "e2e-status.yml";
const E2E_PATH = ".github/workflows/e2e.yml";
const ACTIVE_RUN = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
const REQUEST_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review", "closed"]);
const REQUEST_KEYS = ["action", "beforeSha", "headSha", "pr"];
export const SCHEMA_CONTEXT = "preview-schema";
export const CAPACITY_CONTEXT = "preview-slots-capacity";
export const REAP_CONTEXT = "preview-slots-reap";
// 已用比例达到这个值（百分比）就算过了告警线（手册容量表：已用 75%）。
export const ALERT_USED_PERCENT = 75;
const MAX_ATTEMPTS = 3;
const short = (sha) => String(sha).slice(0, 7);

// 校验不通过：不连库，作业摘要写原因，正常结束。
export class Rejected extends Error {
  constructor(code, text) {
    super(text);
    this.name = "Rejected";
    this.code = code;
  }
}

// 写进状态描述与摘要的错误原因：只用固定句子、SQLSTATE 或代码，不带数据库或接口返回的原文（可能含主机名或数据）。
const FIXED_PREFIXES = ["Check the configured", "Check effective", "Create the preview roles", "Revoke ", "Remove preview", "Make the preview", "Preview slot registry"];
export function safeReason(error) {
  if (error?.name === "RegistryConflict") return "registry busy, run again";
  if (typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)) return "SQLSTATE " + error.code;
  if (typeof error?.message === "string" && FIXED_PREFIXES.some((prefix) => error.message.startsWith(prefix))) return error.message;
  return "unexpected error";
}

// ───────── 上游核验（不连库） ─────────

function lookup(io, endpoint, paginate = false) {
  try {
    return io.api(endpoint, paginate);
  } catch {
    throw new Rejected("api-unavailable", "Could not read " + endpoint.split("?")[0] + " from GitHub; nothing was changed.");
  }
}

// event 是 workflow_run 事件的内容。返回 { kind: "request", request } 或 { kind: "drain" }；任一不符抛 Rejected。
export function verifyUpstream({ env, event, io }) {
  const repo = env.GITHUB_REPOSITORY;
  const run = event?.workflow_run;
  if (typeof repo !== "string" || repo === "" || !run || typeof run !== "object") throw new Rejected("no-event", "No workflow_run event to check.");
  if (event.repository?.full_name !== repo || run.repository?.full_name !== repo || run.head_repository?.full_name !== repo) {
    throw new Rejected("foreign-repository", "The upstream run does not belong to this repository.");
  }
  const requestWorkflow = lookup(io, "actions/workflows/" + REQUEST_WORKFLOW);
  const statusWorkflow = lookup(io, "actions/workflows/" + STATUS_WORKFLOW);
  const path = String(run.path ?? "").split("@")[0];
  if (Number.isSafeInteger(requestWorkflow.id) && run.workflow_id === requestWorkflow.id) {
    if (path !== ".github/workflows/" + REQUEST_WORKFLOW) throw new Rejected("wrong-path", "The upstream run is not from " + REQUEST_WORKFLOW + ".");
    if (run.event !== "pull_request_target") throw new Rejected("wrong-event", "The upstream run was not started by pull_request_target.");
    if (run.conclusion !== "success") throw new Rejected("wrong-conclusion", "The upstream run did not succeed.");
    if (!Number.isSafeInteger(run.id)) throw new Rejected("no-run-id", "The upstream run has no id.");
    const artifacts = lookup(io, "actions/runs/" + run.id + "/artifacts?per_page=100", true).flatMap((page) => page?.artifacts ?? []);
    if (artifacts.length !== 1 || artifacts[0]?.name !== "slot-request" || artifacts[0]?.expired === true) {
      throw new Rejected("bad-artifact", "The upstream run must have exactly one artifact, slot-request.");
    }
    let raw;
    try {
      raw = io.downloadArtifact(run.id, "slot-request", "slot-request.json");
    } catch {
      throw new Rejected("bad-artifact", "Could not read the slot-request artifact.");
    }
    return { kind: "request", request: parseRequest(raw) };
  }
  if (Number.isSafeInteger(statusWorkflow.id) && run.workflow_id === statusWorkflow.id) {
    if (path !== ".github/workflows/" + STATUS_WORKFLOW) throw new Rejected("wrong-path", "The upstream run is not from " + STATUS_WORKFLOW + ".");
    if (run.event !== "workflow_run") throw new Rejected("wrong-event", "The upstream run was not started by workflow_run.");
    return { kind: "drain" };
  }
  throw new Rejected("unknown-workflow", "The upstream run is not one of the two workflows this job listens to.");
}

// 请求产物只含 { pr, action, headSha, beforeSha }。形状不对一律拒绝。
export function parseRequest(raw) {
  const plain = raw !== null && typeof raw === "object" && !Array.isArray(raw);
  const keys = plain ? Object.keys(raw).sort() : [];
  const ok = plain && keys.length === REQUEST_KEYS.length && keys.every((key, index) => key === REQUEST_KEYS[index]) &&
    Number.isSafeInteger(raw.pr) && PR_NUMBER.test(String(raw.pr)) && REQUEST_ACTIONS.has(raw.action) && SHA.test(raw.headSha ?? "") &&
    (raw.beforeSha === "" || raw.beforeSha === null || SHA.test(raw.beforeSha));
  if (!ok) throw new Rejected("bad-request", "The slot-request artifact does not have the expected shape.");
  return { pr: raw.pr, action: raw.action, headSha: raw.headSha, beforeSha: raw.beforeSha || null };
}

// 用 API 核实 PR；返回 { number, state, headSha, headRef, baseRef, sameRepo }。读不到抛 Rejected。
function readPr(io, number, repo) {
  const pr = lookup(io, "pulls/" + number);
  return {
    number, state: pr.state, headSha: pr.head?.sha, headRef: pr.head?.ref, baseRef: pr.base?.ref,
    sameRepo: pr.head?.repo?.full_name === repo && pr.base?.repo?.full_name === repo,
  };
}

// ───────── 把可信基线与 PR 变成"重放要用的东西"（不连库） ─────────

// 返回 { ok: true, prep } 或 { ok: false, pending: true, text }（没有可信基线：等）或 { ok: false, text }（不建槽位，给头 SHA 发 failure）。
// prep：{ baseSha, batches, prFiles, seed, owner, classId }。
export function prepareBuild({ number, headSha, headRef, io, deps }) {
  const fail = (text) => ({ ok: false, text });
  try {
    io.git("fetch", "--no-tags", "origin", "+refs/pull/" + number + "/head:refs/preview-slots/pr-" + number);
    if (io.git("rev-parse", "--verify", "refs/preview-slots/pr-" + number + "^{commit}") !== headSha) return fail("stale-head");
  } catch {
    return fail("head-not-fetchable");
  }
  let found;
  try {
    io.git("fetch", "--no-tags", "origin", "+refs/heads/integration:refs/remotes/origin/integration");
    const tip = io.git("rev-parse", "--verify", "refs/remotes/origin/integration^{commit}");
    const chain = io.git("rev-list", "--first-parent", "-n", "25", tip).split("\n").filter(Boolean);
    // 以 integration 当前头起找（含它自己：它的 integration-schema 已经成功就直接用它做基线）。findTrustedBase 跳过第 0 项，所以前面补一个。
    found = deps.findTrustedBase([tip, ...chain], io);
  } catch {
    return fail("baseline-lookup-failed");
  }
  if (!found) return { ok: false, pending: true, text: "no trusted integration baseline" };
  let collected;
  try {
    collected = deps.collectPrFacts({ headSha, baseBranch: "integration", headBranch: headRef, prNumber: number, sameRepo: true, deliveryBranch: "integration", target: found.base }, io);
  } catch {
    return fail("candidate-tree-failed");
  }
  if (collected.conflict) return fail("merge-conflict target=" + short(found.base));
  const cls = deps.classify(collected.facts);
  if (!cls.ok) {
    const first = cls.details?.[0];
    return fail(first ? first.code + " class=" + first.classId : "unclassified target=" + short(found.base));
  }
  const migrations = collected.changes.filter(({ path }) => path.startsWith(MIGRATIONS_DIR));
  // 基线（可信的 B）已有的迁移在候选树里被修改、删除、改名或改模式：不建槽位。
  const touched = migrations.find(({ status }) => status !== "A");
  if (touched) return fail("history-changed file=" + touched.path.slice(MIGRATIONS_DIR.length));
  const bad = deps.migrationProblem({ changes: collected.changes, existing: collected.existing, tree: collected.tree, bootstrap: false, io });
  if (bad !== null) return fail("bad-migration file=" + bad);
  const foreign = migrations.find(({ path }) => cls.owner == null || migrationName.exec(path.slice(MIGRATIONS_DIR.length))?.[2] !== cls.owner);
  if (foreign) return fail("migration-owner file=" + foreign.path.slice(MIGRATIONS_DIR.length));
  let batches;
  let seed;
  try {
    batches = deps.collectBatches(found.prefix);
    seed = io.show(batches[0].sha + ":" + SEED_FILE);
  } catch {
    return fail("baseline-unreadable");
  }
  let prFiles;
  try {
    prFiles = migrations.map(({ path }) => ({ name: path.slice(MIGRATIONS_DIR.length), source: io.show(collected.tree + ":" + path) }));
  } catch {
    return fail("candidate-unreadable");
  }
  return { ok: true, prep: { baseSha: found.base, batches, prFiles, seed, owner: cls.owner ?? null, classId: cls.classId } };
}

// ───────── 外部事实：e2e 运行状态与 PR 状态 ─────────

// 某个头 SHA 上 e2e.yml 的运行：任一在跑（queued、in_progress、waiting、requested、pending）为 active，查到了而都结束为 idle，查询失败为 unknown（保留槽位）。
export function runStatus(io, sha) {
  try {
    const response = io.api("actions/runs?head_sha=" + sha + "&per_page=100");
    if (!Array.isArray(response?.workflow_runs)) return "unknown";
    const e2e = response.workflow_runs.filter((run) => String(run.path ?? "").split("@")[0] === E2E_PATH);
    return e2e.some((run) => ACTIVE_RUN.has(run.status)) ? "active" : "idle";
  } catch {
    return "unknown";
  }
}

// known：已经核实过的 PR（number → readPr 的结果）。其余登记表里出现的 PR 现查；查不到的不放进 map（plan 里表示"没有核实过"）。
export function collectFacts({ state, event, io, repo, known = new Map() }) {
  const runs = new Map();
  for (const slot of state.slots) {
    if (slot.state !== "free" && slot.sha && !runs.has(slot.sha)) runs.set(slot.sha, runStatus(io, slot.sha));
  }
  const prs = new Map();
  const numbers = new Set([...state.slots.filter((slot) => slot.state !== "free").map((slot) => slot.pr), ...state.pending.map((entry) => entry.pr), ...(event.pr ? [event.pr] : [])]);
  const details = new Map();
  for (const number of numbers) {
    let pr = known.get(number);
    if (!pr) {
      try {
        pr = readPr(io, number, repo);
      } catch {
        continue;
      }
    }
    if (typeof pr.state !== "string" || !SHA.test(pr.headSha ?? "")) continue;
    prs.set(number, { open: pr.state === "open", headSha: pr.headSha });
    details.set(number, pr);
  }
  return { runs, prs, details };
}

// ───────── 数据库阶段 ─────────

async function withDatabase(ctx, work) {
  const client = await ctx.db.connectPreview({ env: ctx.env });
  await client.connect();
  try {
    await ctx.db.assertPreviewIsolation(client);
    return await work(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

// 读状态 → 查外部事实 → plan → applyPlan；登记表被并发改了就重来（最多 3 次）。
async function planAndApply(ctx, client, event, known) {
  for (let attempt = 1; ; attempt += 1) {
    const state = await ctx.db.readState(client);
    const facts = collectFacts({ state, event, io: ctx.io, repo: ctx.env.GITHUB_REPOSITORY, known });
    const now = ctx.now();
    const result = plan(state, { now, event, runs: facts.runs, prs: facts.prs, config: ctx.config });
    try {
      const applied = await ctx.db.applyPlan(client, result, { now, pendingBefore: state.pending });
      return { state, facts, now, result, applied };
    } catch (error) {
      if (error?.name !== "RegistryConflict" || attempt >= MAX_ATTEMPTS) throw error;
      await ctx.sleep(1000 * attempt);
    }
  }
}

function post(ctx, sha, state, description, context = SCHEMA_CONTEXT) {
  ctx.io.postStatus({ sha, state, context, description: statusText(description) });
}

// plan 给出的状态：同一 SHA 多条时只发最后一条。
function postPlanStatuses(ctx, statuses) {
  const last = new Map();
  for (const entry of statuses) last.set(entry.sha, entry);
  for (const entry of last.values()) post(ctx, entry.sha, entry.state, entry.description);
}

// 落地 plan 里的每一个 rebuild（drain 一次可能分配多个槽位）。prepared：sha → prepareBuild 的结果（build 事件已经算过）。
async function runRebuilds(ctx, client, outcome, prepared) {
  const lines = [];
  for (const rebuild of outcome.result.rebuilds ?? []) {
    let prep = prepared.get(rebuild.sha);
    if (!prep) {
      // 由 pending 里的头分配到的槽位（drain）：现在才准备它的候选树与迁移。
      const pr = outcome.facts.details.get(rebuild.pr);
      prep = pr?.sameRepo && pr.state === "open" && pr.headSha === rebuild.sha
        ? prepareBuild({ number: rebuild.pr, headSha: rebuild.sha, headRef: pr.headRef, io: ctx.io, deps: ctx.deps })
        : { ok: false, text: "stale-head" };
    }
    if (!prep.ok) {
      // 不建了：槽位置回 free（并清空），头 SHA 上发 failure（没有可信基线时发 pending）。
      await ctx.db.applyPlan(client, { updates: [{ slot: rebuild.slot, expect: { state: "building", generation: rebuild.generation }, set: { ...FREED_SET } }], pending: [], capacityEvent: null }, { now: ctx.now() })
        .catch(() => undefined);
      post(ctx, rebuild.sha, prep.pending ? "pending" : "failure", prep.text);
      lines.push("- " + rebuild.slot + " " + short(rebuild.sha) + ": not built (" + prep.text + ")");
      continue;
    }
    const built = await ctx.db.rebuildSlot(client, { slot: rebuild.slot, generation: rebuild.generation, pr: rebuild.pr, sha: rebuild.sha, now: ctx.now(), ...prep.prep });
    if (built.superseded) {
      lines.push("- " + rebuild.slot + " " + short(rebuild.sha) + ": superseded by a newer registry change");
      continue;
    }
    post(ctx, built.status.sha, built.status.state, built.status.description);
    lines.push("- " + rebuild.slot + " " + short(rebuild.sha) + ": " + built.status.state + " (" + built.status.description + ")");
  }
  return lines;
}

// 新的容量事件：在 main 头上发一次 preview-slots-capacity 失败状态（同一小时只算一次，由登记表的 events 保证）。
function announceCapacity(ctx, outcome) {
  if (!outcome.applied.newCapacityEvent || !outcome.result.capacityEvent) return [];
  post(ctx, ctx.env.GITHUB_SHA, "failure", outcome.result.capacityEvent.summary, CAPACITY_CONTEXT);
  return ["- capacity: " + outcome.result.capacityEvent.summary];
}

const releasedCount = (result) => result.updates.filter((update) => update.set.state === "free").length;

// ───────── apply ─────────

function requireSwitch(env) {
  if (env.PREVIEW_SCHEMA_MODE !== "slots") throw new Rejected("switch-off", "PREVIEW_SCHEMA_MODE is not slots; nothing to do.");
  if (env.GITHUB_REF !== "refs/heads/main") throw new Rejected("not-main", "This job only runs from the main branch.");
  // 容量事件与回收回执发在 main 头上、状态的目标链接指向这次运行：两者都要在连库之前就核实存在。
  if (!/^\d+$/.test(env.GITHUB_RUN_ID ?? "") || !SHA.test(env.GITHUB_SHA ?? "")) throw new Rejected("no-run", "The run id or the main head is missing.");
}

// 返回 { outcome: "rejected" | "done" | "failed", reason?, lines }。校验不过（Rejected）与"不建槽位"的失败状态都在连库之前。
export async function runApply(ctx) {
  const summary = [];
  try {
    requireSwitch(ctx.env);
    const upstream = verifyUpstream({ env: ctx.env, event: ctx.event, io: ctx.io });
    const repo = ctx.env.GITHUB_REPOSITORY;
    let event = { kind: "drain" };
    const known = new Map();
    const prepared = new Map();
    if (upstream.kind === "request") {
      const { request } = upstream;
      const pr = readPr(ctx.io, request.pr, repo);
      if (!pr.sameRepo) throw new Rejected("fork-pr", "The pull request does not come from this repository.");
      known.set(request.pr, pr);
      if (pr.baseRef !== "integration") throw new Rejected("wrong-base", "The pull request does not target integration.");
      if (request.action === "closed") {
        if (pr.state !== "closed") throw new Rejected("not-closed", "A release request arrived for a pull request that is not closed.");
        event = { kind: "release", pr: request.pr, sha: request.headSha, before: request.beforeSha };
      } else {
        if (pr.state !== "open") throw new Rejected("not-open", "A build request arrived for a pull request that is not open.");
        if (pr.headSha !== request.headSha) throw new Rejected("stale-request", "The request is stale: the pull request head moved on.");
        event = { kind: "build", pr: request.pr, sha: request.headSha, before: request.beforeSha };
        const prep = prepareBuild({ number: request.pr, headSha: request.headSha, headRef: pr.headRef, io: ctx.io, deps: ctx.deps });
        if (!prep.ok) {
          // 不建槽位：头 SHA 上发 failure（或没有可信基线时发 pending），e2e 立即读到，不是空等。
          post(ctx, request.headSha, prep.pending ? "pending" : "failure", prep.text);
          summary.push("No slot built for " + short(request.headSha) + ": " + prep.text);
          return finish(ctx, summary, { outcome: "done", reason: prep.text });
        }
        prepared.set(request.headSha, prep);
      }
    }
    summary.push("Event: " + event.kind + (event.pr ? " pr=" + event.pr + " head=" + short(event.sha) : ""));
    try {
      const lines = await withDatabase(ctx, async (client) => {
        const outcome = await planAndApply(ctx, client, event, known);
        postPlanStatuses(ctx, outcome.result.statuses);
        const out = [...announceCapacity(ctx, outcome), ...(await runRebuilds(ctx, client, outcome, prepared))];
        out.unshift("Plan: " + outcome.result.updates.length + " update(s), " + (outcome.result.rebuilds ?? []).length + " rebuild(s), " + releasedCount(outcome.result) + " released");
        return out;
      });
      summary.push(...lines);
    } catch (error) {
      // 连库之后才出的错：已知头 SHA 的 build 事件在它上面发 failure，免得 e2e 空等；作业以失败结束。
      const reason = safeReason(error);
      if (event.kind === "build") post(ctx, event.sha, "failure", "preview slot error: " + reason);
      summary.push("Failed: " + reason);
      return finish(ctx, summary, { outcome: "failed", reason });
    }
    return finish(ctx, summary, { outcome: "done" });
  } catch (error) {
    if (error instanceof Rejected) {
      summary.push("Rejected (" + error.code + "): " + error.message);
      return finish(ctx, summary, { outcome: "rejected", reason: error.code });
    }
    summary.push("Failed: " + safeReason(error));
    return finish(ctx, summary, { outcome: "failed", reason: safeReason(error) });
  }
}

function finish(ctx, summary, result) {
  ctx.io.summary(["## Preview slots", "", ...summary, ""].join("\n"));
  return { ...result, lines: summary };
}

// ───────── reap ─────────

// drain 一次（回收可回收的槽位、把等待的头分配到空出来的槽位并重建），每次都写一行回执并写作业摘要；
// 本次确实释放了槽位、空闲数跨过告警线、或这是手动触发时，才在 main 头上发 preview-slots-reap 状态。
export async function runReap(ctx) {
  const summary = [];
  try {
    requireSwitch(ctx.env);
    const trigger = ctx.env.GITHUB_EVENT_NAME;
    if (!["schedule", "workflow_dispatch"].includes(trigger)) throw new Rejected("wrong-event", "The reap job only runs on schedule or workflow_dispatch.");
    const lines = await withDatabase(ctx, async (client) => {
      const outcome = await planAndApply(ctx, client, { kind: "drain" }, new Map());
      postPlanStatuses(ctx, outcome.result.statuses);
      const out = [...announceCapacity(ctx, outcome), ...(await runRebuilds(ctx, client, outcome, new Map()))];
      const released = releasedCount(outcome.result);
      const previous = await ctx.db.lastReap(client);
      const after = summarize(await ctx.db.readState(client), ctx.now(), ctx.config);
      await ctx.db.recordReap(client, { now: ctx.now(), trigger, released, free: after.free, busy: after.busy, oldestLeaseMinutes: after.oldestLeaseMinutes, runId: ctx.env.GITHUB_RUN_ID });
      const over = after.total > 0 && (after.busy * 100) / after.total >= ALERT_USED_PERCENT;
      const wasOver = previous === null ? false : previous.free + previous.busy > 0 && (previous.busy * 100) / (previous.free + previous.busy) >= ALERT_USED_PERCENT;
      const crossed = over !== wasOver;
      const description = "event=" + trigger + " released=" + released + " free=" + after.free + " busy=" + after.busy + " oldest=" + (after.oldestLeaseMinutes ?? "-") + "m";
      if (trigger === "workflow_dispatch" || released > 0 || crossed) post(ctx, ctx.env.GITHUB_SHA, "success", description, REAP_CONTEXT);
      out.unshift("Reap " + description + (crossed ? " (used share crossed " + ALERT_USED_PERCENT + "%)" : "") + (trigger === "workflow_dispatch" || released > 0 || crossed ? "" : " (no status: nothing released, no threshold crossed)"));
      return out;
    });
    summary.push(...lines);
    return finish(ctx, summary, { outcome: "done" });
  } catch (error) {
    if (error instanceof Rejected) {
      summary.push("Rejected (" + error.code + "): " + error.message);
      return finish(ctx, summary, { outcome: "rejected", reason: error.code });
    }
    summary.push("Failed: " + safeReason(error));
    return finish(ctx, summary, { outcome: "failed", reason: safeReason(error) });
  }
}

// ───────── 命令行入口 ─────────

function commandLineContext(env) {
  const repo = env.GITHUB_REPOSITORY;
  const runUrl = (env.GITHUB_SERVER_URL || "https://github.com") + "/" + repo + "/actions/runs/" + env.GITHUB_RUN_ID;
  return {
    env,
    now: () => Date.now(),
    sleep: (ms) => delay(ms),
    config: DEFAULT_CONFIG,
    db: database,
    deps: { findTrustedBase, collectPrFacts, classify, migrationProblem, collectBatches },
    io: {
      // 私有仓库里检出不留凭据：取回时只给这一条命令带只读令牌（-c 配置，不落盘）。
      git: (...args) => defaultIo.git(...(args[0] === "fetch" ? [...readOnlyFetchConfig(env), ...args] : args)),
      api: defaultIo.api,
      downloadArtifact: defaultIo.downloadArtifact,
      show: defaultIo.show,
      postStatus: ({ sha, state, context, description }) => {
        execFileSync("gh", ["api", "--method", "POST", "repos/" + repo + "/statuses/" + sha, "-f", "state=" + state, "-f", "context=" + context, "-f", "target_url=" + runUrl, "-f", "description=" + description],
          { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
      },
      summary: (text) => {
        console.log(text);
        if (!env.GITHUB_STEP_SUMMARY) return;
        try {
          appendFileSync(env.GITHUB_STEP_SUMMARY, text + "\n");
        } catch {
          // 摘要写不进去不影响结果。
        }
      },
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const mode = process.argv[2];
    const ctx = commandLineContext(process.env);
    let result;
    if (mode === "apply") {
      ctx.event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
      result = await runApply(ctx);
    } else if (mode === "reap") {
      result = await runReap(ctx);
    } else {
      throw new Error("Select apply or reap.");
    }
    if (result.outcome === "failed") process.exitCode = 1;
  } catch (error) {
    console.error(safeReason(error));
    process.exitCode = 1;
  }
}
