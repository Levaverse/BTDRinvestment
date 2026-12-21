// 合并前发布预演（2.3a 阶段 2）：合并之前就回答"若合并到当前目标，发布链会把它认成哪一类、还缺什么"。
// 守卫、预览证据、发布链读同一张类别表（change-classes.mjs）；这里对类别都按 phase: "release" 跑同一套规则（main 同步按计划走 "pr"，来源不得过期），
// 假设合并者是获授权的维护者（谁真正合并、有没有审查，由发布链与阶段 4 的合并入口核验）。不是必过检查。
//
// 用法（仓库根）：
//   node .github/scripts/release-preview.mjs pr <头SHA> <目标分支> <头分支> <PR编号>
//     工作流用（guard.yml 的 preview 作业，运行 main 上的这份代码）：重新取目标分支当前头 T，PR 头 H 须已在本地仓库里；
//     候选树由 git merge-tree --write-tree T H 得到（squash 与 merge commit 同一棵树）。结果写 $GITHUB_OUTPUT 的 state、summary
//     （summary 只含英文代码与编号，去掉控制字符、只留 [A-Za-z0-9:/#._=+ -]、截到 140 字），中文完整说明写 $GITHUB_STEP_SUMMARY。
//     环境变量 SAME_REPO=true 表示 PR 头在本仓库。自身出错也写 state=failure，并以 0 退出（预演不得拖累 guard 运行的结论）。
//   node .github/scripts/release-preview.mjs --pr <编号>
//     维护者本机用（gh 已登录）：重新取目标与 PR 头，重算同一棵候选树，打印类别、原因，并用 trusted-release.mjs 的 checkEvidence 报告"证据已具备/尚缺"。
//   node .github/scripts/release-preview.mjs --pr <编号> --print-approval [--review] [--merged <合并提交SHA>]
//     打印一条可直接粘贴进 main 的 .github/release-approvals.json 的批准记录（地基修订，M5-D04=B 的兜底）。
//     --review：记录带 review: { context, headSha, runId }，指向 PR 头上 independent-review 的运行（要求审查通过且是 strict 清单；极简、标准档由合并脚本签发时用）。
//     --merged：对已经合入的修订，用该提交的第一父与树生成（极简档先合修订、后追加记录）。
//     退出码：0 已打印；1 出错；4 同键冲突（approval-record-conflict，打印 approval-record-conflict pr=<n>）；5 记录已落地（approval-record-exists，同一绑定，不输出记录）。
//   node .github/scripts/release-preview.mjs release-check <头SHA>
//     发布 PR（目标 main、头 integration）的 .github 判定（2.15）：guard.yml 的 decide 用它，release 路由用同一个函数 checkReleasePr。
//     目标不取事件里的快照（pull_request.base.sha），而是每次重新取 origin 上 main 的当前头 T，再用 T 与头算候选合并；T 写进 $GITHUB_OUTPUT 的 target=（发布 PR 的 guard
//     状态描述 `release target=<T>` 由它而来，使绿灯绑定"对哪个 main 头算的"；main 之后再前进，旧灯与新头对不上，见 releaseGuardTarget）。通过退出 0，否则打印原因退出 1。
//     判定代码与目标取自 main 的同一个提交：工作区检出的必须就是刚取到的 T（guard.yml 的 decide 先取 main 的当前头再检出它），不是就拒绝（code-not-current），免得旧代码给新目标签发。
//   node .github/scripts/release-preview.mjs --make-sync <序号>
//     维护者本机（2.15）：从 origin/integration 切出 sync/main-<序号>，只带上 origin/main 最新提交里"只能先改 main"的范围内、且与 integration 不同的文件，
//     提交说明的最后一行写 `Sync-Source: <源 main 提交>`。不推送；推送后向 integration 开 PR。
//
// 导入本文件无副作用：不读环境变量、不起子进程、不读写文件。
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyModules } from "../../.ai/bin/batch-state.mjs";
import {
  MAIN_FIRST_PATHS, MIGRATIONS_DIR, branchCandidates, classify, findApproval, isMainFirstPath, migrationName, migrationSourcesOf, parseApprovals, parseFlag, sameApprovalBinding, validTimestamp,
} from "./change-classes.mjs";
import { safeMigration } from "./migrate-schema.mjs";
import { deliveryBranchFor, readTier } from "./tier.mjs";
import { checkEvidence, collectSyncFacts, defaultIo as githubIo, hasTrustedSchemaStatus, verifyReview } from "./trusted-release.mjs";

const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,99}$/;
const PR_NUMBER = /^[1-9][0-9]{0,8}$/;
const FOUNDATION_SCHEMA = /^\d{14}_foundation_schema\.sql$/;
const APPROVALS_FILE = ".github/release-approvals.json";
const short = (sha) => sha.slice(0, 7);

export function localGit(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 ** 2, timeout: 60000, stdio: ["ignore", "pipe", "pipe"] });
}

// 写进 $GITHUB_OUTPUT 的摘要：先删控制字符（含换行、回车），再只留 [A-Za-z0-9:/#._=+ -]，截到 140 字。
export function sanitizeSummary(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, "").replace(/[^A-Za-z0-9:/#._=+ -]/g, "").trim().slice(0, 140);
}

// 中文说明里的自由文字：去控制字符与反引号，免得改动路径把说明排版弄乱。
const plain = (text) => String(text).replace(/[\u0000-\u001f\u007f-\u009f`]/g, " ");

// 目标分支当前头：每次都重新取。
export function fetchTip(branch, io) {
  io.git("fetch", "--no-tags", "origin", "refs/heads/" + branch);
  const sha = io.git("rev-parse", "--verify", "FETCH_HEAD^{commit}").trim();
  if (!SHA.test(sha)) throw new Error("Could not fetch " + branch);
  return sha;
}

// git merge-tree --write-tree：退出码 0 时输出的第一项是候选树；退出码 1 是冲突（第一项仍是树，其后是冲突的文件名）。
// --name-only -z：文件名以 NUL 分隔、不被转义。--no-messages：不要说明文字。冲突时返回 { conflict: true, files }。
export function candidateTree(target, head, io) {
  try {
    const output = io.git("merge-tree", "--write-tree", "--no-messages", "--name-only", "-z", target, head);
    const tree = output.split(/[\0\n]/)[0].trim();
    if (!SHA.test(tree)) throw new Error("git merge-tree did not return a tree");
    return { tree };
  } catch (error) {
    if (error.status === 1) return { conflict: true, files: conflictFiles(error.stdout) };
    throw error;
  }
}

function conflictFiles(stdout) {
  const files = [];
  for (const name of String(stdout ?? "").split("\0").slice(1)) {
    if (name === "") break;
    files.push(name);
  }
  return files;
}

// 说明里列出冲突（或被改动）的文件：去掉控制字符与反引号，最多列 20 个。
function fileLine(label, files) {
  if (files.length === 0) return null;
  const shown = files.slice(0, 20).map((file) => "`" + plain(file).trim() + "`");
  return label + shown.join("、") + (files.length > 20 ? " 等共 " + files.length + " 个" : "");
}

// from 到 to 之间的改动：[{ path, status, oldMode, newMode }]。路径里有控制字符一律拒绝（与 guard.mjs 同一规则）。
export function changesBetween(from, to, io) {
  const tokens = io.git("diff-tree", "-r", "--no-renames", "--raw", "-z", from, to).split("\0").filter(Boolean);
  const changes = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [oldMode, newMode, , , status] = tokens[i].slice(1).split(" ");
    const path = tokens[i + 1];
    if (/[\u0000-\u001f\u007f]/.test(path)) throw Object.assign(new Error("请移除文件路径中的控制字符。"), { code: "bad-path" });
    changes.push({ path, status, oldMode, newMode });
  }
  return changes;
}

function readOptional(io, spec) {
  try {
    return io.git("show", spec);
  } catch {
    return null;
  }
}

export function readModules(target, io) {
  const text = readOptional(io, target + ":docs/modules.json");
  if (text === null) return [];
  try {
    return verifyModules(JSON.parse(text).modules);
  } catch {
    return [];
  }
}

function readDelivered(target, io) {
  const text = readOptional(io, target + ":e2e/acceptance/delivered/foundation.json");
  try {
    return text !== null && parseFlag(text) === true;
  } catch {
    return false;
  }
}

export function timestampsAt(commit, io) {
  const names = io.git("ls-tree", "-rz", "--name-only", commit, "--", MIGRATIONS_DIR).split("\0").filter(Boolean);
  return new Set(names.map((name) => migrationName.exec(name.split("/").at(-1))?.[1]).filter(Boolean));
}

// main 上的批准记录。文件不存在算没有记录；存在但格式不对是错误。
function readApprovalRecords(io) {
  const main = fetchTip("main", io);
  const text = readOptional(io, main + ":.github/release-approvals.json");
  return text === null ? [] : parseApprovals(text).approvals;
}

// 迁移预检（不论类别）：把候选树里新增的迁移文件当数据读，不执行。按 collectBatches 同样的规则核对文件名、状态、模式、
// 时间戳，并用 safeMigration 跑一遍。第一个不合格的文件名；都合格返回 null。
// bootstrap（stage-0 目标 main）：候选树里的迁移文件必须正好一份 <时间戳>_foundation_schema.sql，按引导豁免检查，与 collectBatches 第 0 批一致。
export function migrationProblem({ changes, existing, tree, bootstrap, io }) {
  const read = (path) => io.git("show", tree + ":" + path);
  if (bootstrap) {
    const names = io.git("ls-tree", "-rz", "--name-only", tree, "--", MIGRATIONS_DIR).split("\0").filter(Boolean);
    if (names.length !== 1) return names[0]?.slice(MIGRATIONS_DIR.length) ?? "none";
    const name = names[0].slice(MIGRATIONS_DIR.length);
    try {
      if (!FOUNDATION_SCHEMA.test(name)) return name;
      // collectBatches 第 0 批同样要求：普通文件（100644 blob）、时间戳是真实存在的 UTC 时间。
      if (!io.git("ls-tree", tree, "--", names[0]).startsWith("100644 blob ") || !validTimestamp(migrationName.exec(name)?.[1] ?? "")) return name;
      safeMigration(read(names[0]), name, "test", { bootstrap: true });
    } catch {
      return name;
    }
    return null;
  }
  const seen = new Set();
  for (const change of changes) {
    if (!change.path.startsWith(MIGRATIONS_DIR)) continue;
    const name = change.path.slice(MIGRATIONS_DIR.length);
    const match = migrationName.exec(name);
    try {
      if (change.status !== "A" || change.newMode !== "100644" || !match || FOUNDATION_SCHEMA.test(name) ||
          !validTimestamp(match[1]) || existing.has(match[1]) || seen.has(match[1])) return name;
      seen.add(match[1]);
      safeMigration(read(change.path), name, "test", { bootstrap: false });
    } catch {
      return name;
    }
  }
  return null;
}

const ownerMismatch = (changes, owner) => changes.find(({ path }) =>
  path.startsWith(MIGRATIONS_DIR) && (owner === null || migrationName.exec(path.slice(MIGRATIONS_DIR.length))?.[2] !== owner));

// 发布 PR（目标 main、头 integration）的 .github 判定（2.15）：guard.yml 的 decide（release-check 命令）与预演的 release 路由共用。
// baseSha 是 main 的当前头，headSha 是 integration 的头。三条都要成立：
//   ① 两者的合并基点在 headSha 的第一父链上；
//   ② git merge-tree --write-tree 无冲突，得到候选树 C；
//   ③ C 里的 .github 与 baseSha 的完全一致——合并结果保留 main 现有的 .github。
// squash 同步（main-sync）不会把源 main 提交接进 integration 的祖先，所以只比"基点到 integration 头之间 .github 有没有变"会在第一次同步之后永远红；
// 这里比的是合并结果，integration 上的 .github 改动若都来自已同步的 main，合并结果不变，通过。
// 返回 { ok: true, tree } 或 { ok: false, code, reason, files? }；reason 里的文件名已去掉控制字符与反引号（fileLine）。code：bad-input、no-common-ancestor、common-not-first-parent、merge-conflict、github-changed。
export function checkReleasePr({ baseSha, headSha, io }) {
  const fail = (code, reason, files) => ({ ok: false, code, reason, ...(files ? { files } : {}) });
  if (!SHA.test(baseSha ?? "") || !SHA.test(headSha ?? "")) return fail("bad-input", "需要完整的目标提交号与头提交号。");
  let common;
  try {
    common = io.git("merge-base", baseSha, headSha).trim();
  } catch {
    return fail("no-common-ancestor", "目标 main 与 integration 头没有共同祖先。");
  }
  if (!io.git("rev-list", "--first-parent", headSha).split("\n").includes(common)) {
    return fail("common-not-first-parent", "目标 main 与 integration 头的共同祖先 " + short(common) + " 不在 integration 头的第一父链上。");
  }
  const merged = candidateTree(baseSha, headSha, io);
  if (merged.conflict) {
    return fail("merge-conflict", "合并会与目标 main " + short(baseSha) + " 冲突。" + (fileLine("冲突文件：", merged.files) ?? ""), merged.files);
  }
  const touched = io.git("diff-tree", "-r", "--no-renames", "--name-only", "-z", baseSha, merged.tree, "--", ".github").split("\0").filter(Boolean);
  if (touched.length > 0) {
    return fail("github-changed", "合并会改变 main 上现有的 .github（这些改动应先在 main 上改好，再同步进 integration）。" + (fileLine("涉及：", touched) ?? ""), touched);
  }
  return { ok: true, tree: merged.tree };
}

// 发布 PR 的预演，与 guard.yml 的 decide 同一口径：同仓库；PR 头就是 integration 的当前头；checkReleasePr（第一父链、无冲突、.github 不被改变）；
// 之后再核对头上的 integration-schema 是否可信（读不到状态算不可信，fail closed）。
function releaseRoute({ target, head, sameRepo, github, io }) {
  const tail = " target=" + short(target) + " head=" + short(head);
  const result = (state, summary, lines) => ({ state, summary, lines, classId: "release", owner: null, cls: null, target, head, tree: null, changes: [] });
  if (!sameRepo) return result("failure", "release-check code=not-same-repo" + tail, ["发布 PR 的头必须来自本仓库。"]);
  const tip = fetchTip("integration", io);
  if (tip !== head) {
    return result("failure", "release-check code=head-not-tip" + tail, ["PR 头 " + short(head) + " 不是 integration 的当前头 " + short(tip) + "，请等 PR 头跟上后重跑。"]);
  }
  const checked = checkReleasePr({ baseSha: target, headSha: head, io });
  if (!checked.ok) {
    const conflict = checked.code === "merge-conflict";
    return result("failure", conflict ? "conflict target=" + short(target) : "release-check code=" + checked.code + tail, ["发布 PR（`main` ← `integration`）：" + checked.reason]);
  }
  let schema = "unknown";
  try {
    schema = hasTrustedSchemaStatus(head, github) ? "trusted" : "missing";
  } catch {
    schema = "unknown";
  }
  return result(schema === "trusted" ? "success" : "failure", "release" + tail + " github=ok schema=" + schema, [
    "发布 PR（`main` ← `integration`）：合并结果保留 `main` 现有的 `.github`，无冲突；integration-schema " +
      ({ trusted: "可信", missing: "缺失或不可信", unknown: "读不到状态（按不可信处理）" })[schema] + "。",
  ]);
}

// 收集一个 PR 的预演事实（预演与 merge-gate.mjs 共用，两处看到的是同一棵候选树、同一批事实）：重新取目标分支当前头 T，算候选树 C（git merge-tree --write-tree T H），
// changes 是 T 到 C 的改动；facts 是 classify 要的事实（main 同步按计划走 phase "pr"，其余都按 release 阶段跑，合并者假设为获授权的维护者，调用方可覆盖）。
// 有冲突时返回 { conflict: true, target, head, files }。发布 PR（目标 main、头 integration）不走这里。
// target 给了就用它（merge-gate.mjs 取过一次目标头，整次判定都用这一个），不再重新取。
export function collectPrFacts({ headSha, baseBranch, headBranch, prNumber, sameRepo = true, deliveryBranch = "integration", github = githubIo, target: given }, io = { git: localGit }) {
  if (!SHA.test(headSha ?? "") || !PR_NUMBER.test(String(prNumber)) || !BRANCH.test(baseBranch ?? "") || !BRANCH.test(headBranch ?? "")) {
    throw new Error("Pass the full head SHA, the base branch, the head branch and the PR number");
  }
  const number = Number(prNumber);
  const target = given ?? fetchTip(baseBranch, io);
  io.git("cat-file", "-e", headSha + "^{commit}");
  const merged = candidateTree(target, headSha, io);
  if (merged.conflict) return { conflict: true, target, head: headSha, files: merged.files };
  const tree = merged.tree;
  const changes = changesBetween(target, tree, io);
  const bootstrap = baseBranch === "main" && headBranch === "stage-0";
  const delivered = readDelivered(target, io);
  const existing = timestampsAt(target, io);
  const candidates = branchCandidates(baseBranch, headBranch, deliveryBranch);
  const facts = {
    // main 同步按计划走 phase "pr"（来源不得过期，缺 sourceIsCurrentMain 即失败；合并者、squash 形状由发布链核验）；其余类别都按 release 阶段跑。
    phase: candidates.includes("main-sync") ? "pr" : "release", baseBranch, headBranch, sameRepo, changes, parents: [target], modules: readModules(target, io), delivered,
    // 预演假设合并者是获授权的维护者。
    mergedBy: "maintainer", mergedByAuthorized: true, isFirstRelease: bootstrap && !delivered,
    prNumber: number, headSha, resultTree: tree, existingTimestamps: existing, deliveryBranch,
  };
  const repairs = candidates.includes("foundation-repair");
  if (repairs) facts.approval = readApprovalRecords(io);
  // 破坏性迁移（阶段 5）：规则要核对声明与语句，所以把候选树里新增的迁移文件内容交给它（读不到的不给，规则按缺失拒绝）。
  if (candidates.includes("destructive-migration")) facts.migrationSources = migrationSourcesOf(changes, (path) => readOptional(io, tree + ":" + path));
  if (candidates.includes("approval-record")) {
    // 批准记录 PR：新旧两份文件的内容（读不到为 null），规则核对"只追加一条"。
    facts.approvalFiles = { before: readOptional(io, target + ":" + APPROVALS_FILE), after: readOptional(io, tree + ":" + APPROVALS_FILE) };
  }
  if (candidates.includes("main-sync")) {
    // main 同步（2.15）：来源在 PR 头提交的说明里，必须在 main 的第一父链上，候选树里每个改动路径的条目都与源提交一致，且来源没有过期（main 当前头上这些路径与源提交相同）。
    const mainTip = fetchTip("main", io);
    let chain;
    Object.assign(facts, collectSyncFacts({
      message: io.git("log", "-1", "--format=%B", headSha), merged: tree, changes, mainTip,
      mainFirstParents: () => (chain ??= new Set(io.git("rev-list", "--first-parent", mainTip).split("\n"))),
    }, io));
  }
  return { number, target, head: headSha, tree, changes, facts, candidates, bootstrap, existing, repairs, github };
}

// 预演一个 PR。返回 { state, summary, lines, classId, owner, cls, target, head, tree, changes, phase }（phase 是分类用的阶段：main 同步 "pr"，其余 "release"；冲突、发布 PR 的结果里没有）；
// 出错时抛错（调用方负责写 state=failure）。
// deliveryBranch 默认 integration；极简档一层结构（交付分支是 main）由调用方按档位传入（runWorkflowMode 读 docs/tier.md）：地基修订按 reviewBound 分类，合并后再追加批准记录（阶段 4 第 23 项）。
// requireCodeAtTarget（工作流预演传 true）：发布 PR 的预演要求工作区检出的就是刚取到的 main 当前头——判定代码与目标取自同一个提交，与 release-check 一样；
// 检出之后 main 又前进了，旧代码不给新目标报成功，而是报 code-not-current，要重跑。本机 --pr 不传（本机的工作区不必在 main 上，目标每次现取）。
export function previewPr({ headSha, baseBranch, headBranch, prNumber, sameRepo = true, deliveryBranch = "integration", github = githubIo, requireCodeAtTarget = false }, io = { git: localGit }) {
  if (!SHA.test(headSha ?? "") || !PR_NUMBER.test(String(prNumber)) || !BRANCH.test(baseBranch ?? "") || !BRANCH.test(headBranch ?? "")) {
    throw new Error("Pass the full head SHA, the base branch, the head branch and the PR number");
  }
  if (baseBranch === "main" && headBranch === "integration") {
    const target = fetchTip(baseBranch, io);
    if (requireCodeAtTarget) {
      const checkedOut = io.git("rev-parse", "--verify", "HEAD^{commit}").trim();
      if (checkedOut !== target) {
        throw Object.assign(new Error("判定代码来自 " + short(checkedOut) + "，main 的当前头是 " + short(target) + "，请重跑。"), { code: "code-not-current" });
      }
    }
    io.git("cat-file", "-e", headSha + "^{commit}");
    return releaseRoute({ target, head: headSha, sameRepo, github, io });
  }
  const collected = collectPrFacts({ headSha, baseBranch, headBranch, prNumber, sameRepo, deliveryBranch, github }, io);
  const base = { target: collected.target, head: headSha };
  if (collected.conflict) {
    return {
      state: "failure", summary: "conflict target=" + short(collected.target),
      lines: ["与目标 " + short(collected.target) + " 冲突，无法算出候选树。", fileLine("冲突文件：", collected.files)].filter(Boolean),
      classId: null, owner: null, cls: null, ...base, tree: null, changes: [],
    };
  }
  const { number, tree, changes, facts, candidates, bootstrap, existing, repairs, target } = collected;
  let cls = classify(facts);
  let recordAfterMerge = false;
  if (!cls.ok && repairs && deliveryBranch === "main" && sameRepo) {
    // 极简档：没有批准记录也能合并，先合修订、后追加记录（阶段 4 第 23 项）。
    const bound = classify({ ...facts, phase: "pr", reviewBound: true });
    if (bound.ok && bound.classId === "foundation-repair") {
      cls = bound;
      recordAfterMerge = true;
    }
  }
  const lines = [
    "目标 `" + baseBranch + "` @ " + short(target) + "，PR 头 " + short(headSha) + "，候选树 " + short(tree) + "。",
  ];
  // d1-intake（M3-B 1.9b 加的行）：目标 main 的 D1 清单 PR，不许改迁移，不做迁移预检；摘要写 release=n/a（它不进发布链）。
  const d1 = cls.ok && cls.classId === "d1-intake";
  const bad = d1 ? null : migrationProblem({ changes, existing, tree, bootstrap, io }) ??
    (cls.ok && !bootstrap ? ownerMismatch(changes, cls.owner)?.path.slice(MIGRATIONS_DIR.length) ?? null : null);
  const detail = { classId: cls.ok ? cls.classId : null, owner: cls.ok ? cls.owner : null, cls, ...base, tree, changes, phase: facts.phase };
  if (bad !== null) {
    lines.push("迁移预检不通过：`" + plain(bad) + "`（文件名、状态、模式、时间戳、业主或 SQL 内容不合规，合并后会让 collectBatches 永久失败）。");
    if (!cls.ok) lines.push(...cls.reasons.map((reason) => "类别：" + plain(reason)));
    return { state: "failure", summary: "bad-migration file=" + bad, lines, ...detail };
  }
  if (!cls.ok) {
    const first = cls.details[0];
    const summary = !first ? "unclassified target=" + short(target) + " head=" + short(headSha)
      : first.code + (["approval-record-missing", "stale-approval", "approval-record-conflict"].includes(first.code) ? " pr=" + number : " class=" + first.classId);
    lines.push("发布链不会认出这次合并" + (first ? "" : "（目标或分支名没有对得上的类别）") + "。");
    lines.push(...cls.reasons.map((reason) => "类别：" + plain(reason)));
    return { state: "failure", summary, lines, ...detail };
  }
  const label = cls.label + "（" + cls.classId + "）";
  if (recordAfterMerge) {
    lines.push("类别：" + label + "：极简档先合并修订，合并后再追加批准记录。");
    return {
      state: "success", summary: "foundation-repair record-after-merge pr=" + number + " target=" + short(target) + " head=" + short(headSha), lines, ...detail,
    };
  }
  lines.push("类别：" + label + (cls.owner ? "，迁移业主 " + cls.owner : "") + "。" + (d1 ? "它不进发布链。" : "若合并，发布链会把它认成这一类。"));
  if (cls.syncSource) lines.push("同步来源：main 提交 " + short(cls.syncSource) + "；合并后发布链用这个固定的来源认它，不再看 main 之后的变化。");
  return {
    state: "success",
    summary: cls.classId + (cls.owner ? ":" + cls.owner : "") + " target=" + short(target) + " head=" + short(headSha) + (d1 ? " release=n/a" : ""),
    lines, ...detail,
  };
}

// 批准记录。字段与顺序见 plan 第 8 项；同一绑定生成同一个 approvalId。
export function approvalRecordFor({ pr, targetSha, headSha, tree, changes, review }, io) {
  const record = {
    approvalId: "pr" + pr + "-" + targetSha.slice(0, 12),
    kind: "foundation-repair",
    pr,
    targetSha,
    baseSha: io.git("merge-base", targetSha, headSha).trim(),
    headSha,
    mergedTree: tree,
    allowedPaths: changes.map(({ path }) => path).sort(),
    migrationMode: changes.some(({ path }) => path.startsWith(MIGRATIONS_DIR)) ? "foundation-append" : "none",
    // 极简、标准档：带上审查证据（independent-review 的运行），发布链核对时回指它（第 23 项）。
    ...(review ? { review: { context: "independent-review", headSha: review.headSha, runId: review.runId } } : {}),
  };
  parseApprovals(JSON.stringify({ approvals: [record] }));
  return record;
}

// 要不要打印、能不能打印这条记录：{ code: 0|1|4|5, text, record? }。
export function printApproval({ pr, targetSha, headSha, tree, changes, headBranch, baseBranch, modules, existingTimestamps, sameRepo = true, review }, io) {
  // 先过与预演相同的迁移预检（文件名、状态、模式、时间戳、SQL）：不合规的迁移不签发记录，免得记录落地后 collectBatches 永久失败。
  const bad = migrationProblem({ changes, existing: existingTimestamps ?? new Set(), tree, bootstrap: false, io });
  if (bad !== null) return { code: 1, text: "迁移预检不通过：" + plain(bad) + "；不签发批准记录。" };
  const record = approvalRecordFor({ pr, targetSha, headSha, tree, changes, review }, io);
  const records = readApprovalRecords(io);
  const existing = findApproval(records, { pr, targetSha });
  if (existing) {
    return sameApprovalBinding(existing, record)
      ? { code: 5, text: "approval-record-exists pr=" + pr }
      : { code: 4, text: "approval-record-conflict pr=" + pr };
  }
  const facts = {
    phase: "release", baseBranch, headBranch, sameRepo, changes, parents: [targetSha], modules, delivered: true, deliveryBranch: baseBranch,
    mergedBy: "maintainer", mergedByAuthorized: true, prNumber: pr, headSha, resultTree: tree, existingTimestamps, approval: [record],
  };
  const cls = classify(facts);
  if (!cls.ok || cls.classId !== "foundation-repair") {
    return { code: 1, text: "这个 PR 配上批准记录也不会被认成地基修订：" + (cls.ok ? cls.classId : cls.reasons.slice(0, 3).join("；")) };
  }
  return { code: 0, text: JSON.stringify(record, null, 2), record };
}

// 批准记录追加进 main 之前的绑定校验（merge-gate 的批准记录 PR 门禁用，与签发、发布链是同一套算法）：对记录里的原 PR——
//   ① 来自本仓库，目标分支是这一档的交付分支（极简档 main、其余 integration）；
//   ② 按签发时的 printApproval 在原 PR 的（目标、候选树或合并提交、改动）上重算：迁移预检、重算记录、带这条记录跑 classify 要得到地基修订；
//   ③ 重算出的记录与待追加的记录逐字段相同（approvalId、kind、pr、targetSha、baseSha、headSha、mergedTree、allowedPaths、migrationMode；review 回指另由审查核验管，不在这里比）。
// 同一键 (pr, targetSha) 在 main 上已有记录（printApproval 退出 4、5）也不放行：已落地的不再追加，绑定别的头或树的要另开 PR。返回 { ok, reason }。
export function checkRecordBinding({ added, reviewed, targetSha, tree, changes, deliveryBranch, repository }, io) {
  const fail = (reason) => ({ ok: false, reason });
  if (reviewed.head?.repo?.full_name !== repository) return fail("not-same-repo");
  if (reviewed.base?.ref !== deliveryBranch) return fail("wrong-target");
  const outcome = printApproval({
    pr: added.pr, targetSha, headSha: added.headSha, tree, changes, headBranch: reviewed.head.ref, baseBranch: reviewed.base.ref,
    modules: readModules(targetSha, io), existingTimestamps: timestampsAt(targetSha, io), sameRepo: true,
  }, io);
  if (outcome.code !== 0) return fail("sign-" + outcome.code);
  const same = outcome.record.approvalId === added.approvalId && sameApprovalBinding({ ...outcome.record, review: undefined }, { ...added, review: undefined });
  return same ? { ok: true } : fail("fields-differ");
}

function stepSummary(result) {
  const title = result.state === "success" ? "release-preview：成功" : "release-preview：失败";
  return ["## " + title, "", "摘要代码：`" + sanitizeSummary(result.summary) + "`", "", ...result.lines.map((line) => "- " + line), ""].join("\n");
}

// 业务分支的交付目标：按 main 上 docs/tier.md 的档位（极简档是 main，其余 integration）。读不出档位（文件缺失、损坏、不止一行、值不认识）就报错：
// 预演不替合并入口猜档位，猜错会把极简档的 PR 说成"不适用"、把两层的说成别的类别；调用方把它写成预演失败（摘要 tier-unavailable），合并入口读不出同样拒绝。
function deliveryBranchOf(io) {
  const main = fetchTip("main", io);
  try {
    return deliveryBranchFor(readTier(main, io));
  } catch (error) {
    throw Object.assign(new Error("无法读取 main 上的档位（docs/tier.md）：" + plain(error.message)), { code: "tier-unavailable" });
  }
}

function writeResult(result, env) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, "state=" + result.state + "\nsummary=" + sanitizeSummary(result.summary) + "\n");
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, stepSummary(result));
}

// 工作流入口：任何出错都写 state=failure，退出码保持 0。
function runWorkflowMode(args, env) {
  let result;
  try {
    const [headSha, baseBranch, headBranch, prNumber] = args;
    result = previewPr({ headSha, baseBranch, headBranch, prNumber, sameRepo: env.SAME_REPO === "true", deliveryBranch: deliveryBranchOf({ git: localGit }), requireCodeAtTarget: true });
  } catch (error) {
    result = {
      state: "failure", summary: ["bad-path", "tier-unavailable", "code-not-current"].includes(error.code) ? error.code : "preview-error", lines: ["预演自身出错：" + plain(error.message).slice(0, 300)],
    };
  }
  try {
    writeResult(result, env);
  } catch (error) {
    console.error("could not write the preview result: " + plain(error.message));
  }
}

function usage() {
  console.error([
    "用法：node .github/scripts/release-preview.mjs pr <头SHA> <目标分支> <头分支> <PR编号>",
    "      node .github/scripts/release-preview.mjs --pr <编号> [--print-approval [--review] [--merged <合并提交SHA>]]",
    "      node .github/scripts/release-preview.mjs release-check <头SHA>",
    "      node .github/scripts/release-preview.mjs --make-sync <序号>",
  ].join("\n"));
  return 2;
}

// guard 给发布 PR 签发的状态描述："release target=<算候选合并时 main 的 40 位提交号>"（guard.yml 的 publish 作业按 decide 输出的 target 拼出）。
// 后续核对（合并入口、手工合并前）：描述里的 target 必须等于 main 当前头，否则这盏灯是对旧的 main 算的，要重跑 guard。读不出返回 null。
export function releaseGuardTarget(description) {
  return /^release target=([0-9a-f]{40})$/.exec(typeof description === "string" ? description : "")?.[1] ?? null;
}

// 发布 PR 的 .github 判定（guard.yml 的 decide 用）。目标每次重新取 origin 上 main 的当前头，不用事件里的快照；取到的目标先写进 $GITHUB_OUTPUT（target=），
// 不论判定过不过，让 publish 把它绑进状态描述。通过退出 0；不通过打印原因退出 1。
function runReleaseCheck(args, env) {
  if (args.length !== 1 || !SHA.test(args[0])) return usage();
  try {
    const io = { git: localGit };
    const target = fetchTip("main", io);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, "target=" + target + "\n");
    // 判定代码与目标取自 main 的同一个提交：工作区检出的必须就是刚取到的 main 当前头（guard.yml 的 decide 先取 main 的当前头再检出它）。对不上（比如 main 在检出之后又前进了，
    // 或运行的是事件快照里的旧代码）就拒绝，免得旧代码给新目标签发绿灯；重跑一次（关闭再重开 PR 会用当前的工作流）。
    const checkedOut = localGit("rev-parse", "--verify", "HEAD^{commit}").trim();
    if (checkedOut !== target) {
      console.error("code-not-current：判定代码来自 " + short(checkedOut) + "，main 的当前头是 " + short(target) + "，请重跑。");
      return 1;
    }
    const result = checkReleasePr({ baseSha: target, headSha: args[0], io });
    if (result.ok) return 0;
    console.error(plain(result.code + "：" + result.reason).replace(/\s+/g, " "));
    return 1;
  } catch (error) {
    console.error(plain(error.message).slice(0, 300));
    return 1;
  }
}

// paths（同步要新增的路径）里第一个"本机已有、Git 没有在跟踪"的：路径本身已存在（文件、目录、符号链接都算，被 .gitignore 忽略的也算），
// 或它的某一级上级是个没被跟踪的非目录文件（写入时建不出目录）。没有返回 null。已跟踪的路径不算（切到 integration 之后工作区与它一致）。
function localFileClash(paths, io) {
  if (paths.length === 0) return null;
  const root = io.git("rev-parse", "--show-toplevel").trim();
  const exists = (relative) => {
    try {
      return lstatSync(join(root, relative));
    } catch {
      return null;
    }
  };
  const tracked = (relative) => io.git("--literal-pathspecs", "ls-files", "-z", "--", relative) !== "";
  for (const path of paths) {
    if (exists(path) !== null) return path;
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      const parent = parts.slice(0, depth).join("/");
      const stat = exists(parent);
      if (stat === null) break;
      if (!stat.isDirectory() && !tracked(parent)) return parent;
    }
  }
  return null;
}

// 本机：从 origin/integration 切出 sync/main-<序号>，只带上 origin/main 最新提交里"只能先改 main"的范围内、且与 integration 不同的文件
// （main 上已删除的用 git rm），提交一次，说明的最后一行是 Sync-Source。不推送。出错时尽量回到原来的分支、删掉新分支。
export function makeSync({ number, io }) {
  if (!PR_NUMBER.test(String(number))) throw new Error("同步序号须是正整数");
  const branch = "sync/main-" + number;
  if (io.git("status", "--porcelain", "--untracked-files=no").trim() !== "") throw new Error("工作区有未提交的改动，请先提交或暂存后再运行。");
  io.git("fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main", "+refs/heads/integration:refs/remotes/origin/integration");
  const source = io.git("rev-parse", "--verify", "refs/remotes/origin/main^{commit}").trim();
  const integration = io.git("rev-parse", "--verify", "refs/remotes/origin/integration^{commit}").trim();
  let exists = true;
  try {
    io.git("rev-parse", "--verify", "--quiet", "refs/heads/" + branch);
  } catch {
    exists = false;
  }
  if (exists) throw new Error("分支 " + branch + " 已存在：换一个序号，或先删掉它。");
  const changes = changesBetween(integration, source, io);
  // 路径含无效 UTF-8 字节（解码后显示为 U+FFFD）的文件无法可靠地按路径比对，范围内出现就整体中止，先在 main 上改名。
  const unreadable = changes.find(({ path }) => path.includes("\uFFFD") && MAIN_FIRST_PATHS.some((pattern) => pattern.test(path)));
  if (unreadable) throw new Error("origin/main 与 origin/integration 之间有路径含无效 UTF-8 字节，无法同步：" + plain(unreadable.path) + "。请先在 main 上把它改成合法的文件名。");
  const scoped = changes.filter(({ path }) => isMainFirstPath(path));
  if (scoped.length === 0) throw new Error("origin/main 与 origin/integration 在范围内没有差异，不需要同步。");
  // 切入与切回都带 --no-overwrite-ignore：git switch 默认会悄悄覆盖被忽略的本机文件（目标分支上已跟踪、当前分支上没有的路径），带上它就改成中止。
  try {
    io.git("switch", "--no-overwrite-ignore", "--no-track", "-c", branch, integration);
  } catch (error) {
    throw new Error("切换到 integration 失败（本机未跟踪或被忽略的文件会被覆盖时也会这样；没有改动任何文件）：" + plain(String(error.stderr ?? error.message)).trim().slice(0, 240));
  }
  try {
    // 写入之前：新增的路径（integration 上还没有）在本机若已有未跟踪或被忽略的同名文件，checkout 会悄悄覆盖它，失败后的 reset 也找不回来，所以先查、有就中止。
    const clash = localFileClash(scoped.filter(({ status }) => status === "A").map(({ path }) => path), io);
    if (clash) throw new Error("本机已有未跟踪或被忽略的文件会被同步覆盖：" + plain(clash) + "。请先移走或改名，再重新运行（没有改动任何文件）。");
    const chunks = (paths) => Array.from({ length: Math.ceil(paths.length / 100) }, (_, i) => paths.slice(i * 100, i * 100 + 100));
    for (const paths of chunks(scoped.filter(({ status }) => status !== "D").map(({ path }) => path))) {
      io.git("--literal-pathspecs", "checkout", source, "--", ...paths);
    }
    for (const paths of chunks(scoped.filter(({ status }) => status === "D").map(({ path }) => path))) {
      io.git("--literal-pathspecs", "rm", "-q", "--", ...paths);
    }
    io.git("commit", "-q", "-m", "Sync main " + short(source) + " (" + scoped.length + " files)", "-m", "Sync-Source: " + source);
  } catch (error) {
    try {
      io.git("reset", "--hard", integration);
      io.git("switch", "--no-overwrite-ignore", "-");
      io.git("branch", "-D", branch);
    } catch {
      // 清理失败时留给人处理；原来的错误更要紧。
    }
    throw error;
  }
  return { branch, source, files: scoped.map(({ path, status }) => ({ path, status })) };
}

function runMakeSync(args) {
  if (args.length !== 1 || !PR_NUMBER.test(args[0])) return usage();
  try {
    const result = makeSync({ number: args[0], io: { git: localGit } });
    console.log("已切出 " + result.branch + "（来源 main 提交 " + short(result.source) + "），带上 " + result.files.length + " 个文件：");
    for (const { path, status } of result.files) console.log("  " + (status === "D" ? "删除 " : "同步 ") + plain(path));
    console.log("下一步：git push -u origin " + result.branch + "，然后向 integration 开 PR；release-preview 应显示“main 同步”。");
    return 0;
  } catch (error) {
    console.error(plain(error.message).slice(0, 300));
    return 1;
  }
}

// 记录里的 review 字段：PR 头上 independent-review 的运行（要求审查通过、清单是 strict、审查绑定这个头）。不合格时打印原因，返回 null。
function reviewRun(number, head) {
  const verified = verifyReview(number, head, { strict: true }, githubIo);
  if (!verified.ok) {
    console.error("review-not-ready " + verified.reason + "：" + plain(verified.detail ?? ""));
    return null;
  }
  return { headSha: head, runId: verified.runId };
}

// 维护者本机：gh 取 PR，重取目标与 PR 头，重算同一棵候选树。返回退出码。
function runLocalMode(args, env) {
  if (args[0] === "--make-sync") return runMakeSync(args.slice(1));
  let number;
  let printApprovalMode = false;
  let withReview = false;
  let mergedSha;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--pr" && number === undefined) number = args[++i];
    else if (args[i] === "--print-approval" && !printApprovalMode) printApprovalMode = true;
    else if (args[i] === "--review" && !withReview) withReview = true;
    else if (args[i] === "--merged" && mergedSha === undefined) mergedSha = args[++i];
    else return usage();
  }
  if (!PR_NUMBER.test(number ?? "") || (mergedSha !== undefined && (!printApprovalMode || !SHA.test(mergedSha))) || (withReview && !printApprovalMode)) return usage();
  const io = { git: localGit };
  try {
    if (!env.GITHUB_REPOSITORY) {
      env.GITHUB_REPOSITORY = execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { encoding: "utf8", timeout: 30000 }).trim();
    }
    const pr = githubIo.api("pulls/" + number);
    const sameRepo = pr.head?.repo?.full_name === env.GITHUB_REPOSITORY;
    const baseBranch = pr.base.ref;
    const headBranch = pr.head.ref;
    if (mergedSha !== undefined) return mergedApproval({ pr, number: Number(number), mergedSha, sameRepo, io, withReview });
    if (pr.state !== "open") {
      console.error("PR #" + number + " 不是打开状态（" + pr.state + "）；对已合入的修订用 --print-approval --merged <合并提交>。");
      return 1;
    }
    io.git("fetch", "--no-tags", "origin", "refs/pull/" + number + "/head");
    const head = io.git("rev-parse", "--verify", "FETCH_HEAD^{commit}").trim();
    if (head !== pr.head.sha) throw new Error("PR 头在取回期间变了，请重新运行。");
    const result = previewPr({ headSha: head, baseBranch, headBranch, prNumber: number, sameRepo, deliveryBranch: deliveryBranchOf(io) }, io);
    console.log((result.state === "success" ? "预演成功：" : "预演失败：") + result.summary);
    for (const line of result.lines) console.log("  " + line);
    if (result.cls?.ok) {
      const evidence = checkEvidence(result.cls, head, githubIo);
      if (evidence.ok) console.log("证据：已具备（" + (result.cls.evidence === "none" ? "该类别无需头上证据" : "头上的可信检查齐全") + "）。");
      else {
        console.log("证据：尚缺");
        for (const sentence of evidence.missing) console.log("  " + sentence);
      }
      if (!evidence.ok) return 1;
    } else if (result.classId === "release") {
      console.log("证据：发布 PR 的证据由 guard 的发布路径与 integration-schema 状态核验。");
    }
    if (printApprovalMode) {
      if (result.tree === null) return 1;
      const review = withReview ? reviewRun(Number(number), head) : undefined;
      if (withReview && !review) return 1;
      const outcome = printApproval({
        pr: Number(number), targetSha: result.target, headSha: head, tree: result.tree, changes: result.changes,
        headBranch, baseBranch, modules: readModules(result.target, io), existingTimestamps: timestampsAt(result.target, io), sameRepo, review,
      }, io);
      (outcome.code === 0 ? console.log : console.error)(outcome.text);
      return outcome.code;
    }
    return result.state === "success" ? 0 : 1;
  } catch (error) {
    console.error(plain(error.message));
    return 1;
  }
}

// --merged：对已经合入的修订，用合并提交的第一父与树生成记录。
function mergedApproval({ pr, number, mergedSha, sameRepo, io, withReview }) {
  if (pr.merge_commit_sha !== mergedSha) throw new Error("--merged 的提交不是这个 PR 的合并提交");
  const baseBranch = pr.base.ref;
  try {
    io.git("cat-file", "-e", mergedSha + "^{commit}");
  } catch {
    fetchTip(baseBranch, io);
  }
  const parents = io.git("rev-list", "--parents", "-n", "1", mergedSha).trim().split(" ");
  if (parents.length !== 2) throw new Error("合并提交必须是单父提交");
  const targetSha = parents[1];
  const tree = io.git("rev-parse", "--verify", mergedSha + "^{tree}").trim();
  const review = withReview ? reviewRun(number, pr.head.sha) : undefined;
  if (withReview && !review) return 1;
  const outcome = printApproval({
    pr: number, targetSha, headSha: pr.head.sha, tree, changes: changesBetween(targetSha, mergedSha, io), headBranch: pr.head.ref, baseBranch,
    modules: readModules(targetSha, io), existingTimestamps: timestampsAt(targetSha, io), sameRepo, review,
  }, io);
  (outcome.code === 0 ? console.log : console.error)(outcome.text);
  return outcome.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args[0] === "pr") runWorkflowMode(args.slice(1), process.env);
  else if (args[0] === "release-check") process.exitCode = runReleaseCheck(args.slice(1), process.env);
  else process.exitCode = runLocalMode(args, process.env);
}
