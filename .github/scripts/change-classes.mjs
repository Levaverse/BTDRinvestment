// 变更类别表与分类函数（2.3a 阶段 1）：守卫、预览证据、发布链三处读同一张表，每种允许合并的变更都写明目标、来源、允许路径、证据与合并方式。
// 本文件只含纯函数与常量：导入与调用都不读环境变量、不起子进程、不读写文件。
// 不得 import guard.mjs（guard.mjs 要 import 本文件）。
import { isDestructiveName, parseDestructiveDeclaration, safeMigration } from "./migration-sql.mjs";
import { matchesPathPattern } from "./path-pattern.mjs";

function reject(message) {
  throw new Error(message);
}

export const MIGRATIONS_DIR = "db/migrations/";
const FLAG_DIR = "e2e/acceptance/delivered/";

export const migrationName = /^(\d{14})_([a-z][a-z0-9]*(?:-[a-z0-9]+)*)_[a-z0-9][a-z0-9_]*\.sql$/;

export function validTimestamp(value) {
  const iso = value.replace(/^(....)(..)(..)(..)(..)(..)$/, "$1-$2-$3T$4:$5:$6Z");
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString().replace(/\D/g, "").slice(0, 14) === value;
}

export function parseFlag(value) {
  if (!/^\s*\{\s*"delivered"\s*:\s*(?:true|false)\s*\}\s*$/.test(value)) reject("保留仅含布尔 delivered 的单键开关。");
  return JSON.parse(value).delivered;
}

export function branchOwner(branch) {
  if (branch === "stage-0") return "foundation";
  return /^module\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/.exec(branch)?.[1] ??
    /^fix\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)-[1-9][0-9]*$/.exec(branch)?.[1];
}

// ───────── 更严审查的路径表、类别表与共用判定 ─────────

export const STRICT_REVIEW_PATHS = Object.freeze([
  ".github/**", ".ai/**", "e2e/acceptance/**", "e2e/support/**", "e2e/fixtures/**", "docs/waivers.md",
  MIGRATIONS_DIR + "*_destructive_*.sql",
]);

// 这四类不论路径一律按 strict 审查。scripts/ 与 src/app/api/debug/ 不在路径表里：它们属 foundation-repair，由类别要求 strict。
export const STRICT_CLASSES = Object.freeze(["locked-test-erratum", "foundation-repair", "destructive-migration", "main-maintenance"]);

// 通配走 matchesPathPattern；`dir/**` 另按目录前缀兜底一次，因为 `**` 不吃以 . 开头的段，
// 而这张表是"触发更严审查"的名单，漏掉 .github/scripts/.x 这样的路径会放松审查。
function inStrictPaths(path) {
  return STRICT_REVIEW_PATHS.some((pattern) =>
    matchesPathPattern(path, pattern) || (pattern.endsWith("/**") && path.startsWith(pattern.slice(0, -2))));
}

// 本板块把自己的交付开关从 false 改为 true（与守卫"开关只让对应板块从 false 改为 true"逐条同一口径）。
export function isOwnerFlagFlip({ headBranch, path, status, oldMode, newMode, baseText, headText }) {
  const owner = branchOwner(headBranch ?? "");
  if (!owner || owner === "foundation") return false;
  if (path !== FLAG_DIR + owner + ".json" || status !== "M") return false;
  if ((oldMode !== undefined && oldMode !== "100644") || (newMode !== undefined && newMode !== "100644")) return false;
  if (typeof baseText !== "string" || typeof headText !== "string") return false;
  try {
    return parseFlag(baseText) === false && parseFlag(headText) === true;
  } catch {
    return false;
  }
}

function readBlobSafely(readBlob, side, path) {
  try {
    const value = readBlob(side, path);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

// changes：路径字符串或 { path, status, oldMode, newMode } 的数组；null（列不全）返回 null。返回命中 STRICT_REVIEW_PATHS 且不是本板块开关翻转的路径。
// ctx = { headBranch, readBlob }：readBlob("base" | "head", path) 给出目标侧、PR 头侧的文件内容（读不到返回 null）。没给 ctx 或 readBlob 时一个文件也不豁免。
export function strictReviewTriggers(changes, ctx = {}) {
  if (changes === null || changes === undefined) return null;
  const hits = [];
  for (const item of changes) {
    const change = typeof item === "string" ? { path: item } : item;
    if (!inStrictPaths(change.path)) continue;
    if (typeof ctx.readBlob === "function" && isOwnerFlagFlip({
      headBranch: ctx.headBranch, path: change.path, status: change.status, oldMode: change.oldMode, newMode: change.newMode,
      baseText: readBlobSafely(ctx.readBlob, "base", change.path), headText: readBlobSafely(ctx.readBlob, "head", change.path),
    })) continue;
    hits.push(change.path);
  }
  return hits;
}

export function requiresStrictReview(input, ctx = {}) {
  return input === null || input === undefined || strictReviewTriggers(input, ctx).length > 0;
}

export function requiredChecklistFor(classId, input, ctx = {}) {
  return STRICT_CLASSES.includes(classId) || requiresStrictReview(input, ctx) ? "strict" : "standard";
}

// 这一类别的合并要不要独立审查、审查清单要不要 strict（merge-gate 判定表与生产迁移共用，接口审查 F32）：
//   module 只在 strictReviewTriggers 非空（或改动列不全）时要，且为 strict；report、approval-record 不要；release 要，strict 取 requiresStrictReview；
//   其余（维护者类别、d1-intake、main-sync……）要，strict 取 requiredChecklistFor。input 与 ctx 同 strictReviewTriggers。
export function reviewRequirement(classId, input, ctx = {}) {
  if (classId === "report" || classId === "approval-record") return { required: false, strict: false };
  if (classId === "module") {
    const strict = requiresStrictReview(input, ctx);
    return { required: strict, strict };
  }
  if (classId === "release") return { required: true, strict: requiresStrictReview(input, ctx) };
  return { required: true, strict: requiredChecklistFor(classId, input, ctx) === "strict" };
}

// ───────── 批准记录（.github/release-approvals.json） ─────────

const SHA40 = /^[0-9a-f]{40}$/;
const APPROVAL_FIELDS = ["approvalId", "kind", "pr", "targetSha", "baseSha", "headSha", "mergedTree", "allowedPaths", "migrationMode"];
const APPROVAL_KEYS = new Set([...APPROVAL_FIELDS, "review"]);

function invalidApprovals(reason) {
  return new Error("Fix .github/release-approvals.json: " + reason);
}

// 严格解析：只认 { approvals: [...] }；每条的字段固定（九个，加可选的 review）。
// 唯一性：approvalId 全文件唯一；同一个 pr 可以有多条记录，但 (pr, targetSha) 不得重复。
export function parseApprovals(text) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw invalidApprovals("not valid JSON");
  }
  if (document === null || typeof document !== "object" || Array.isArray(document) ||
      Object.keys(document).length !== 1 || !Array.isArray(document.approvals)) {
    throw invalidApprovals("expected an object with a single approvals array");
  }
  const ids = new Set();
  const keys = new Set();
  for (const [index, record] of document.approvals.entries()) {
    const at = "record " + index;
    if (record === null || typeof record !== "object" || Array.isArray(record)) throw invalidApprovals(at + " is not an object");
    for (const key of Object.keys(record)) {
      if (!APPROVAL_KEYS.has(key)) throw invalidApprovals(at + " has an unknown field " + key);
    }
    for (const key of APPROVAL_FIELDS) {
      if (!Object.hasOwn(record, key)) throw invalidApprovals(at + " is missing " + key);
    }
    if (typeof record.approvalId !== "string" || record.approvalId === "") throw invalidApprovals(at + " needs an approvalId");
    if (record.kind !== "foundation-repair") throw invalidApprovals(at + " has an unknown kind");
    if (!Number.isSafeInteger(record.pr) || record.pr < 1) throw invalidApprovals(at + " needs a positive pr number");
    for (const key of ["targetSha", "baseSha", "headSha", "mergedTree"]) {
      if (typeof record[key] !== "string" || !SHA40.test(record[key])) throw invalidApprovals(at + " needs a full lowercase 40-hex " + key);
    }
    if (!Array.isArray(record.allowedPaths) || record.allowedPaths.length === 0 ||
        record.allowedPaths.some((path) => typeof path !== "string" || path === "" || /[\u0000-\u001f\u007f]/.test(path)) ||
        new Set(record.allowedPaths).size !== record.allowedPaths.length) {
      throw invalidApprovals(at + " needs a non-empty list of distinct allowedPaths");
    }
    if (record.allowedPaths.some((path) => /^\.(?:github|ai)(?:\/|$)/.test(path))) {
      throw invalidApprovals(at + " must not allow .github/ or .ai/ paths");
    }
    if (!["none", "foundation-append"].includes(record.migrationMode)) throw invalidApprovals(at + " has an unknown migrationMode");
    if (Object.hasOwn(record, "review") && record.review !== null) {
      const review = record.review;
      if (typeof review !== "object" || Array.isArray(review) || Object.keys(review).length !== 3 ||
          review.context !== "independent-review" || typeof review.headSha !== "string" || !SHA40.test(review.headSha) ||
          !Number.isSafeInteger(review.runId) || review.runId < 1) {
        throw invalidApprovals(at + " has a malformed review");
      }
    }
    if (ids.has(record.approvalId)) throw invalidApprovals("duplicate approvalId " + record.approvalId);
    ids.add(record.approvalId);
    const key = record.pr + ":" + record.targetSha;
    if (keys.has(key)) throw invalidApprovals("duplicate (pr, targetSha) for pr " + record.pr);
    keys.add(key);
  }
  return document;
}

// 完整绑定：approvalId 不参与；allowedPaths 取排序后的副本；review 没有就是 null。接受记录，也接受已经算好的绑定。
export function approvalBinding(record) {
  const review = record.review ?? null;
  return {
    kind: record.kind, pr: record.pr, targetSha: record.targetSha, baseSha: record.baseSha, headSha: record.headSha,
    mergedTree: record.mergedTree, allowedPaths: [...record.allowedPaths].sort(), migrationMode: record.migrationMode,
    review: review === null ? null : { context: review.context, headSha: review.headSha, runId: review.runId },
  };
}

export function sameApprovalBinding(a, b) {
  return JSON.stringify(approvalBinding(a)) === JSON.stringify(approvalBinding(b));
}

export function findApproval(approvals, { pr, targetSha }) {
  return approvals.find((record) => record.pr === pr && record.targetSha === targetSha) ?? null;
}

// ───────── 类别表 ─────────

// 无 PR 的镜像提交只许改这两个文件（维护者在 main 上改好守卫后镜像到 integration）。
export const MIRROR_FILES = Object.freeze([".github/workflows/guard.yml", ".github/scripts/trusted-release.mjs"]);

// D1 分支（d1/<日期>-<序号>）只许新增或修改这两个文件：JSON 是手写源，.md 由它生成，两份随同一个 PR 更新。
// 不含 scripts/、docs/plan.md、授权清单、docs/tier.md；它们与受保护清单没有交集（d1-guard-cases.mjs 逐行核对）。
export const D1_WRITABLE = Object.freeze(["docs/intake-checklist.json", "docs/intake-checklist.md"]);

const SKIN_PATHS = Object.freeze(["DESIGN.md", "src/app/globals.css", "src/app/layout.tsx", "src/app/page.tsx"]);
const SLUG = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
const FOUNDATION_FIX = /^fix\/foundation-[1-9][0-9]*$/;
const FOUNDATION_SCHEMA = /^\d{14}_foundation_schema\.sql$/;
// 与 branchOwner 同一写法，但把 module/foundation 与 fix/foundation-<n> 留给地基类别，所以 branchCandidates 不会把它们算成普通板块。
const MODULE_HEAD = new RegExp("^(?:module\\/(?!foundation$)" + SLUG + "|fix\\/(?!foundation-[1-9][0-9]*$)" + SLUG + "-[1-9][0-9]*)$");
const MAIN_SIDE_HEAD = /^(?!d1\/|approval\/|stage-0$|integration$).+$/;

const OK = Object.freeze({ ok: true });
const fail = (code, reason) => ({ ok: false, code, reason });
const notBuilt = () => fail("class-disabled", "类别未开放");

const pathsOf = (facts) => (facts.changes ?? []).map((change) => change.path);
const isMigrationPath = (path) => path.startsWith(MIGRATIONS_DIR);
const isRelease = (facts) => facts.phase === "release";
const squashFromSameRepo = (facts) => facts.sameRepo === true && (facts.parents ?? []).length === 1;

// release 阶段的"同仓库单父 squash"。
function releaseShape(facts) {
  return !isRelease(facts) || squashFromSameRepo(facts) ? null : fail("not-squash", "合并必须来自本仓库、是单父 squash 提交");
}

// release 阶段要求合并者已获授权（维护者；机器账号须带可信审查，阶段 4 接入）。
function releaseAuthorized(facts) {
  return !isRelease(facts) || facts.mergedByAuthorized === true ? null : fail("merger-not-authorized", "合并者不是维护者，也没有可信审查");
}

function migrationFileProblem(change, existing, seen) {
  const name = change.path.slice(MIGRATIONS_DIR.length);
  const match = migrationName.exec(name);
  if (change.status !== "A" || change.newMode !== "100644") return "迁移只能以普通文件新增：" + change.path;
  if (!match || match[2] !== "foundation") return "地基迁移的文件名须为 <时间戳>_foundation_<名>.sql：" + change.path;
  // 破坏性迁移只能单独走第 2b 行（声明、备份、更严审查），不夹在追加式地基迁移或地基修订里。
  if (isDestructiveName(name)) return "破坏性迁移只能单独走破坏性迁移类别：" + change.path;
  if (FOUNDATION_SCHEMA.test(name)) return "<时间戳>_foundation_schema.sql 只属于交接前的 stage-0：" + change.path;
  if (!validTimestamp(match[1]) || existing.has(match[1]) || seen.has(match[1])) return "时间戳不合法或已被使用：" + change.path;
  seen.add(match[1]);
  return null;
}

function foundationMigrationProblem(facts, changes) {
  const existing = new Set(facts.existingTimestamps ?? []);
  const seen = new Set();
  for (const change of changes) {
    const problem = migrationFileProblem(change, existing, seen);
    if (problem) return problem;
  }
  return null;
}

function reportRule(facts) {
  const changes = facts.changes ?? [];
  if (changes.length !== 1 || changes[0].path !== "docs/run-report.md" || !["A", "M"].includes(changes[0].status) ||
      changes[0].newMode !== "100644") return fail("report-shape", "报告分支只能新增或更新普通文件 docs/run-report.md");
  if (isRelease(facts)) {
    const shape = releaseShape(facts);
    if (shape) return shape;
    if (!["maintainer", "machine"].includes(facts.mergedBy)) return fail("merger-not-authorized", "报告须由维护者或机器账号合并");
  }
  return OK;
}

function bootstrapRule(facts) {
  if (isRelease(facts)) {
    if (facts.isFirstRelease !== true) return fail("not-first-release", "引导合并必须是发布链的第一条");
    if (facts.sameRepo !== true) return fail("not-same-repo", "引导 PR 必须来自本仓库");
    return releaseAuthorized(facts) ?? OK;
  }
  return facts.delivered === false ? OK : fail("already-delivered", "地基已交接，不再接收 stage-0");
}

function moduleRule(facts) {
  const owner = branchOwner(facts.headBranch ?? "");
  if (!owner || owner === "foundation" || !(facts.modules ?? []).some(({ id }) => id === owner)) {
    return fail("unknown-module", "分支名里的板块没有登记在 docs/modules.json");
  }
  for (const path of pathsOf(facts)) {
    if (isMigrationPath(path) && /_destructive_/.test(path.slice(MIGRATIONS_DIR.length))) {
      return fail("destructive-in-module", "破坏性迁移只能单独走破坏性迁移类别：" + path);
    }
    if (path === "docs/waivers.md") return fail("waivers-in-module", "豁免文件只能经 main 维护类别修改：" + path);
  }
  return releaseShape(facts) ?? OK;
}

function skinRule(facts) {
  const paths = pathsOf(facts);
  if (paths.length === 0 || !paths.every((path) => SKIN_PATHS.includes(path))) return fail("skin-paths", "装潢只能改 " + SKIN_PATHS.join("、"));
  return releaseAuthorized(facts) ?? OK;
}

function typeSyncRule(facts) {
  const changes = facts.changes ?? [];
  if (changes.length !== 1 || changes[0].path !== "src/lib/database.types.ts" || changes[0].status !== "M" ||
      changes[0].oldMode === undefined || changes[0].oldMode !== changes[0].newMode) {
    return fail("type-sync-shape", "类型同步只能修改 src/lib/database.types.ts 一个文件，模式不变");
  }
  return releaseAuthorized(facts) ?? OK;
}

function erratumRule(facts) {
  const changes = facts.changes ?? [];
  if (changes.length < 1 || changes.length > 3) return fail("erratum-count", "锁定测试勘误只能改 1 到 3 个文件");
  for (const { path, status, oldMode, newMode } of changes) {
    if (status !== "M" || oldMode !== "100644" || newMode !== "100644") return fail("erratum-shape", "勘误只许修改普通文件，不许增删或改模式：" + path);
    if (matchesPathPattern(path, "e2e/acceptance/delivered/**") || matchesPathPattern(path, "e2e/support/**")) {
      return fail("erratum-infrastructure", "开关与测试基础设施不属勘误：" + path);
    }
    if (!matchesPathPattern(path, "e2e/acceptance/*.spec.ts") && !matchesPathPattern(path, "e2e/fixtures/**")) {
      return fail("erratum-paths", "勘误只能改 e2e/acceptance/*.spec.ts 或 e2e/fixtures/**：" + path);
    }
  }
  return releaseAuthorized(facts) ?? OK;
}

function foundationMigrationRule(facts) {
  const changes = facts.changes ?? [];
  if (changes.length === 0 || changes.some(({ path }) => !isMigrationPath(path))) {
    return fail("migration-paths", "追加式地基迁移只能改 " + MIGRATIONS_DIR + " 下的文件");
  }
  const problem = foundationMigrationProblem(facts, changes);
  if (problem) return fail("migration-file", problem);
  return releaseAuthorized(facts) ?? OK;
}

// 地基修订：有与目标、候选树都相符的批准记录，或（极简档，交付分支是 main）审查回执已绑定头（reviewBound）。
function foundationRepairRule(facts) {
  const changes = facts.changes ?? [];
  const paths = changes.map(({ path }) => path);
  if (paths.length === 0) return fail("repair-empty", "没有改动");
  const forbidden = paths.find((path) => /^\.(?:github|ai)(?:\/|$)/.test(path));
  if (forbidden) return fail("repair-protected", ".github/**、.ai/** 只能先改 main：" + forbidden);
  // 豁免登记、档位与授权文件由 main 上的类别承接（main-maintenance、maintainer-config），不经地基修订，有批准记录也不行。
  const mainOnly = paths.find((path) => MAIN_ONLY_PATHS.includes(path));
  if (mainOnly) return fail("repair-main-only", "这个文件只能先改 main：" + mainOnly);
  const migrations = changes.filter(({ path }) => isMigrationPath(path));
  const reviewBound = facts.reviewBound === true && facts.phase === "pr" && (facts.deliveryBranch ?? "integration") === "main";
  let record = null;
  if (!reviewBound) {
    const records = Array.isArray(facts.approval) ? facts.approval : [];
    const mine = records.filter((candidate) => candidate.pr === facts.prNumber);
    if (mine.length === 0) return fail("approval-record-missing", "没有这个 PR 的批准记录");
    record = findApproval(records, { pr: facts.prNumber, targetSha: (facts.parents ?? [])[0] });
    if (!record) return fail("stale-approval", "批准记录绑定的目标已过期，须按当前目标重新生成");
    if (record.headSha !== facts.headSha || record.mergedTree !== facts.resultTree) {
      return fail("approval-record-conflict", "同一目标上的批准记录绑定的头或树与当前不符");
    }
    const actual = [...paths].sort();
    const allowed = [...record.allowedPaths].sort();
    if (actual.length !== allowed.length || actual.some((path, index) => path !== allowed[index])) {
      return fail("approval-record-conflict", "批准记录的 allowedPaths 与实际改动路径不符");
    }
    if (migrations.length > 0 && record.migrationMode !== "foundation-append") {
      return fail("approval-record-conflict", "批准记录没有允许追加迁移");
    }
  }
  if (migrations.length > 0) {
    const problem = foundationMigrationProblem(facts, migrations);
    if (problem) return fail("migration-file", problem);
  }
  return releaseShape(facts) ?? releaseAuthorized(facts) ?? OK;
}

// 调用方给 facts.migrationSources 用：新增（A）的迁移文件路径 → 内容；read(path) 读不到（不是字符串）的不放进去，规则按缺失拒绝。
// 预演、合并入口用候选树，发布链用合并提交（git show <树或提交>:<路径>）。
export function migrationSourcesOf(changes, read) {
  const sources = {};
  for (const { path, status } of changes) {
    if (status !== "A" || !isMigrationPath(path)) continue;
    const text = read(path);
    if (typeof text === "string") sources[path] = text;
  }
  return sources;
}

// 破坏性迁移（第 2b 行，2.3a 阶段 5 第 30 项）：一个 PR 只含声明过的破坏性迁移文件，不夹带别的文件。
// 事实：migrationSources（新增迁移文件路径 → 内容；调用方用 git show <候选树或合并提交>:<路径> 读，读不到就不给，规则按缺失拒绝）。
// 每个改动：A、100644、在 MIGRATIONS_DIR 下、文件名过 migrationName 且含 _destructive_、业主等于头分支的业主（fix/foundation-<n> 为 foundation）、时间戳合法且不在目标树里、
// 声明解析不为 null、safeMigration 通过（声明与语句一一对应）。release 阶段要求 mergedByAuthorized；机器账号合并时审查必须 strict（STRICT_CLASSES 与 STRICT_REVIEW_PATHS 自然成立）。
function destructiveRule(facts) {
  const changes = facts.changes ?? [];
  if (changes.length === 0) return fail("destructive-empty", "没有改动");
  const owner = branchOwner(facts.headBranch ?? "");
  const existing = new Set(facts.existingTimestamps ?? []);
  const seen = new Set();
  for (const change of changes) {
    const name = change.path.slice(MIGRATIONS_DIR.length);
    const match = isMigrationPath(change.path) ? migrationName.exec(name) : null;
    if (!match || !isDestructiveName(name)) return fail("destructive-paths", "破坏性迁移 PR 只能新增 " + MIGRATIONS_DIR + " 下文件名含 _destructive_ 的迁移，不夹带别的文件：" + change.path);
    if (change.status !== "A" || change.newMode !== "100644") return fail("destructive-shape", "破坏性迁移只能以普通文件新增：" + change.path);
    if (!owner || match[2] !== owner) return fail("destructive-owner", "迁移文件名里的业主要等于头分支的业主：" + change.path);
    if (!validTimestamp(match[1]) || existing.has(match[1]) || seen.has(match[1])) return fail("destructive-timestamp", "时间戳不合法或已被使用：" + change.path);
    seen.add(match[1]);
    const source = facts.migrationSources?.[change.path];
    if (typeof source !== "string") return fail("destructive-source", "读不到迁移文件的内容：" + change.path);
    try {
      if (parseDestructiveDeclaration(source, name) === null) return fail("destructive-undeclared", "文件名含 _destructive_ 却没有声明：" + change.path);
      safeMigration(source, name, "test", { bootstrap: false });
    } catch (error) {
      return fail("destructive-sql", "声明或语句不合规（" + String(error.message).replace(/[\u0000-\u001f\u007f]/g, " ") + "）：" + change.path);
    }
  }
  return releaseAuthorized(facts) ?? OK;
}

function mirrorRule(facts) {
  const paths = pathsOf(facts);
  if (!isRelease(facts) || (facts.parents ?? []).length !== 1) return fail("not-mirror", "镜像提交没有 PR，必须是单父提交");
  if (paths.length === 0 || !paths.every((path) => MIRROR_FILES.includes(path))) return fail("mirror-paths", "镜像提交只能改 " + MIRROR_FILES.join("、"));
  return facts.onMainFirstParent === true ? OK : fail("mirror-not-on-main", "镜像提交必须同时在 main 的第一父链上");
}

// ───────── main 同步（2.15） ─────────

// 只能先改 main 的路径：守卫、工作流、执行器配置、给 AI 的规则和板块表，都是从目标分支读取、或约束干活的 AI，所以改动必须先落在 main，再同步进 integration。
// 逐行对照 protected-paths.txt（写法同它：前缀或整名的正则）：
//   ^\.github/、^\.ai/、^\.claude/、^\.codex/、^\.gemini/、^AGENTS\.md$、^CLAUDE\.md$、^GEMINI\.md$、^docs/modules\.json$、以及不受保护但由维护者维护的 docs/**
//     （不含板块自己写的 docs/decisions/** 与报告 docs/run-report.md，例如 docs/plan.md、docs/field-notes.md）→ main-sync（本表）
//     两个受保护文件只留在 main、不经同步（修复 1，审查发现 5、6）：.github/release-approvals.json（批准记录只由 main 读取，同步会复制历史审批绑定）、
//     docs/waivers.md（受保护且要 strict 审查，由 main-maintenance 承接）
//   ^DESIGN\.md$、^src/app/globals\.css$、^src/app/layout\.tsx$、src/app/page\.tsx → skin（只这四个文件），其余组合走 foundation-repair
//   ^src/lib/database\.types\.ts$ → type-sync
//   ^db/ → 板块自有迁移随 module，地基迁移走 foundation-migration；main-sync 一律不许改迁移
//   ^e2e/acceptance/.*\.spec\.ts$、^e2e/fixtures/ → locked-test-erratum（窄条件），超出走 foundation-repair
//   ^e2e/acceptance/delivered/ → 只由板块交付翻开关（module），不经同步或修订
//   其余各行（lefthook.yml、eslint.config.、tsconfig.json、playwright.config.ts、vitest.config.、package.json、pnpm-lock.yaml、.gitattributes、
//     src/components/ui/、src/lib/、src/app/debug/、scripts/、next.config.、vercel.json、.secretlint、middleware/proxy、src/app/api/debug/、components.json、.npmrc、
//     postcss.config.、.env.example、.gitignore、stage0/github/、src/app/maintain/、src/features/foundation/、src/features/*/jobs.ts、contracts/…、e2e/support/）
//     → foundation-repair（在交付分支上修订，需批准记录；scripts/、src/app/api/debug/ 不在 STRICT_REVIEW_PATHS，审查按类别要求 strict）
export const MAIN_FIRST_PATHS = Object.freeze([
  /^\.github\//, /^\.ai\//, /^\.claude\//, /^\.codex\//, /^\.gemini\//, /^AGENTS\.md$/, /^CLAUDE\.md$/, /^GEMINI\.md$/, /^docs\//,
]);
const MAIN_FIRST_EXCLUDED = Object.freeze([
  /^docs\/decisions\//, /^docs\/run-report\.md$/, /^\.github\/release-approvals\.json$/, /^docs\/waivers\.md$/,
]);

// 路径是否属于"只能先改 main"的范围：用这个函数，不要自己拿 MAIN_FIRST_PATHS 去比（还要排除 MAIN_FIRST_EXCLUDED 里的四处）。
// 含 U+FFFD 的路径一律不在范围内：Git 路径可以是任意字节，按 UTF-8 解码时无效字节会被换成 U+FFFD，两个不同的路径可能解码成同一个字符串，
// 逐路径比对树条目就会把别的路径的模式与对象当成本条改动的证据（审查发现 2）。
export function isMainFirstPath(path) {
  return typeof path === "string" && !path.includes("\uFFFD") &&
    MAIN_FIRST_PATHS.some((pattern) => pattern.test(path)) && !MAIN_FIRST_EXCLUDED.some((pattern) => pattern.test(path));
}

// 同步分支提交说明里的来源：恰好一行 `Sync-Source: <40 位小写十六进制>`。缺失、多行（哪怕内容相同）或格式不对都返回 null。
export function parseSyncSource(message) {
  if (typeof message !== "string") return null;
  const lines = message.split(/\r?\n/).filter((line) => line.startsWith("Sync-Source:"));
  if (lines.length !== 1) return null;
  return /^Sync-Source: ([0-9a-f]{40})$/.exec(lines[0])?.[1] ?? null;
}

// main 同步：只能同步 main 上"只能先改 main"的文件，内容与模式必须逐路径与 main 上的源提交一致。
// 事实（由调用方收集，规则本身不碰 Git）：sourceSha（提交说明里的 Sync-Source，没有为 undefined）；
// onMainFirstParent（源提交在 origin/main 第一父链上）；
// mainEntries（[{ path, merged, source }]：每个改动路径在合并结果、源提交里的树条目 `<模式> <类型> <对象>`，路径不存在为 ""）；
// sourceIsCurrentMain（预演才有：每个改动路径在 main 当前头的条目都与源提交相同，即来源没有过期；phase 为 "pr"（预演、守卫）时必须给，缺了按过期处理；release 阶段不看它）；
// prevSyncSource、prevSyncAncestor（发布链才有：链上前一次 main 同步的来源，及它是不是 sourceSha 的祖先或相同）。
function mainSyncRule(facts) {
  if (facts.sameRepo !== true) return fail("not-same-repo", "同步 PR 必须来自本仓库");
  const changes = facts.changes ?? [];
  if (changes.length === 0) return fail("sync-empty", "没有改动");
  const outside = changes.find(({ path }) => !isMainFirstPath(path));
  if (outside) {
    return fail("sync-paths", "main 同步只能改只能先改 main 的文件（.github/、.ai/、.claude/、.codex/、.gemini/、AGENTS.md、CLAUDE.md、GEMINI.md、docs/，" +
      "不含 docs/decisions/、docs/run-report.md、docs/waivers.md 与 .github/release-approvals.json；路径含无效 UTF-8 字节的也不行）：" + outside.path);
  }
  if (!SHA40.test(facts.sourceSha ?? "")) return fail("sync-source-missing", "PR 头提交的说明里没有唯一一行 Sync-Source: <40 位提交号>");
  if (facts.onMainFirstParent !== true) return fail("sync-source-untrusted", "来源不可信：Sync-Source 的提交不在 main 的第一父链上");
  const entries = new Map((facts.mainEntries ?? []).map((entry) => [entry?.path, entry]));
  for (const { path, status } of changes) {
    const entry = entries.get(path);
    if (!entry || typeof entry.merged !== "string" || typeof entry.source !== "string" ||
        entry.merged !== entry.source || (status === "D") !== (entry.merged === "")) {
      return fail("sync-entries", "文件内容或模式与 main 上的来源提交不一致：" + path);
    }
  }
  // phase 为 pr（预演、守卫）要求来源没有过期，缺这个事实按过期处理；release 阶段（发布链、全量重验）用合并当时固定的源，不查当前的 main。
  if (facts.phase === "pr") {
    if (facts.sourceIsCurrentMain !== true) return fail("sync-source-stale", "同步来源已过期：main 上这些文件之后又有改动，请从最新的 main 重新切同步分支");
  }
  if (isRelease(facts) && facts.prevSyncSource !== undefined && facts.prevSyncSource !== null) {
    if (!SHA40.test(facts.prevSyncSource) || facts.prevSyncAncestor !== true) {
      return fail("sync-source-regressed", "同步来源倒退：早于链上上一次同步的来源 " + String(facts.prevSyncSource).slice(0, 7));
    }
  }
  return releaseShape(facts) ?? releaseAuthorized(facts) ?? OK;
}

// ───────── main 上的维护类别（阶段 4）：批准记录、档位与授权配置、main 维护 ─────────

// 档位与授权文件：任何档位都只由维护者合并（merge-gate.mjs 判定表第一行，M2-RD-4）。
export const MAINTAINER_CONFIG_PATHS = Object.freeze(["docs/tier.md", "docs/ops/authorizations.md"]);
const isConfigPath = (path) => MAINTAINER_CONFIG_PATHS.includes(path);
// 只能先改 main 的三个受保护文件：不经地基修订。
const MAIN_ONLY_PATHS = Object.freeze(["docs/waivers.md", ...MAINTAINER_CONFIG_PATHS]);
// main-maintenance 的路径：2.15 的"只能先改 main"范围，加上豁免登记（它被 isMainFirstPath 排除在同步之外，由本类别承接）。
const isMaintenancePath = (path) => isMainFirstPath(path) || path === "docs/waivers.md";

// release 阶段的"同仓库、单父 squash"；旧发布前缀里的维护类合并（facts.allowTwoParents）也认两父。
function releaseShapeLoose(facts) {
  if (!isRelease(facts)) return null;
  if (facts.sameRepo !== true) return fail("not-same-repo", "合并必须来自本仓库");
  const count = (facts.parents ?? []).length;
  return count === 1 || (facts.allowTwoParents === true && count === 2) ? null : fail("not-squash", "合并必须是单父 squash 提交");
}

const APPROVALS_FILE = ".github/release-approvals.json";

// 批准记录 PR（approval/pr-<n> → main）：恰好改批准记录文件，只追加一条，新记录的 pr 等于分支名里的编号。
// 事实：approvalFiles: { before, after }（目标侧与合并结果里这个文件的内容，读不到为 null）。
// release 阶段：同仓库；合并者是维护者，或机器账号且新记录带 review 字段并回指核验通过（recordReviewOk，由调用方用 verifyReview 算出）。记录 PR 自己没有审查产物。
function approvalRecordRule(facts) {
  const changes = facts.changes ?? [];
  if (changes.length !== 1 || changes[0].path !== APPROVALS_FILE || changes[0].status !== "M" ||
      changes[0].oldMode !== "100644" || changes[0].newMode !== "100644") {
    return fail("approval-record-shape", "批准记录 PR 只能修改普通文件 " + APPROVALS_FILE);
  }
  const { before, after } = facts.approvalFiles ?? {};
  let oldRecords;
  let newRecords;
  try {
    oldRecords = parseApprovals(before).approvals;
    newRecords = parseApprovals(after).approvals;
  } catch (error) {
    return fail("approval-record-invalid", error.message);
  }
  if (newRecords.length !== oldRecords.length + 1 || JSON.stringify(newRecords.slice(0, -1)) !== JSON.stringify(oldRecords)) {
    return fail("approval-record-append", "批准记录文件只能追加一条，旧记录原样保留");
  }
  const added = newRecords.at(-1);
  const number = /^approval\/pr-([1-9][0-9]*)$/.exec(facts.headBranch ?? "")?.[1];
  if (!number || added.pr !== Number(number)) return fail("approval-record-pr", "新记录的 pr 与分支名里的编号不一致");
  if (!isRelease(facts)) return OK;
  const shape = releaseShapeLoose(facts);
  if (shape) return shape;
  if (facts.mergedBy === "maintainer") return OK;
  if (facts.mergedBy === "machine" && added.review && facts.recordReviewOk === true) return OK;
  return fail("merger-not-authorized", "机器账号合并批准记录时，新记录须带 review 且回指的审查通过");
}

// 档位与授权配置（docs/tier.md、docs/ops/authorizations.md）：pr 阶段只许改这两个文件；release 阶段（已合入的历史）允许同时带"只能先改 main"的文件，
// 但至少含这两个文件之一；合并者必须是维护者，机器账号永远不行；单父或两父都认。
function maintainerConfigRule(facts) {
  const paths = pathsOf(facts);
  if (paths.length === 0) return fail("config-empty", "没有改动");
  if (!isRelease(facts)) {
    return paths.every(isConfigPath) ? OK : fail("config-mixed", "档位与授权配置的 PR 只能改 " + MAINTAINER_CONFIG_PATHS.join("、"));
  }
  if (!paths.some(isConfigPath) || !paths.every((path) => isConfigPath(path) || isMainFirstPath(path))) {
    return fail("config-paths", "只认改档位或授权文件、其余路径只能是只能先改 main 的文件");
  }
  if (facts.sameRepo !== true) return fail("not-same-repo", "合并必须来自本仓库");
  const count = (facts.parents ?? []).length;
  if (count !== 1 && count !== 2) return fail("bad-parents", "合并提交的父数不对");
  return facts.mergedBy === "maintainer" ? OK : fail("merger-not-authorized", "改档位或授权文件只能由维护者合并");
}

// main 维护：改守卫、CI、AI 规则、文档与豁免登记（路径都在"只能先改 main"的范围，或就是 docs/waivers.md）。
// 档位与授权文件由 maintainer-config 承接，批准记录文件由 approval-record 承接，这里一概不收。
function mainMaintenanceRule(facts) {
  const paths = pathsOf(facts);
  if (paths.length === 0) return fail("maintenance-empty", "没有改动");
  const config = paths.find(isConfigPath);
  if (config) return fail("maintenance-config", "档位与授权文件只能走 maintainer-config：" + config);
  const outside = paths.find((path) => !isMaintenancePath(path));
  if (outside) return fail("maintenance-paths", "main 维护只能改只能先改 main 的文件或 docs/waivers.md：" + outside);
  return releaseShapeLoose(facts) ?? releaseAuthorized(facts) ?? OK;
}

// D1 接入清单（M3-B 1.9b）：D2 之后 D1 会话对清单的改动。目标只能是 main，改动只能是 D1_WRITABLE 里的两个文件，状态只许 A 或 M，新模式只许 100644
// （删除、类型变化 T、未知状态、可执行位、链接都拒绝）。不读 modules。pr 阶段只回答"路径与形状有没有越界"，不是合并许可：合并由 merge-gate.mjs 按档位判定。
// release 阶段（发布链重验已合入的 main 历史：极简档的 main 第一父链，调档时回放的旧前缀；release-preview 按这个阶段预演时假设合并者已获授权）另要合并者已获授权，
// 与别的维护者类别同一写法（releaseAuthorized）：发布链在合并者核验不过时把 mergedByAuthorized 置 false 再判一次，没有这一句，本行会把不该认的合并者认成可信历史。
function d1IntakeRule(facts) {
  if (facts.baseBranch !== "main") return fail("d1-target", "D1 分支只向 main 提交");
  const changes = facts.changes ?? [];
  if (changes.length === 0) return fail("d1-empty", "D1 分支没有改动");
  for (const change of changes) {
    if (!D1_WRITABLE.includes(change.path)) return fail("d1-paths", "只能改接入清单：" + change.path);
    if (!["A", "M"].includes(change.status) || change.newMode !== "100644") return fail("d1-shape", "只能新增或修改普通文件：" + change.path);
  }
  return releaseAuthorized(facts) ?? OK;
}

// 发布（main ← integration）：pr 阶段由 release-preview 的 checkReleasePr 判定，这里只确认来自本仓库；
// release 阶段只出现在极简档链的旧发布前缀里：两父合并，第二父就是 PR 头，在 integration 第一父链上、有可信 integration-schema，且合并提交与第二父下迁移目录的树相同。
function releaseRowRule(facts) {
  if (facts.sameRepo !== true) return fail("not-same-repo", "发布 PR 的头必须来自本仓库");
  if (!isRelease(facts)) return OK;
  const parents = facts.parents ?? [];
  if (parents.length !== 2) return fail("not-merge-commit", "发布合并必须是两父的合并提交");
  if (parents[1] !== facts.headSha) return fail("release-head", "第二父不是发布 PR 的头");
  if (facts.secondParentOnChain !== true) return fail("release-chain", "第二父不在 integration 的第一父链上");
  if (facts.schemaTrusted !== true) return fail("release-schema", "第二父没有可信的 integration-schema");
  if (facts.migrationTreesEqual !== true) return fail("release-migrations", "合并提交与第二父下的迁移目录不一致");
  return releaseAuthorized(facts) ?? OK;
}

const owned = (value) => () => value;

// 每行：id、label、base（目标分支："delivery" 取 facts.deliveryBranch，"main"、"integration"，null 表示无 PR）、head（头分支正则，null 表示无 PR）、
// enabled / disabledAt（"类别未开放"开关）、sql（SQL 权限）、preview（预览方式）、evidence（"none" 或 "head-checks"：头上的 guard、verify、e2e、Vercel）、
// guardExempt（免 guard）、merge（"squash"、"merge"，null 表示不经 PR）、owner(facts)（迁移业主，无业主为 null）、rule(facts)。
// 数组顺序就是优先级。enabled: false 的行只登记；规则由后续阶段写实（见各行注释）。
const rows = [
  {
    id: "report", label: "报告", base: "delivery", head: /^report\/\d{4}-\d{2}-\d{2}$/, enabled: true,
    sql: "不许改迁移", preview: "预览放行，e2e 跑锁定验收", evidence: "head-checks", guardExempt: false, merge: "squash",
    owner: owned(null), rule: reportRule,
  },
  {
    id: "bootstrap", label: "bootstrap", base: "main", head: /^stage-0$/, enabled: true,
    sql: "引导迁移（<时间戳>_foundation_schema.sql，由 collectBatches 核对）", preview: "预览放行，e2e 跑锁定验收", evidence: "none", guardExempt: false, merge: "merge",
    owner: owned("foundation"), rule: bootstrapRule,
  },
  {
    // 阶段 5 第 30 项：fix/<板块>-<n>（含 fix/foundation-<n>）上只含声明过的破坏性迁移文件。发布链在测试库、生产库执行它之前先备份、读回核对（migrate-schema.mjs 的 backupDeclared）。
    // 业主取自文件名（规则已要求等于头分支的业主）。守卫对它仍是红（守卫自动放行只有报告、bootstrap、普通板块），合并按档位走更严审查（STRICT_CLASSES）。
    id: "destructive-migration", label: "破坏性迁移", base: "delivery", head: new RegExp("^fix\\/" + SLUG + "-[1-9][0-9]*$"), enabled: true,
    sql: "破坏性，先备份", preview: "预览放行，e2e 跑锁定验收", evidence: "head-checks", guardExempt: true, merge: "squash",
    owner: (facts) => migrationName.exec((facts.changes ?? []).find(({ path }) => isMigrationPath(path))?.path.slice(MIGRATIONS_DIR.length) ?? "")?.[2] ?? null,
    rule: destructiveRule,
  },
  {
    id: "module", label: "普通板块", base: "delivery", head: MODULE_HEAD, enabled: true,
    sql: "只追加本板块的迁移（守卫核对）", preview: "预览放行，e2e 跑锁定验收加本板块用例", evidence: "head-checks", guardExempt: false, merge: "squash",
    owner: (facts) => branchOwner(facts.headBranch ?? "") ?? null, rule: moduleRule,
  },
  {
    id: "skin", label: "装潢", base: "delivery", head: /^skin\/[\w-]+$/, enabled: true,
    sql: "不许改迁移", preview: "预览放行，e2e 跑锁定验收", evidence: "head-checks", guardExempt: true, merge: "squash",
    owner: owned(null), rule: skinRule,
  },
  {
    id: "type-sync", label: "类型同步", base: "delivery", head: FOUNDATION_FIX, enabled: true,
    sql: "不许改迁移（类型须与测试库实际结构一致）", preview: "预览放行，e2e 跑锁定验收", evidence: "none", guardExempt: true, merge: "squash",
    owner: owned(null), rule: typeSyncRule,
  },
  {
    id: "locked-test-erratum", label: "锁定测试勘误", base: "delivery", head: FOUNDATION_FIX, enabled: true,
    sql: "不许改迁移", preview: "预览放行，e2e 跑锁定验收", evidence: "head-checks", guardExempt: true, merge: "squash",
    owner: owned(null), rule: erratumRule,
  },
  {
    id: "foundation-migration", label: "追加式地基迁移", base: "delivery", head: FOUNDATION_FIX, enabled: true,
    sql: "只追加 <时间戳>_foundation_<名>.sql，按追加式白名单", preview: "预览放行，e2e 跑锁定验收", evidence: "head-checks", guardExempt: true, merge: "squash",
    owner: owned("foundation"), rule: foundationMigrationRule,
  },
  {
    id: "foundation-repair", label: "地基修订", base: "delivery", head: FOUNDATION_FIX, enabled: true,
    sql: "迁移只在批准记录允许追加时出现，且按追加式地基迁移的文件规则", preview: "预览放行，e2e 跑锁定验收", evidence: "head-checks", guardExempt: true, merge: "squash",
    owner: (facts) => (pathsOf(facts).some(isMigrationPath) ? "foundation" : null), rule: foundationRepairRule,
  },
  {
    // 2.15：挑拣式同步。同步分支从 integration 切出，只检出 MAIN_FIRST_PATHS 范围内、与 integration 不同的文件，源 main 提交写在 PR 头提交说明的 Sync-Source 里。
    // 目标永远是 integration（极简档没有 integration，所以也没有 main 同步）。守卫看不到来源事实，对它一律拒绝；判定在预演（release-preview）与发布链。
    id: "main-sync", label: "main 同步", base: "integration", head: /^sync\/main-[1-9][0-9]*$/, enabled: true,
    sql: "不许改迁移", preview: "预览放行，e2e 跑锁定验收", evidence: "none", guardExempt: true, merge: "squash",
    owner: owned(null), rule: mainSyncRule,
  },
  {
    id: "trusted-mirror", label: "镜像提交", base: null, head: null, enabled: true,
    sql: "不许改迁移", preview: "无 PR，不预览", evidence: "none", guardExempt: false, merge: null,
    owner: owned(null), rule: mirrorRule,
  },
  {
    // 发布 PR 的合并前判定（.github 是否会被改变）在 release-preview.mjs 的 checkReleasePr（2.15）；release 阶段只出现在极简档链的旧发布前缀里（第 27 项）。
    id: "release", label: "发布", base: "main", head: /^integration$/, enabled: true,
    sql: "迁移由 integration-schema 与生产迁移核验", preview: "不预览", evidence: "none", guardExempt: false, merge: "merge",
    owner: owned(null), rule: releaseRowRule,
  },
  {
    id: "approval-record", label: "批准记录", base: "main", head: /^approval\/pr-[1-9][0-9]*$/, enabled: true,
    sql: "不许改迁移", preview: "不预览", evidence: "none", guardExempt: true, merge: "merge",
    owner: owned(null), rule: approvalRecordRule,
  },
  {
    // 头正则同 main-maintenance，靠路径条件区分；先于 main-maintenance 判断。
    id: "maintainer-config", label: "档位与授权配置", base: "main", head: MAIN_SIDE_HEAD, enabled: true,
    sql: "不许改迁移", preview: "不预览", evidence: "none", guardExempt: true, merge: "merge",
    owner: owned(null), rule: maintainerConfigRule,
  },
  {
    // 路径条件用 2.15 的 MAIN_FIRST_PATHS 加 docs/waivers.md。头正则排除 d1/（M3-B 的 d1-intake 另加一行）。
    id: "main-maintenance", label: "main 维护", base: "main", head: MAIN_SIDE_HEAD, enabled: true,
    sql: "不许改迁移", preview: "不预览", evidence: "head-checks", guardExempt: true, merge: "merge",
    owner: owned(null), rule: mainMaintenanceRule,
  },
  {
    // M3-B 1.9b：d1/<日期>-<序号> → main，只许改 D1_WRITABLE 里的两个清单文件。头正则锚定，且 main-maintenance、maintainer-config 的头正则排除 d1/，所以只有本行认领它。
    // evidence 取 head-checks（词表只有 none 与 head-checks）；合并入口对本类只取头上的 guard（merge-gate.mjs、tier.mjs 的 checksForClass），不要 verify、e2e、Vercel。
    id: "d1-intake", label: "D1 接入清单", base: "main", head: /^d1\/[a-z0-9][a-z0-9-]{0,62}$/, enabled: true,
    sql: "不许改迁移", preview: "不预览", evidence: "head-checks", guardExempt: false, merge: "merge",
    owner: owned(null), rule: d1IntakeRule,
  },
];

export const CLASS_TABLE = Object.freeze(rows.map((row) => Object.freeze({ disabledAt: null, ...row })));

const isOpen = (row) => row.enabled === true && !row.disabledAt;

function targetMatches(row, baseBranch, deliveryBranch) {
  if (row.base === null) return baseBranch === null || baseBranch === undefined;
  return baseBranch === (row.base === "delivery" ? deliveryBranch : row.base);
}

function headMatches(row, headBranch) {
  if (row.head === null) return headBranch === null || headBranch === undefined;
  return typeof headBranch === "string" && row.head.test(headBranch);
}

// 只看分支名，给 preview-evidence.mjs 用：目标与头分支都对得上、且已开放的类别 id。未知返回 []。
export function branchCandidates(baseBranch, headBranch, deliveryBranch = "integration") {
  return CLASS_TABLE
    .filter((row) => isOpen(row) && targetMatches(row, baseBranch, deliveryBranch) && headMatches(row, headBranch))
    .map(({ id }) => id);
}

// 预览槽位（3.2）：开启槽位后，所有目标为 integration 的同仓库 PR 预览都要槽位（应用按提交号绑定槽位，不分类别）；目标为 main 的不要。
// 类别只决定 apply 能不能建槽位的内容，不决定要不要槽位。
export function requiresSlot({ baseBranch }) {
  return baseBranch === "integration";
}

// 依优先级找第一个目标、头分支都对得上且 rule 成立的行。
// 成功：{ ok: true, classId, label, owner, typeSync, evidence, guardExempt, merge }；main 同步另带 syncSource（源 main 提交，发布链条目原样保留）。
// 失败：{ ok: false, candidates, reasons, details }：candidates 是目标、头分支对得上的行（含未开放的），按表的顺序；
// reasons 逐行写"类别：未满足的条件"，details 是同一批的 { classId, code, reason }，code 是英文代码。
// reasons 与 details 从优先级最低（最宽）的类别排起：窄类别只会说"形状不对"，最宽的那个才说得清缺什么（例如地基修订缺批准记录），
// 调用方只取前几条时，这一条不会被挤掉。
// opts.covered(disabledAt)：release 阶段，曾开放、此后关闭的行（disabledAt 非空），被分类的合并是否在 disabledAt 的祖先（含自身）之上；没给按"不是"。
// opts.table：换一张表（只给测试造"关闭过"的行用；生产调用方一律不传，用 CLASS_TABLE）。
export function classify(facts, opts = {}) {
  if (!["pr", "release"].includes(facts?.phase)) throw new TypeError("classify needs phase \"pr\" or \"release\"");
  const delivery = facts.deliveryBranch ?? "integration";
  const candidates = [];
  const reasons = [];
  const details = [];
  for (const row of opts.table ?? CLASS_TABLE) {
    if (!targetMatches(row, facts.baseBranch, delivery) || !headMatches(row, facts.headBranch)) continue;
    candidates.push(row.id);
    const open = isOpen(row) || (facts.phase === "release" && Boolean(row.disabledAt) && opts.covered?.(row.disabledAt) === true);
    const result = open ? row.rule(facts) : notBuilt();
    if (result.ok) {
      return {
        ok: true, classId: row.id, label: row.label, owner: row.owner(facts) ?? null, typeSync: row.id === "type-sync",
        evidence: row.evidence, guardExempt: row.guardExempt, merge: row.merge,
        ...(row.id === "main-sync" ? { syncSource: facts.sourceSha } : {}),
      };
    }
    reasons.unshift(row.id + "：" + result.reason);
    details.unshift({ classId: row.id, code: result.code, reason: result.reason });
  }
  return { ok: false, candidates, reasons, details };
}
