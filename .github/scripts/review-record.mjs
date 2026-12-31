// 审查回执的纯函数（M6B 2.7a）：PR 类别、要不要审、清单轻重、审查者回复的解析、回执校验、转换成 M5 读的 review.json 与提交状态。
// 本文件只含纯函数与常量：导入与调用都不读环境变量、不起子进程、不读写文件、不联网；外部读取（gh、git）只通过调用方传入的函数。
// 不检出、不执行 PR 代码：对 PR 内容只读文本（blobReaderApi、blobReaderGit 读到的文件文本只交给 M5 的 isOwnerFlagFlip 去解析），不运行其中任何东西。
// 只导入 ./change-classes.mjs、./path-pattern.mjs、./tier.mjs（M5 的可信副本走查要求，.github/scripts 之内）与 node: 模块；不得导入 guard.mjs，不得另存一份路径表：
// 哪些路径要更严审查、本板块开关翻转怎样豁免，全部只通过 M5 的 requiredChecklistFor、reviewRequirement 判定。
// 2.7b 在本文件末尾（"以下含 I/O"那一行之后）加 readReviewRecord、validateExempt 与命令行入口 record、verify、tier：只在函数被调用时读环境变量、起子进程（gh、git）、写文件，
// 导入本文件仍然无副作用；那一行之前的纯函数部分仍遵守上面的"不读环境变量、不起子进程、不读写文件"。
//
// 一份完整的合法回执（测试的正例照抄它；<40 位> 处是 40 位小写十六进制）：
// {"schema":1,"pr":12,"headSha":"<40 位>","baseRef":"integration","baseSha":"<40 位>","diffBase":"<40 位>","kind":"module","authorFamily":"openai","authorSource":"argument","authorSession":"cez-run-1","reviewerFamily":"anthropic","reviewerSession":"claude-0a1b2c3d4e5f","reviewerTool":"claude-cli","checklist":"standard","round":1,"verdict":"approve","findings":[{"id":"F1","kind":"suggest","severity":"P3","risk":"normal","path":"src/a.ts","summary":"命名可以更清楚","repro":"","gate":"none","disposition":"deferred"}],"closesDebt":[],"truncated":0,"createdAt":"2026-12-14T09:30:00Z"}
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MIGRATIONS_DIR, requiredChecklistFor, reviewRequirement } from "./change-classes.mjs";
import { matchesPathPattern } from "./path-pattern.mjs";
import { deliveryBranchFor, isTier, readTier } from "./tier.mjs";

export const RECEIPT_SCHEMA = 1;
export const FAMILIES = Object.freeze(["anthropic", "openai", "google", "other"]);
export const CLI_FAMILY = Object.freeze({ claude: "anthropic", codex: "openai" });
export const AUTHOR_SOURCES = Object.freeze(["argument", "pr-body", "graph"]);
export const REVIEWER_TOOLS = Object.freeze(["claude-cli", "codex-cli", "manual"]);
export const GATES = Object.freeze(["F2-testnet", "G2-prod", "none"]);
// 处置只有三种：关闭靠 2.23 的关闭行，复现不出靠 2.20 的 repro.json，没有任何一步能把 fixed、disputed 写进已签发的回执。
export const DISPOSITIONS = Object.freeze(["open", "deferred", "dismissed"]);
// 与 M5 类别表 skin 行相同。
export const SKIN_PATHS = Object.freeze(["DESIGN.md", "src/app/globals.css", "src/app/layout.tsx", "src/app/page.tsx"]);
// 与 M5 的 MAINTAINER_CONFIG_PATHS 相同（测试逐项核对）：改它们的 PR 由你决定，不经审查。docs/waivers.md 不在其中，它按更严清单审查。
export const POLICY_FILES = Object.freeze(["docs/tier.md", "docs/ops/authorizations.md"]);
export const EXECUTORS = Object.freeze(["cloud", "local"]);
// 与 branchOwner 的正则写法相同。
export const SLUG = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";

const SHA40 = /^[0-9a-f]{40}$/;
const KEY12 = /^[0-9a-f]{12}$/;
const DIGEST16 = /^[0-9a-f]{16}$/;
const SESSION = /^[A-Za-z0-9._:-]{1,80}$/;
const DEBT_ID = /^D-[1-9][0-9]*-[A-Za-z0-9_-]{1,24}$/;
const FINDING_ID = /^[A-Za-z0-9_-]{1,24}$/;
const CREATED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const MAX_BLOB_BYTES = 1024 * 1024;

const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const isSha = (value) => typeof value === "string" && SHA40.test(value);
const sameKeys = (value, keys) => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// ───────── 类别 ─────────

// 与 M5 类别表同一写法：module/foundation 与 fix/foundation-<n> 留给地基类别，不算普通板块。
const REPORT_HEAD = /^report\/\d{4}-\d{2}-\d{2}$/;
const APPROVAL_HEAD = /^approval\/pr-[1-9][0-9]*$/;
const MODULE_HEAD = new RegExp("^module/(" + SLUG + ")$");
const FIX_HEAD = new RegExp("^fix/(" + SLUG + ")-[1-9][0-9]*$");
const SKIN_HEAD = /^skin\/[\w-]+$/;
const SYNC_HEAD = /^sync\/main-[1-9][0-9]*$/;
const FOUNDATION_FIX_HEAD = /^fix\/foundation-[1-9][0-9]*$/;

// 返回类别字符串或 null。自上而下取第一条；deliveryBranch 由调用方按 allowsDirectMain(readTier()) 传入（极简档为 main）。
export function kindOf({ baseRef, headRef, deliveryBranch = "integration" } = {}) {
  if (typeof baseRef !== "string" || typeof headRef !== "string") return null;
  if (REPORT_HEAD.test(headRef)) return "report";
  if (APPROVAL_HEAD.test(headRef)) return "approval";
  if (baseRef === deliveryBranch) {
    const owner = MODULE_HEAD.exec(headRef)?.[1] ?? FIX_HEAD.exec(headRef)?.[1];
    if (owner !== undefined && owner !== "foundation") return "module";
  }
  if (baseRef === "main") {
    if (headRef === "stage-0") return "foundation";
    if (headRef === "integration") return "release";
    if (headRef.startsWith("d1/")) return "d1";
    return "maintenance";
  }
  if (baseRef === "integration") return "maintainer-class";
  return null;
}

// changes：[{ path, status }]（status 为 A、M、D，可带 oldMode、newMode），也接受路径字符串；列不全（不是数组或有一项没有路径）一律当 null，只会更严。
function normalizeChanges(changes) {
  if (!Array.isArray(changes)) return null;
  const list = [];
  for (const item of changes) {
    const change = typeof item === "string" ? { path: item } : item;
    if (!isPlain(change) || typeof change.path !== "string" || change.path === "") return null;
    list.push(change);
  }
  return list;
}

const KIND_CLASS = Object.freeze({
  module: "module", report: "report", release: "release", foundation: "bootstrap", d1: "d1-intake", maintenance: "main-maintenance", approval: "approval-record",
});
const TYPES_FILE = "src/lib/database.types.ts";
const FOUNDATION_MIGRATION = MIGRATIONS_DIR + "*_foundation_*.sql";
const plainMode = (mode) => mode === undefined || mode === "100644";

// 本卷的类别 kind 只看分支名，M5 的共用判定要 classId，这里翻译一次。认不出的 kind 与认不出的形状一律按 foundation-repair（M5 STRICT_CLASSES 的成员，不论路径一律严审）。
export function classIdFor({ kind, headRef, changes } = {}) {
  if (typeof kind === "string" && Object.hasOwn(KIND_CLASS, kind)) return KIND_CLASS[kind];
  if (kind !== "maintainer-class" || typeof headRef !== "string") return "foundation-repair";
  const list = normalizeChanges(changes);
  if (list !== null && list.length > 0 && SKIN_HEAD.test(headRef) && list.every(({ path }) => SKIN_PATHS.includes(path))) return "skin";
  if (SYNC_HEAD.test(headRef)) return "main-sync";
  if (list !== null && FOUNDATION_FIX_HEAD.test(headRef)) {
    if (list.length === 1 && list[0].path === TYPES_FILE && list[0].status === "M" && list[0].oldMode === list[0].newMode) return "type-sync";
    if (list.length > 0 && list.every((change) => change.status === "A" && plainMode(change.newMode) && matchesPathPattern(change.path, FOUNDATION_MIGRATION))) return "foundation-migration";
  }
  return "foundation-repair";
}

// 这个 PR 要不要审查。tier 为 null（读不出）按 high；strictCtx = { headBranch, readBlob } 就是 M5 共用判定的 ctx。
// 本板块把自己的交付开关从 false 改成 true 不算命中（M5 isOwnerFlagFlip）；没有 strictCtx.readBlob 时一个开关文件也不豁免，只会更严。
export function reviewRequired({ kind, tier, headRef, changes, strictCtx } = {}) {
  const list = normalizeChanges(changes);
  if (list !== null && list.some(({ path }) => POLICY_FILES.includes(path))) return false;
  if (kind === "report" || kind === "approval" || kind === null || kind === undefined) return false;
  const level = isTier(tier) ? tier : "high";
  if (kind === "d1" && level === "minimal") return false;
  if (kind === "module" && level !== "minimal") return true;
  return reviewRequirement(classIdFor({ kind, headRef, changes: list }), list, strictCtx ?? {}).required;
}

// "strict" 或 "standard"：M5 的 requiredChecklistFor；列不全（changes 为 null）一律 strict。
export function requiredChecklist({ kind, headRef, changes, strictCtx } = {}) {
  const list = normalizeChanges(changes);
  return requiredChecklistFor(classIdFor({ kind, headRef, changes: list }), list, strictCtx ?? {});
}

// ───────── 读目标侧、PR 头侧文件文本（M5 isOwnerFlagFlip 的 readBlob） ─────────

function safeRepoPath(path) {
  if (typeof path !== "string" || path === "" || path.startsWith("/") || path.includes("\\") || CONTROL.test(path)) return false;
  return path.split("/").every((name) => name !== "" && name !== "." && name !== "..");
}

const decoder = new TextDecoder("utf-8", { fatal: true });

// side 为 "base"（目标分支当前头）或 "head"（PR 头）；读不到（不存在、404、不是普通文件、超过 1 MB、不是有效 UTF-8、任何出错）一律返回 null。
// gh(args) → { status, stdout, stderr }：只发 GET，只读 contents 接口；record、verify 在 GitHub Actions 里没有 PR 的检出，只能走它。
export function blobReaderApi({ gh, baseRef, headSha } = {}) {
  return (side, path) => {
    const ref = side === "base" ? baseRef : side === "head" ? headSha : null;
    if (typeof gh !== "function" || typeof ref !== "string" || ref === "" || CONTROL.test(ref) || !safeRepoPath(path)) return null;
    if (side === "head" && !SHA40.test(ref)) return null;
    try {
      const result = gh(["api", "--method", "GET", "repos/{owner}/{repo}/contents/" + path.split("/").map(encodeURIComponent).join("/") + "?ref=" + encodeURIComponent(ref)]);
      if (!result || result.status !== 0 || typeof result.stdout !== "string") return null;
      const body = JSON.parse(result.stdout);
      if (!isPlain(body) || body.type !== "file" || body.encoding !== "base64" || typeof body.content !== "string" ||
          !Number.isSafeInteger(body.size) || body.size > MAX_BLOB_BYTES) return null;
      const bytes = Buffer.from(body.content, "base64");
      return bytes.length > MAX_BLOB_BYTES ? null : decoder.decode(bytes);
    } catch {
      return null;
    }
  };
}

const SAFE_REV = /^[A-Za-z0-9][A-Za-z0-9._/@^~{}+-]*$/;

// git(args) → 字符串（出错时抛）：只运行 git show <版本>:<路径>。review-run.mjs 的 baseRev 是 origin/<目标>、headRev 是被审提交；
// debt.mjs 对已合并的 PR 取合并提交的第一父与合并提交本身。
export function blobReaderGit({ git, baseRev, headRev } = {}) {
  return (side, path) => {
    const rev = side === "base" ? baseRev : side === "head" ? headRev : null;
    if (typeof git !== "function" || typeof rev !== "string" || !SAFE_REV.test(rev) || !safeRepoPath(path)) return null;
    try {
      const text = git(["show", rev + ":" + path]);
      return typeof text === "string" && Buffer.byteLength(text, "utf8") <= MAX_BLOB_BYTES ? text : null;
    } catch {
      return null;
    }
  };
}

// ───────── 同家族审查的适用范围（M2 手册同名表前两行，逐格相同；接口审查 F31，M6B-RD-24） ─────────

// match：命中这一行的 { kind, checklist }（checklist 为 null 表示任意）；executors：这一行在哪些执行器上有效；
// minimal、standard、high：这一档里同家族回执是 "allow"（允许同家族）、"deny"（必须另一家族）还是 "none"（不要求审查，回执一律被 V6 拒绝）。
// 第 3 行是"要审的其余类别"，三档全是 deny；表里"任何类别里出现高风险意见"一行不是这里的事，由 V13 单独拒绝。
export const SAME_FAMILY_ALLOWED = Object.freeze([
  Object.freeze({
    category: "普通板块 PR", match: Object.freeze([Object.freeze({ kind: "module", checklist: "standard" })]),
    executors: Object.freeze(["cloud", "local"]), minimal: "none", standard: "allow", high: "deny",
  }),
  Object.freeze({
    category: "地基", match: Object.freeze([Object.freeze({ kind: "foundation", checklist: null })]),
    executors: Object.freeze(["local"]), minimal: "allow", standard: "allow", high: "deny",
  }),
  Object.freeze({
    category: "要审的其余类别",
    match: Object.freeze([
      ...["maintainer-class", "maintenance", "release", "d1"].map((kind) => Object.freeze({ kind, checklist: null })),
      Object.freeze({ kind: "module", checklist: "strict" }),
    ]),
    executors: Object.freeze(["cloud", "local"]), minimal: "deny", standard: "deny", high: "deny",
  }),
]);

// tier 为 null（读不出）按 high，executor 读不出按 cloud，都取更严的一边；没有任何一行命中也是 false。
export function sameFamilyAllowed({ kind, required, tier, executor } = {}) {
  const level = isTier(tier) ? tier : "high";
  const where = EXECUTORS.includes(executor) ? executor : "cloud";
  const row = SAME_FAMILY_ALLOWED.find(({ match }) => match.some((rule) => rule.kind === kind && (rule.checklist === null || rule.checklist === required)));
  return row !== undefined && row.executors.includes(where) && row[level] === "allow";
}

// ───────── 审查者回复的解析 ─────────

const VERDICT_LINE = /^VERDICT: (approve|changes|human)$/;

// 取最后一个独占一行的 REVIEW-FINDINGS 与其后第一个 END-REVIEW-FINDINGS 之间的文字 JSON.parse；
// END-REVIEW-FINDINGS 之后只允许空行和一行 VERDICT。有任何错误时 verdict 为 null、findings 与 closes 为空（调用方只看 errors 是否为空）。
// 错误码：no-findings-block、bad-json、not-object、no-verdict、trailing-text、too-long。
// too-long：回执校验 V1 会以 size 拒收的大小问题（意见超过 MAX_FINDINGS 项、字符串含换行或控制字符、repro 超过 MAX_REPRO 字、path 或 summary 超过 MAX_TEXT 字），
// 在解析时就报出来，审查脚本借"按格式重问一次"让审查者写短，不必等到回执校验才整轮作废。
export function parseReviewerOutput(text) {
  const failed = (errors) => ({ verdict: null, findings: [], closes: [], errors });
  if (typeof text !== "string") return failed(["no-findings-block"]);
  const lines = text.split(/\r?\n/);
  let start = -1;
  for (let i = lines.length - 1; i >= 0 && start < 0; i -= 1) if (lines[i].trim() === "REVIEW-FINDINGS") start = i;
  if (start < 0) return failed(["no-findings-block"]);
  let end = -1;
  for (let i = start + 1; i < lines.length && end < 0; i += 1) if (lines[i].trim() === "END-REVIEW-FINDINGS") end = i;
  if (end < 0) return failed(["no-findings-block"]);

  const errors = [];
  let findings = [];
  let closes = [];
  let parsed;
  try {
    parsed = JSON.parse(lines.slice(start + 1, end).join("\n"));
  } catch {
    errors.push("bad-json");
  }
  if (!errors.includes("bad-json")) {
    const keys = isPlain(parsed) ? Object.keys(parsed) : [];
    if (!isPlain(parsed) || !Array.isArray(parsed.findings) || keys.some((key) => key !== "findings" && key !== "closes") ||
        (Object.hasOwn(parsed, "closes") && (!Array.isArray(parsed.closes) || parsed.closes.some((item) => typeof item !== "string")))) {
      errors.push("not-object");
    } else {
      findings = parsed.findings;
      closes = parsed.closes ?? [];
      if (oversize(findings, closes)) errors.push("too-long");
    }
  }

  const after = lines.slice(end + 1).filter((line) => line.trim() !== "");
  const verdicts = after.filter((line) => VERDICT_LINE.test(line.trimEnd()));
  if (verdicts.length === 0) errors.push("no-verdict");
  if (after.length > verdicts.length || verdicts.length > 1) errors.push("trailing-text");
  if (errors.length > 0) return failed(errors);
  return { verdict: VERDICT_LINE.exec(verdicts[0].trimEnd())[1], findings, closes, errors: [] };
}

// ───────── 回执校验 ─────────

const RECEIPT_KEYS = Object.freeze([
  "schema", "pr", "headSha", "baseRef", "baseSha", "diffBase", "kind", "authorFamily", "authorSource", "authorSession", "reviewerFamily", "reviewerSession",
  "reviewerTool", "checklist", "round", "verdict", "findings", "closesDebt", "truncated", "createdAt",
]);
const FINDING_KEYS = Object.freeze(["id", "kind", "severity", "risk", "path", "summary", "repro", "gate", "disposition"]);
const MAX_FINDINGS = 40;
const MAX_TEXT = 300;
// repro 常是一整条命令（带文件路径和用例名），单独放宽；path、summary 仍是 MAX_TEXT。整份回执的总量另有 MAX_RECEIPT_CHARS。
const MAX_REPRO = 1000;
export const REVIEW_LIMITS = Object.freeze({ findings: MAX_FINDINGS, text: MAX_TEXT, repro: MAX_REPRO });
const tooLongField = (item) => isPlain(item) && ((typeof item.path === "string" && item.path.length > MAX_TEXT) ||
  (typeof item.summary === "string" && item.summary.length > MAX_TEXT) || (typeof item.repro === "string" && item.repro.length > MAX_REPRO));
// 审查者回复里会进回执的部分（意见的已知字段、closes）有没有回执校验会拒收的大小问题；审查者多写的字段之后会被丢掉，不算。
const oversize = (findings, closes) => findings.length > MAX_FINDINGS || closes.some((item) => CONTROL.test(item)) ||
  findings.some((item) => tooLongField(item) || (isPlain(item) && FINDING_KEYS.some((key) => stringProblems(item[key]))));

const login = (value) => (typeof value === "string" && value !== "" ? value.toLowerCase() : null);

// 回执里每个字符串（含嵌套）：控制字符、过长。
function stringProblems(value, depth = 0) {
  if (typeof value === "string") return CONTROL.test(value);
  if (depth > 4 || value === null || typeof value !== "object") return false;
  return Object.values(value).some((item) => stringProblems(item, depth + 1));
}

// 校验一份回执：{ ok, errors, required }。errors 是去重的错误码，按 V1 到 V13 的顺序，全部收集；required 是按 ctx 算出的清单轻重（"strict" 或 "standard"）。
// ctx = { mode: "pr" | "local", inputPr, pr: { number, headSha, baseRef, headRef, sameRepo, state }, local: { head, branch, mainSha }, changes, strictCtx,
//         tier, executor, actor, maintainer, machine, deliveryBranch }；
// 被审 PR 的类别与清单轻重都由 ctx 重新算（kindOf、requiredChecklist），不采信回执自己写的 kind、checklist。
// 地基的本地提交（mode 为 local）按地基算：kind 取 foundation，不查提交者。
export function validateReceipt(receipt, ctx = {}) {
  const mode = ctx.mode;
  if (mode !== "pr" && mode !== "local") return { ok: false, errors: ["schema"], required: "strict" };
  const pr = isPlain(ctx.pr) ? ctx.pr : {};
  const local = isPlain(ctx.local) ? ctx.local : {};
  const tier = isTier(ctx.tier) ? ctx.tier : "high";
  const executor = EXECUTORS.includes(ctx.executor) ? ctx.executor : "cloud";
  const deliveryBranch = typeof ctx.deliveryBranch === "string" ? ctx.deliveryBranch : deliveryBranchFor(tier);
  const headRef = mode === "pr" ? pr.headRef : local.branch;
  const kind = mode === "pr" ? kindOf({ baseRef: pr.baseRef, headRef: pr.headRef, deliveryBranch }) : "foundation";
  const required = requiredChecklist({ kind, headRef, changes: ctx.changes, strictCtx: ctx.strictCtx });
  const errors = [];
  const add = (code) => {
    if (!errors.includes(code)) errors.push(code);
  };
  if (!isPlain(receipt)) return { ok: false, errors: ["schema"], required };

  // V1：形状与大小
  if (receipt.schema !== RECEIPT_SCHEMA || !sameKeys(receipt, RECEIPT_KEYS) || !isSha(receipt.baseSha) || !isSha(receipt.diffBase) ||
      typeof receipt.createdAt !== "string" || !CREATED_AT.test(receipt.createdAt) || !Array.isArray(receipt.findings)) add("schema");
  const findings = Array.isArray(receipt.findings) ? receipt.findings : [];
  if (findings.length > MAX_FINDINGS || stringProblems(receipt) || findings.some(tooLongField)) add("size");

  // V2、V3：被审对象与目标
  if (mode === "pr") {
    if (!(Number.isSafeInteger(receipt.pr) && receipt.pr >= 1 && receipt.pr === ctx.inputPr && receipt.pr === pr.number)) add("pr");
    if (!(isSha(receipt.headSha) && receipt.headSha === pr.headSha)) add("stale-head");
    if (pr.state !== "open") add("pr-closed");
    if (pr.sameRepo !== true) add("cross-repo");
    if (receipt.baseRef !== pr.baseRef || (pr.baseRef !== "integration" && pr.baseRef !== "main")) add("base-changed");
  } else {
    if (receipt.pr !== null) add("pr");
    if (!(isSha(receipt.headSha) && receipt.headSha === local.head)) add("stale-head");
    if (local.branch !== "stage-0" || receipt.baseRef !== "main" || !(isSha(receipt.baseSha) && receipt.baseSha === local.mainSha)) add("base-changed");
  }

  // V4：提交者（本地提交不提交，不查）
  if (mode === "pr") {
    const actor = login(ctx.actor);
    const maintainer = login(ctx.maintainer);
    const machine = login(ctx.machine);
    if (actor === null || (actor !== maintainer && actor !== machine)) add("actor");
    if (receipt.reviewerTool === "manual" && (actor === null || actor !== maintainer)) add("manual-actor");
  }

  // V5：身份字段
  if (!FAMILIES.includes(receipt.authorFamily) || !FAMILIES.includes(receipt.reviewerFamily) || !AUTHOR_SOURCES.includes(receipt.authorSource) ||
      !REVIEWER_TOOLS.includes(receipt.reviewerTool) || ![receipt.authorSession, receipt.reviewerSession].every((value) => typeof value === "string" && SESSION.test(value))) add("family");

  // V6：类别
  if (mode === "pr") {
    if (kind === null || receipt.kind !== kind || !reviewRequired({ kind, tier, headRef, changes: ctx.changes, strictCtx: ctx.strictCtx })) add("kind");
  } else if (receipt.kind !== "foundation") {
    add("kind");
  }

  // V7：清单
  if (receipt.checklist !== "standard" && receipt.checklist !== "strict") add("checklist-too-weak");
  else if (required === "strict" && receipt.checklist !== "strict") add("checklist-too-weak");

  // V8：同家族
  const same = typeof receipt.authorFamily === "string" && receipt.authorFamily === receipt.reviewerFamily;
  const sameOk = sameFamilyAllowed({ kind, required, tier, executor });
  if (same && !sameOk) add("same-family");

  // V9 到 V12：结论与意见
  const ids = new Set();
  let openMusts = 0;
  for (const item of findings) {
    if (!isPlain(item)) {
      add("finding");
      continue;
    }
    const hasArbitration = Object.hasOwn(item, "arbitration");
    if (!FINDING_KEYS.every((key) => Object.hasOwn(item, key)) || Object.keys(item).length !== FINDING_KEYS.length + (hasArbitration ? 1 : 0)) add("finding");
    if (typeof item.id !== "string" || !FINDING_ID.test(item.id) || ids.has(item.id)) add("finding");
    else ids.add(item.id);
    if (!["must", "suggest"].includes(item.kind) || !["P1", "P2", "P3"].includes(item.severity) || !["high", "normal"].includes(item.risk) ||
        !GATES.includes(item.gate) || !DISPOSITIONS.includes(item.disposition) ||
        [item.path, item.summary, item.repro].some((value) => typeof value !== "string")) add("finding");
    if (item.kind === "suggest" && item.disposition !== "deferred") add("finding");
    if (item.kind === "must" && item.disposition !== "open" && item.disposition !== "dismissed") add("finding");
    if (item.disposition === "dismissed") {
      const arbitration = item.arbitration;
      if (!isPlain(arbitration) || !sameKeys(arbitration, ARBITRATION_REF_KEYS) || !Number.isSafeInteger(arbitration.round) || arbitration.round < 1 || arbitration.round > 50 ||
          !FAMILIES.includes(arbitration.family) || (!sameOk && arbitration.family === receipt.authorFamily) || !isSha(arbitration.headSha) || !DIGEST16.test(String(arbitration.digest))) add("finding");
    } else if (hasArbitration) {
      add("finding");
    }
    if (item.kind === "must" && item.disposition === "open") {
      openMusts += 1;
      if (typeof item.repro !== "string" || item.repro.trim() === "") add("missing-repro");
    }
    if (item.risk === "high" && item.severity === "P1" && item.kind === "suggest" && item.gate === "none") add("high-risk-gate");
    if (same && item.risk === "high") add("high-risk-same-family");
  }
  if (!["approve", "changes", "human"].includes(receipt.verdict) || (receipt.verdict === "approve" && openMusts > 0) || (receipt.verdict === "changes" && openMusts === 0)) add("verdict-findings");
  if (!Number.isSafeInteger(receipt.round) || receipt.round < 1 || receipt.round > 50) add("round");
  if (!Array.isArray(receipt.closesDebt) || receipt.closesDebt.some((value) => typeof value !== "string" || !DEBT_ID.test(value))) add("closes");
  if (!Number.isSafeInteger(receipt.truncated) || receipt.truncated < 0) add("finding");

  return { ok: errors.length === 0, errors, required };
}

// ───────── 仲裁记录（M6B 批量审查修复⑤）：驳回要由签发工作流留下证据，本地文件说了不算 ─────────
//
// 流程：changes 回执签发时，状态描述带 o=<原回执摘要>（originDigest：头提交、轮次、作者与审查者的家族与会话、全部处置为 open 的必修意见的键）；
// 仲裁者的裁决由执行器组成"仲裁记录"（verdict 为 arbitration）经同一个签发工作流提交，签发端核对：提交者、PR 头与目标、类别、家族与会话、
// 记录里声称的原回执摘要在这个头提交上确有一条工作流（github-actions[bot]）发的 changes 状态、裁决的意见键都在原回执的必修意见键里；
// 通过后每条 dismiss 发一条 independent-review-arbitration 状态（描述 dismiss k=<意见键> pr=<PR> r<轮次> f=<仲裁者家族> d=<摘要>）。
// 之后回执里处置为 dismissed 的意见必须带 arbitration { round, family, headSha, digest }，签发端按这些字段重算描述，在 headSha 上找到那条状态才通过。
// 能保证到哪一层与 2.7a 一致：执行器如实记录仲裁者是谁，防的是本地文件被改、被伪造，不防恶意提交者自己调用工作流。

export const ARBITRATION_CONTEXT = "independent-review-arbitration";
export const ARBITRATION_REF_KEYS = Object.freeze(["round", "family", "headSha", "digest"]);
const ARBITRATION_KEYS = Object.freeze([
  "schema", "pr", "headSha", "baseRef", "kind", "verdict", "round", "authorFamily", "reviewerFamily", "reviewerSession", "mustKeys", "family", "session", "rulings", "createdAt",
]);
const RULINGS = Object.freeze(["uphold", "dismiss"]);

const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");

// 意见的键：path 与 summary 拼接后的 SHA-256 前 12 位（重提、已仲裁、原回执的匹配都用它）。
export function findingKey(item) {
  return sha256Hex(String(item?.path) + "\0" + String(item?.summary)).slice(0, 12);
}

// 键排好序的 JSON（嵌套对象也排序），摘要的输入固定不随键的书写顺序变。
export function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  return JSON.stringify(value);
}
const digest16 = (value) => sha256Hex(canonicalJson(value)).slice(0, 16);

// 回执里处置为 open 的必修意见的键（去重、排序）。
export function openMustKeys(receipt) {
  const keys = (Array.isArray(receipt?.findings) ? receipt.findings : []).filter((item) => item?.kind === "must" && item?.disposition === "open").map(findingKey);
  return [...new Set(keys)].sort();
}

// 原回执摘要：绑定头提交、轮次、作者与审查者（家族、会话）和全部 open 必修意见的键；changes 状态的描述里带它。
export function originDigest(receipt) {
  return digest16({
    v: 1, pr: receipt?.pr ?? null, headSha: receipt?.headSha, round: receipt?.round, authorFamily: receipt?.authorFamily, reviewerFamily: receipt?.reviewerFamily,
    reviewerSession: receipt?.reviewerSession, mustKeys: openMustKeys(receipt),
  });
}

// 一条 dismiss 裁决的摘要与状态描述；签发端发状态、执行器与签发端核对"已仲裁"都用这两个函数。
export function arbitrationDigest({ pr, headSha, key, round, family, session, origin }) {
  return digest16({ v: 1, pr, headSha, key, round, family, session, origin });
}
export function arbitrationDescription({ pr, key, round, family, digest }) {
  return `dismiss k=${key} pr=${pr} r${round} f=${family} d=${digest}`;
}

// 仲裁记录里每条 dismiss 的 { key, digest, description }（签发端按 description 发状态，执行器按 digest 记进 dismissed.json 并核对）。receipt 必须已通过 validateArbitration。
export function arbitrationEntries(receipt) {
  const origin = digest16({
    v: 1, pr: receipt.pr, headSha: receipt.headSha, round: receipt.round, authorFamily: receipt.authorFamily, reviewerFamily: receipt.reviewerFamily,
    reviewerSession: receipt.reviewerSession, mustKeys: receipt.mustKeys,
  });
  return receipt.rulings.filter((item) => item.ruling === "dismiss").map((item) => {
    const digest = arbitrationDigest({ pr: receipt.pr, headSha: receipt.headSha, key: item.key, round: receipt.round, family: receipt.family, session: receipt.session, origin });
    return { key: item.key, digest, description: arbitrationDescription({ pr: receipt.pr, key: item.key, round: receipt.round, family: receipt.family, digest }) };
  });
}

// 校验一份仲裁记录：{ ok, errors }。ctx 同 validateReceipt 的 pr 模式，另有 originDescriptions：这个头提交上 workflow 发的 failure 状态的描述数组（读不到或还没读时给 null，跳过 origin 一项）。
// 错误码：schema、pr、stale-head、pr-closed、cross-repo、base-changed、actor、kind、family、same-family、arbitrator-session、round、arbitration、origin。
export function validateArbitration(receipt, ctx = {}) {
  const errors = [];
  const add = (code) => {
    if (!errors.includes(code)) errors.push(code);
  };
  if (!isPlain(receipt)) return { ok: false, errors: ["schema"] };
  const pr = isPlain(ctx.pr) ? ctx.pr : {};
  const tier = isTier(ctx.tier) ? ctx.tier : "high";
  const executor = EXECUTORS.includes(ctx.executor) ? ctx.executor : "cloud";
  const deliveryBranch = typeof ctx.deliveryBranch === "string" ? ctx.deliveryBranch : deliveryBranchFor(tier);
  if (receipt.schema !== RECEIPT_SCHEMA || !sameKeys(receipt, ARBITRATION_KEYS) || receipt.verdict !== "arbitration" || typeof receipt.createdAt !== "string" || !CREATED_AT.test(receipt.createdAt)) add("schema");
  if (!(Number.isSafeInteger(receipt.pr) && receipt.pr >= 1 && receipt.pr === ctx.inputPr && receipt.pr === pr.number)) add("pr");
  if (!(isSha(receipt.headSha) && receipt.headSha === pr.headSha)) add("stale-head");
  if (pr.state !== "open") add("pr-closed");
  if (pr.sameRepo !== true) add("cross-repo");
  if (receipt.baseRef !== pr.baseRef || (pr.baseRef !== "integration" && pr.baseRef !== "main")) add("base-changed");
  const actor = login(ctx.actor);
  if (actor === null || (actor !== login(ctx.maintainer) && actor !== login(ctx.machine))) add("actor");
  const kind = kindOf({ baseRef: pr.baseRef, headRef: pr.headRef, deliveryBranch });
  if (kind === null || receipt.kind !== kind || !reviewRequired({ kind, tier, headRef: pr.headRef, changes: ctx.changes, strictCtx: ctx.strictCtx })) add("kind");
  if (![receipt.authorFamily, receipt.reviewerFamily, receipt.family].every((value) => FAMILIES.includes(value)) ||
      ![receipt.reviewerSession, receipt.session].every((value) => typeof value === "string" && SESSION.test(value))) add("family");
  else {
    const required = requiredChecklist({ kind, headRef: pr.headRef, changes: ctx.changes, strictCtx: ctx.strictCtx });
    if (receipt.family === receipt.authorFamily && !sameFamilyAllowed({ kind, required, tier, executor })) add("same-family");
    if (receipt.session === receipt.reviewerSession) add("arbitrator-session");
  }
  if (!Number.isSafeInteger(receipt.round) || receipt.round < 1 || receipt.round > 50) add("round");
  const keysOk = Array.isArray(receipt.mustKeys) && receipt.mustKeys.length >= 1 && receipt.mustKeys.length <= MAX_FINDINGS && receipt.mustKeys.every((key) => KEY12.test(String(key))) &&
    receipt.mustKeys.every((key, i, all) => i === 0 || all[i - 1] < key);
  const rulingsOk = Array.isArray(receipt.rulings) && receipt.rulings.length >= 1 && receipt.rulings.length <= MAX_FINDINGS &&
    receipt.rulings.every((item) => isPlain(item) && sameKeys(item, ["key", "ruling"]) && RULINGS.includes(item.ruling) && keysOk && receipt.mustKeys.includes(item.key)) &&
    new Set(receipt.rulings.map((item) => item?.key)).size === receipt.rulings.length && receipt.rulings.some((item) => item.ruling === "dismiss");
  if (!keysOk || !rulingsOk) add("arbitration");
  else if (Array.isArray(ctx.originDescriptions)) {
    const origin = digest16({
      v: 1, pr: receipt.pr, headSha: receipt.headSha, round: receipt.round, authorFamily: receipt.authorFamily, reviewerFamily: receipt.reviewerFamily,
      reviewerSession: receipt.reviewerSession, mustKeys: receipt.mustKeys,
    });
    const wanted = new RegExp("^changes must=[0-9]+ r" + receipt.round + " o=" + origin + "$");
    if (!ctx.originDescriptions.some((text) => typeof text === "string" && wanted.test(text))) add("origin");
  }
  return { ok: errors.length === 0, errors };
}

// ───────── 转换 ─────────

// M5 第 20 项：review-<头 SHA> 产物里的 review.json，恰好这八个键。
export function toReviewJson(receipt, recordUrl) {
  return {
    pr: receipt.pr, headSha: receipt.headSha, verdict: receipt.verdict, reviewerFamily: receipt.reviewerFamily, authorFamily: receipt.authorFamily,
    checklist: receipt.checklist, round: receipt.round, recordUrl,
  };
}

// 提交状态（只对通过校验的回执调用）：approve 为 success，其余为 failure；描述只留 [A-Za-z0-9 :/#._=+-]，合并空白，截到 140 字。
export function statusOf(receipt) {
  const musts = (receipt.findings ?? []).filter((item) => item?.kind === "must" && item?.disposition === "open").length;
  const [state, text] = receipt.verdict === "approve"
    ? ["success", `approve ${receipt.checklist} r${receipt.round} ${receipt.reviewerFamily}/${receipt.authorFamily}`]
    : receipt.verdict === "changes"
      ? ["failure", `changes must=${musts} r${receipt.round} o=${originDigest(receipt)}`]
      : ["failure", `human r${receipt.round}`];
  const description = text.replace(/[^A-Za-z0-9 :/#._=+-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140).trimEnd();
  return { state, description };
}

// ═════════ 以下含 I/O（M6B 2.7b）：只在函数被调用时才读环境变量、起子进程、写文件；纯函数部分到上一行为止 ═════════

const WORKFLOW_PATH = ".github/workflows/independent-review.yml";
const NONCE = /^[A-Za-z0-9-]{8,64}$/;
const PR_NUMBER = /^[1-9][0-9]{0,6}$/;
const BASE64URL = /^[A-Za-z0-9_-]*$/;
// 签发侧收的 base64url 回执最长多少字；审查脚本的 fitReceipt 按同一个数裁剪，免得本地放得下、签发时被拒。
export const MAX_RECEIPT_CHARS = 60000;
const MAX_FILES = 3000;
const EXEMPT_KEYS = Object.freeze(["schema", "pr", "headSha", "baseRef", "kind", "verdict", "createdAt"]);
const EXEMPT_PATHS = Object.freeze({ report: "docs/run-report.md", approval: ".github/release-approvals.json" });

// 默认的外部调用：io = { env, root, now(), gh(args, { input }) → { status, stdout, stderr }, git(args, { cwd }) → 字符串（出错时抛）, readText(相对路径) → 字符串或 null, print(行) }。
// gh、git 都用参数数组，不经 shell；仓库根只取一次 git rev-parse --show-toplevel，不依赖进程当前目录；GITHUB_REPOSITORY 有就传给 gh 当 GH_REPO。
export function defaultIo(overrides = {}) {
  const env = overrides.env ?? process.env;
  const root = overrides.root ?? execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 30000 }).trim();
  return {
    env,
    root,
    now: () => new Date(),
    gh(args, { input } = {}) {
      const ghEnv = { ...env };
      if (!ghEnv.GH_REPO && ghEnv.GITHUB_REPOSITORY) ghEnv.GH_REPO = ghEnv.GITHUB_REPOSITORY;
      const result = spawnSync("gh", args, { cwd: root, env: ghEnv, input, encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 ** 2 });
      return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: (result.stderr ?? "") + (result.error ? String(result.error.message) : "") };
    },
    git: (args, { cwd } = {}) => execFileSync("git", args, { cwd: cwd ?? root, encoding: "utf8", maxBuffer: 64 * 1024 ** 2, timeout: 60000, stdio: ["ignore", "pipe", "pipe"] }),
    readText(relative) {
      try {
        return readFileSync(join(root, relative), "utf8");
      } catch {
        return null;
      }
    },
    print: (line) => console.log(line),
    ...overrides,
  };
}

function ghJson(io, args) {
  const result = io.gh(args);
  if (!result || result.status !== 0) throw new Error("gh failed: " + String(result?.stderr ?? "").slice(0, 200));
  return JSON.parse(result.stdout);
}

// 分页接口（返回数组）：gh --paginate --slurp 给"页的数组"，摊平成一个数组。
function apiPages(io, endpoint) {
  const pages = ghJson(io, ["api", "--method", "GET", endpoint, "--paginate", "--slurp"]);
  if (!Array.isArray(pages)) throw new Error("unexpected paged response");
  return pages.flat(1);
}

function repositoryOf(io) {
  const named = io.env?.GITHUB_REPOSITORY;
  if (typeof named === "string" && /^[\w.-]+\/[\w.-]+$/.test(named)) return named;
  const result = io.gh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  const value = String(result?.stdout ?? "").trim();
  if (result?.status !== 0 || !/^[\w.-]+\/[\w.-]+$/.test(value)) throw new Error("cannot tell the repository");
  return value;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// gh api 读 PR 当前状态：{ number, headSha, baseRef, headRef, sameRepo, state }；sameRepo 要求头仓库与目标仓库是同一个（头仓库被删时为 false）。
function loadPr(io, number) {
  const body = ghJson(io, ["api", "--method", "GET", `repos/{owner}/{repo}/pulls/${number}`]);
  const headRepo = body?.head?.repo?.full_name;
  return {
    number: body?.number,
    headSha: body?.head?.sha,
    baseRef: body?.base?.ref,
    headRef: body?.head?.ref,
    sameRepo: typeof headRepo === "string" && headRepo.toLowerCase() === String(body?.base?.repo?.full_name ?? "").toLowerCase(),
    state: body?.state,
  };
}

// PR 的改动列表：[{ path, status }]；改名同时记旧路径（D）与新路径（A）；达到 3000 个（接口的上限）当 null，只会更严。
export function listChanges(io, number) {
  const files = apiPages(io, `repos/{owner}/{repo}/pulls/${number}/files?per_page=100`);
  if (files.length >= MAX_FILES) return null;
  const list = [];
  for (const file of files) {
    if (typeof file?.filename !== "string" || file.filename === "") return null;
    if (file.status === "renamed") {
      if (typeof file.previous_filename !== "string" || file.previous_filename === "") return null;
      list.push({ path: file.previous_filename, status: "D" }, { path: file.filename, status: "A" });
    } else {
      list.push({ path: file.filename, status: file.status === "added" || file.status === "copied" ? "A" : file.status === "removed" ? "D" : "M" });
    }
  }
  return list;
}

// 读 docs/tier.md 的 io：git 的输出去首尾空白，show 取原始内容（tier.mjs 的约定）。读不出返回 null。
function tierIoOf(io) {
  return { git: (...args) => io.git(args).trim(), show: (spec) => io.git(["show", spec]) };
}
function tryTier(io, ref) {
  try {
    return readTier(ref, tierIoOf(io));
  } catch {
    return null;
  }
}

// 执行器只认恰为 cloud 或 local（允许末尾一个换行）；别的一律 null。
function parseExecutor(text) {
  const value = typeof text === "string" ? text.replace(/\r?\n$/, "") : null;
  return EXECUTORS.includes(value) ? value : null;
}

// 合并入口固定下来的 main 提交号（环境变量 TRUSTED_MAIN_SHA，40 位小写十六进制）；没有就读 origin/main。verify、tier 都用它读档位与执行器，同一次核对里不会读到前进后的 main。
function mainRefOf(io) {
  const pinned = io.env?.TRUSTED_MAIN_SHA;
  return isSha(pinned) ? pinned : "origin/main";
}

// 读 PR 当前头、改动、档位、执行器，并造出 validateReceipt 与 reviewRequired 用的上下文片段。tierRef、executorText 由调用方给（record 读检出，verify 读 origin/main）。
function prFacts(io, number, { tierRef, executor }) {
  const pr = loadPr(io, number);
  const changes = listChanges(io, number);
  const tier = tryTier(io, tierRef);
  const deliveryBranch = deliveryBranchFor(tier);
  const strictCtx = { headBranch: pr.headRef, readBlob: blobReaderApi({ gh: (args) => io.gh(args), baseRef: pr.baseRef, headSha: pr.headSha }) };
  return { pr, changes, tier, executor, deliveryBranch, strictCtx, kind: kindOf({ baseRef: pr.baseRef, headRef: pr.headRef, deliveryBranch }) };
}

// ───────── 读已签发的审查记录 ─────────

// { pr, sha, artifact: "review" | "receipt", repository?, includeFailed? } → { ok, reason, state, description, runId, data }。
// reason（不通过时）：missing、creator、target、run、changes、human、artifact、mismatch；通过时是 "ok" 或 "exempt"。
// includeFailed（只对 receipt、给 2.23 的 debt.mjs 用，M6B 2.23）：最新状态是 changes 或 human 的失败状态时也读回执产物，返回 ok 为 false、reason 为 changes 或 human、data 为回执；
// 绑定核对（状态由签发工作流发、运行是 main 上的签发运行、产物绑头提交与运行）与成功状态完全相同。别的失败（invalid 等）仍不读产物。默认不开，旧调用方的行为不变。
// 全部只读：statuses、runs、artifacts 三个接口加一次 gh run download（每次读取下载到自己的 mkdtemp 临时目录，读完即删；io.tmpDir 可换临时目录的位置）。
// 读到的内容绑定确切的运行与产物：pr、headSha、recordUrl（以 /<仓库>/actions/runs/<运行号> 结尾）都要对上，receipt 产物另要 runId 等于运行号。
export function readReviewRecord({ pr, sha, artifact = "review", repository, includeFailed = false } = {}, io) {
  const failed = (reason, extra = {}) => ({ ok: false, reason, state: null, description: "", runId: null, data: null, ...extra });
  if (!isSha(sha) || !Number.isSafeInteger(pr) || pr < 1 || (artifact !== "review" && artifact !== "receipt")) throw new Error("bad arguments for readReviewRecord");
  const repo = repository ?? repositoryOf(io);
  const statuses = apiPages(io, `repos/{owner}/{repo}/commits/${sha}/statuses?per_page=100`);
  const entry = statuses.find((item) => item?.context === "independent-review");
  if (!entry) return failed("missing");
  const state = entry.state;
  const description = typeof entry.description === "string" ? entry.description : "";
  if (entry.creator?.login !== "github-actions[bot]") return failed("creator", { state, description });
  const target = new RegExp("^https://github\\.com/" + escapeRegExp(repo) + "/actions/runs/([1-9][0-9]*)$", "i").exec(String(entry.target_url ?? ""));
  if (!target) return failed("target", { state, description });
  const runId = Number(target[1]);
  const run = ghJson(io, ["api", "--method", "GET", `repos/{owner}/{repo}/actions/runs/${runId}`]);
  const runPath = typeof run?.path === "string" ? run.path.split("@")[0] : null;
  const runRepo = run?.repository?.full_name;
  if (runPath !== WORKFLOW_PATH || run.event !== "workflow_dispatch" || run.head_branch !== "main" || run.status !== "completed" || run.conclusion !== state ||
      (typeof runRepo === "string" && runRepo.toLowerCase() !== repo.toLowerCase())) return failed("run", { state, description, runId });
  const failedWord = description.split(" ")[0];
  const readFailed = includeFailed === true && artifact === "receipt" && state === "failure" && (failedWord === "changes" || failedWord === "human");
  if (state !== "success" && !readFailed) return failed(failedWord || "run", { state, description, runId });
  if (description.startsWith("exempt ")) return { ok: true, reason: "exempt", state, description, runId, data: null };
  const name = `${artifact}-${sha}`;
  const listing = ghJson(io, ["api", "--method", "GET", `repos/{owner}/{repo}/actions/runs/${runId}/artifacts?per_page=100`]);
  if (!(Array.isArray(listing?.artifacts) && listing.artifacts.some((item) => item?.name === name && item.expired !== true))) return failed("artifact", { state, description, runId });
  // 每次读取用自己的临时目录（mkdtemp：随机名、只有本进程能写，放在系统临时目录而不是工作区里），读完即删：
  // 同一工作区里的别的进程碰不到它，并发读取互不删除、互不覆盖。
  const directory = mkdtempSync(join(io.tmpDir ?? tmpdir(), "review-record-"));
  let data;
  try {
    const downloaded = io.gh(["run", "download", String(runId), "-n", name, "-D", join(directory, "dl")]);
    const files = readDirOrEmpty(join(directory, "dl"));
    if (downloaded?.status !== 0 || files.length !== 1 || files[0] !== artifact + ".json") return failed("artifact", { state, description, runId });
    try {
      data = JSON.parse(readFileSync(join(directory, "dl", files[0]), "utf8"));
    } catch {
      return failed("artifact", { state, description, runId });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  if (!isPlain(data) || data.pr !== pr || data.headSha !== sha || (artifact === "receipt" && data.validation?.ok !== true)) return failed("mismatch", { state, description, runId });
  // 读到的内容要绑定确切的运行：recordUrl 是签发那次运行的地址（record 写进两个产物），回执产物另带 runId；对不上就当没读到。
  if (!String(data.recordUrl).toLowerCase().endsWith(`/${repo}/actions/runs/${runId}`.toLowerCase())) return failed("mismatch", { state, description, runId });
  if (artifact === "receipt" && data.runId !== runId) return failed("mismatch", { state, description, runId });
  return state === "success" ? { ok: true, reason: "ok", state, description, runId, data } : { ok: false, reason: failedWord, state, description, runId, data };
}

function readDirOrEmpty(directory) {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

// 头提交上最新一条 independent-review 状态（没有返回 null）：review-run.mjs 用它核对"签发结果确实是本次运行给的"。
export function readLatestStatus(sha, io) {
  if (!isSha(sha)) throw new Error("bad sha");
  return apiPages(io, `repos/{owner}/{repo}/commits/${sha}/statuses?per_page=100`).find((item) => item?.context === "independent-review") ?? null;
}

// 头提交上全部 independent-review 状态里 workflow（github-actions[bot]）发的 failure 状态的描述（changes 回执的 o= 在里面）。
export function readChangesDescriptions(sha, io) {
  if (!isSha(sha)) throw new Error("bad sha");
  return apiPages(io, `repos/{owner}/{repo}/commits/${sha}/statuses?per_page=100`)
    .filter((item) => item?.context === "independent-review" && item.state === "failure" && item.creator?.login === "github-actions[bot]" && typeof item.description === "string")
    .map((item) => item.description);
}

// 这条裁决在 headSha 上有没有签发工作流发的状态：创建者 github-actions[bot]、context 与成功状态、描述逐字等于按这些字段重算的那一句。读不到时抛错（调用方当没有）。
export function arbitrationRecorded(io, { pr, headSha, key, round, family, digest }) {
  if (!isSha(headSha) || !KEY12.test(String(key)) || !DIGEST16.test(String(digest)) || !Number.isSafeInteger(pr) || !Number.isSafeInteger(round) || !FAMILIES.includes(family)) return false;
  const wanted = arbitrationDescription({ pr, key, round, family, digest });
  return apiPages(io, `repos/{owner}/{repo}/commits/${headSha}/statuses?per_page=100`)
    .some((item) => item?.context === ARBITRATION_CONTEXT && item.state === "success" && item.creator?.login === "github-actions[bot]" && item.description === wanted);
}

// ancestor 是不是 head 的祖先（含相等）：走 compare 接口，只读。
export function isAncestorApi(io, ancestor, head) {
  if (!isSha(ancestor) || !isSha(head)) return false;
  if (ancestor === head) return true;
  const body = ghJson(io, ["api", "--method", "GET", `repos/{owner}/{repo}/compare/${ancestor}...${head}?per_page=1`]);
  return body?.status === "ahead" || body?.status === "identical";
}

// 回执里每条处置为 dismissed 的意见：签发工作流必须在它声称的 headSha 上发过这条裁决的状态，且那个提交是 PR 当前头的祖先。返回通过与否。
function dismissalsRecorded(io, receipt) {
  for (const item of receipt.findings) {
    if (item?.disposition !== "dismissed") continue;
    const ref = item.arbitration;
    if (!arbitrationRecorded(io, { pr: receipt.pr, headSha: ref.headSha, key: findingKey(item), round: ref.round, family: ref.family, digest: ref.digest })) return false;
    if (!isAncestorApi(io, ref.headSha, receipt.headSha)) return false;
  }
  return true;
}

// 回执里签发工作流追加的三个键，重新校验时要先去掉（validateReceipt 的 V1 要求键恰为 RECEIPT_KEYS）。
export function originalReceipt(data) {
  if (!isPlain(data)) return data;
  const { validation, recordUrl, runId, ...rest } = data;
  void validation; void recordUrl; void runId;
  return rest;
}

// ───────── exempt 回执（M6B-RD-9）：只对 report、approval 两类，只发 success、不传产物 ─────────

// ctx 同 validateReceipt 的 pr 模式（mode、inputPr、pr、changes、tier、actor、maintainer、machine、deliveryBranch）。返回 { ok, errors }。
export function validateExempt(receipt, ctx = {}) {
  const errors = [];
  const add = (code) => {
    if (!errors.includes(code)) errors.push(code);
  };
  if (!isPlain(receipt)) return { ok: false, errors: ["schema"] };
  const pr = isPlain(ctx.pr) ? ctx.pr : {};
  const tier = isTier(ctx.tier) ? ctx.tier : "high";
  const deliveryBranch = typeof ctx.deliveryBranch === "string" ? ctx.deliveryBranch : deliveryBranchFor(tier);
  if (receipt.schema !== RECEIPT_SCHEMA || !sameKeys(receipt, EXEMPT_KEYS) || receipt.verdict !== "exempt" ||
      typeof receipt.createdAt !== "string" || !CREATED_AT.test(receipt.createdAt)) add("schema");
  if (!(Number.isSafeInteger(receipt.pr) && receipt.pr >= 1 && receipt.pr === ctx.inputPr && receipt.pr === pr.number)) add("pr");
  if (!(isSha(receipt.headSha) && receipt.headSha === pr.headSha)) add("stale-head");
  if (pr.state !== "open") add("pr-closed");
  if (pr.sameRepo !== true) add("cross-repo");
  if (receipt.baseRef !== pr.baseRef || (pr.baseRef !== "integration" && pr.baseRef !== "main")) add("base-changed");
  const actor = login(ctx.actor);
  if (actor === null || (actor !== login(ctx.maintainer) && actor !== login(ctx.machine))) add("actor");
  const kind = kindOf({ baseRef: pr.baseRef, headRef: pr.headRef, deliveryBranch });
  if ((kind !== "report" && kind !== "approval") || receipt.kind !== kind) add("kind");
  const list = normalizeChanges(ctx.changes);
  if (kind === "report" || kind === "approval") {
    if (list === null || list.length !== 1 || list[0].path !== EXEMPT_PATHS[kind] || list[0].status === "D") add("scope");
  }
  return { ok: errors.length === 0, errors };
}

// ───────── 签发工作流的入口：record ─────────

const IDENTITY_CODES = Object.freeze(["pr", "stale-head", "pr-closed", "cross-repo", "base-changed", "actor", "manual-actor"]);
const CODE_TEXT = Object.freeze({
  schema: "回执格式不对（键、大小、时间格式或输入参数）", size: "回执里有控制字符或超长的文字", pr: "回执的 PR 号与输入、PR 不符", "stale-head": "回执的头提交不是 PR 当前头",
  "pr-closed": "PR 不是打开的", "cross-repo": "PR 不是同仓库的", "base-changed": "回执的目标分支与 PR 当前目标不符", actor: "触发者不在维护者与机器账号名单里",
  "manual-actor": "手动回执只接受维护者账号提交", family: "家族、来源、工具或会话字段不合规", kind: "回执的类别与 PR 的实际类别不符，或这个 PR 不需要审查", scope: "exempt 回执的改动范围不对",
  "checklist-too-weak": "清单比这个 PR 要求的轻", "same-family": "同家族审查不在允许范围内", finding: "意见项的字段、处置或编号不合规", "missing-repro": "必修项没有复现命令",
  "high-risk-gate": "高风险 P1 建议项没有登记关闭门", "high-risk-same-family": "同家族回执里出现了高风险意见", "verdict-findings": "结论与意见不一致", round: "轮次不合规", closes: "声称关闭的遗留编号不合规",
  "arbitrator-session": "仲裁者的会话与原审查者的会话相同", arbitration: "仲裁记录不合规，或回执里已仲裁的意见找不到签发工作流留下的裁决状态",
  origin: "仲裁记录声称的原回执在这个头提交上没有对应的 changes 状态", internal: "内部错误", ok: "通过",
});

function cleanDescription(text) {
  return String(text).replace(/[^A-Za-z0-9 :/#._=+-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140).trimEnd();
}

function writeRecordOutput(io, { head, state, description, reviewArtifact, receiptArtifact }, summary) {
  const lines = [
    `head=${isSha(head) ? head : "none"}`, `state=${state === "success" ? "success" : "failure"}`, `description=${cleanDescription(description)}`,
    `review_artifact=${reviewArtifact === true}`, `receipt_artifact=${receiptArtifact === true}`,
  ];
  if (io.env?.GITHUB_OUTPUT) appendFileSync(io.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
  else io.print(lines.join("\n"));
  if (io.env?.GITHUB_STEP_SUMMARY && summary) appendFileSync(io.env.GITHUB_STEP_SUMMARY, summary + "\n");
}

// 只在工作流里运行（main 上的检出）。永远返回 0；是否合规看写出的 head、state 两行。身份关不过、内容关不过都不写文件、head=none。
export function runRecord(io) {
  const rejected = (code) => {
    writeRecordOutput(io, { head: "none", state: "failure", description: "invalid " + code }, `审查回执被拒绝（${code}）：${CODE_TEXT[code] ?? code}。没有写任何状态与产物。`);
    return 0;
  };
  try {
    const env = io.env ?? {};
    const prInput = env.PR_INPUT ?? "";
    const b64 = env.RECEIPT_B64 ?? "";
    if (!PR_NUMBER.test(prInput) || !NONCE.test(env.NONCE ?? "") || !BASE64URL.test(b64) || b64.length === 0 || b64.length > MAX_RECEIPT_CHARS || !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? "")) return rejected("schema");
    let receipt;
    try {
      receipt = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
    } catch {
      return rejected("schema");
    }
    if (!isPlain(receipt)) return rejected("schema");
    const exempt = receipt.verdict === "exempt";
    const arbitrating = receipt.verdict === "arbitration";
    const validator = exempt ? validateExempt : arbitrating ? validateArbitration : validateReceipt;
    const number = Number(prInput);
    const facts = prFacts(io, number, { tierRef: "HEAD", executor: parseExecutor(io.readText(".ai/executor")) });
    const base = {
      mode: "pr", inputPr: number, pr: facts.pr, tier: facts.tier, executor: facts.executor, deliveryBranch: facts.deliveryBranch,
      actor: env.ACTOR, maintainer: env.MAINTAINER_GITHUB_LOGIN, machine: env.MACHINE_GITHUB_LOGIN,
    };
    // 身份关：不需要文件列表，先过；不过就不再读别的。
    const identity = validator(receipt, base).errors.filter((code) => IDENTITY_CODES.includes(code));
    if (identity.length > 0) return rejected(identity[0]);
    // 内容关
    const full = { ...base, changes: facts.changes, strictCtx: facts.strictCtx };
    if (arbitrating && isSha(receipt.headSha)) full.originDescriptions = readChangesDescriptions(receipt.headSha, io);
    const verdict = validator(receipt, full);
    if (!verdict.ok) return rejected(verdict.errors[0] ?? "schema");
    const cwd = io.cwd ?? io.root ?? ".";
    if (arbitrating) {
      // 仲裁记录：不写 independent-review 状态与产物（不能盖掉头提交上的审查结论），只把每条 dismiss 的状态描述交给工作流的发布步骤。
      const lines = arbitrationEntries(receipt).map((item) => item.description);
      writeFileSync(join(cwd, "arbitration.txt"), lines.join("\n") + "\n");
      writeRecordOutput(io, { head: receipt.headSha, state: "success", description: `arbitration ${lines.length}` }, `仲裁记录通过：第 ${receipt.round} 轮的 ${lines.length} 条驳回，只发 ${ARBITRATION_CONTEXT} 状态，不写 independent-review 状态与产物。`);
      return 0;
    }
    if (!exempt && !dismissalsRecorded(io, receipt)) return rejected("arbitration");
    const recordUrl = `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID ?? "0"}`;
    if (exempt) {
      writeRecordOutput(io, { head: receipt.headSha, state: "success", description: "exempt " + receipt.kind }, `exempt 回执通过：${receipt.kind}，只发 success 状态，不传产物。`);
      return 0;
    }
    const status = statusOf(receipt);
    const approved = receipt.verdict === "approve";
    if (approved) writeFileSync(join(cwd, "review.json"), JSON.stringify(toReviewJson(receipt, recordUrl), null, 2) + "\n");
    const runId = Number(env.GITHUB_RUN_ID);
    writeFileSync(join(cwd, "receipt.json"), JSON.stringify({ ...receipt, validation: { ok: true, errors: [] }, recordUrl, runId: Number.isSafeInteger(runId) ? runId : 0 }, null, 2) + "\n");
    writeRecordOutput(io, { head: receipt.headSha, state: status.state, description: status.description, reviewArtifact: approved, receiptArtifact: true },
      `审查回执通过：${receipt.verdict}，清单 ${receipt.checklist}，第 ${receipt.round} 轮。`);
    return 0;
  } catch {
    writeRecordOutput(io, { head: "none", state: "failure", description: "invalid internal" }, `审查回执没有处理成功（${CODE_TEXT.internal}）。没有写任何状态与产物。`);
    return 0;
  }
}

// ───────── 合并入口的核对：verify ─────────

// 退出码：0 通过（含不需要审查）；1 没有合规的批准（旧头、失败、记录不合规、回执不再合规）；3 没有记录（merge-pr.sh 据此启动后备审查）；2 用法或内部错误。
export function runVerify({ pr, sha }, io) {
  try {
    if (!Number.isSafeInteger(pr) || pr < 1 || !isSha(sha)) {
      io.print("review usage");
      return 2;
    }
    const executor = parseExecutor((() => {
      try {
        return io.git(["show", `${mainRefOf(io)}:.ai/executor`]);
      } catch {
        return null;
      }
    })());
    const facts = prFacts(io, pr, { tierRef: mainRefOf(io), executor });
    if (facts.pr.headSha !== sha) {
      io.print("review stale-head");
      return 1;
    }
    const { kind, tier, changes, strictCtx } = facts;
    if (!reviewRequired({ kind, tier, headRef: facts.pr.headRef, changes, strictCtx })) {
      io.print("review not-required " + (kind ?? "unknown"));
      return 0;
    }
    const record = readReviewRecord({ pr, sha, artifact: "receipt" }, io);
    if (!record.ok) {
      if (record.reason === "missing") {
        io.print("review missing");
        return 3;
      }
      io.print("review " + (record.state === "failure" && (record.reason === "changes" || record.reason === "human") ? record.reason : "invalid " + record.reason));
      return 1;
    }
    if (record.data === null) {
      io.print("review invalid exempt");
      return 1;
    }
    // 档位、执行器或改动在签发之后变了，旧回执可能不再合规；提交者在签发时已核对过，这里三个身份取同一个值跳过 V4。
    const verdict = validateReceipt(originalReceipt(record.data), {
      mode: "pr", inputPr: pr, pr: facts.pr, changes, strictCtx, tier, executor, deliveryBranch: facts.deliveryBranch, actor: "verify", maintainer: "verify", machine: "verify",
    });
    if (!verdict.ok) {
      io.print("review invalid " + verdict.errors[0]);
      return 1;
    }
    if (record.data.verdict !== "approve") {
      io.print("review " + record.data.verdict);
      return 1;
    }
    io.print("review ok " + record.description);
    return 0;
  } catch (error) {
    io.print("review error " + cleanDescription(String(error?.message ?? error)).slice(0, 80));
    return 2;
  }
}

// 命令行：record | verify --pr <n> --sha <40 位> | tier。返回退出码。
export function main(argv, io = defaultIo()) {
  const [command, ...rest] = argv;
  if (command === "record") return runRecord(io);
  if (command === "tier") {
    io.print(tryTier(io, mainRefOf(io)) ?? "high");
    return 0;
  }
  if (command === "verify") {
    const at = (flag) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined);
    const prText = at("--pr");
    return runVerify({ pr: PR_NUMBER.test(prText ?? "") ? Number(prText) : NaN, sha: at("--sha") }, io);
  }
  io.print("usage: review-record.mjs record | verify --pr <n> --sha <40 位> | tier");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let code;
  try {
    code = main(process.argv.slice(2));
  } catch (error) {
    console.log("review error " + cleanDescription(String(error?.message ?? error)).slice(0, 80));
    code = 2;
  }
  process.exitCode = code;
}
