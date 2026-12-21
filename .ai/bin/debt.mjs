// 审查遗留（债务台账，M6B 2.23）：把每个已合并 PR 的审查回执里"推迟"的建议项记成台账，F2、G2 两道门按台账判。
//   node .ai/bin/debt.mjs render [--head <ref>] [--base <ref>]            生成台账一节，打印到标准输出（不写任何文件）
//   node .ai/bin/debt.mjs check --gate F2|G2 [--ref <ref>] [--full]       读 <ref>:docs/run-report.md 里的台账判门
//   node .ai/bin/debt.mjs list [--ref <ref>] [--open]                     打印台账（--open 只列 open 的）
// 台账放在 docs/run-report.md 末尾，标题"## 审查遗留（债务台账）"，随总报告 PR 进交付分支（M6B-D08：不新建任何板块共写的文件）。
// check 退出码：0 通过；1 有阻断行；2 没有台账一节或 git 出错；3 台账过期（截至提交不是 ref 的祖先，或之后又合入了改别的文件的提交）；4 台账被手改过或与来源不符。
//   不带 --full 的 check 只核对报告自己的行、指纹和过期，只防手误（有意重算指纹的人能改状态）；要抵御有意的改动，必须带 --full 从来源（合并历史与回执）重算比较。
//   merge-gate.mjs 的发布行第二关（M5 第 21 项）在可信副本里运行 check --gate G2 --ref <头> --full，发布判定自己重算、不信报告里写的：0、1、2、3 各有对应的拒绝原因，4 与其他退出码一样按"债务门不可用"拒绝。
//   不带 --full 时 check 只读 git，不调用 gh，在 30 秒内完成；--full 从来源重算一遍并逐行比较（F2 用，没有时间上限；发布判定给它 10 分钟）。
//   render 沿用上一份台账前先核对它（指纹、再从来源重算到它的"截至提交"逐行比较，回执读不到的 PR 除外），不符退出 4，不会替手改过的状态重新盖指纹。
// 关闭一条遗留要同时有两样：负责板块的决策文件里新增一行"- 债务关闭 D-…：…"，以及关闭 PR 的审查回执 closesDebt 含这个编号（见 mergeLedger）。
// 本文件会被 merge-gate.mjs 从可信副本里运行，所以只导入 .github/scripts/ 下的文件和 node: 模块，不导入 .ai/bin/ 下的别的文件。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { branchOwner } from "../../.github/scripts/change-classes.mjs";
import { blobReaderGit, defaultIo as reviewIo, kindOf, listChanges, readReviewRecord, reviewRequired } from "../../.github/scripts/review-record.mjs";
import { allowsDirectMain, readTier } from "../../.github/scripts/tier.mjs";

export const SECTION_TITLE = "## 审查遗留（债务台账）";
export const REPORT_PATH = "docs/run-report.md";
export const COLUMNS = Object.freeze(["编号", "板块", "负责", "严重度", "风险", "门", "状态", "摘要", "复现", "来源", "关闭证据"]);
const KEYS = Object.freeze(["id", "module", "owner", "severity", "risk", "gate", "status", "summary", "repro", "source", "closeEvidence"]);
const STATUSES = Object.freeze(["open", "closed", "dismissed"]);
const GATES = Object.freeze(["F2-testnet", "G2-prod", "none"]);
const DEBT_ID = /^D-([1-9][0-9]*)-([A-Za-z0-9_-]{1,24})$/;
const CLOSE_LINE = /^- 债务关闭 (D-[1-9][0-9]*-[A-Za-z0-9_-]{1,24})：(.+)$/;
const SHA40 = /^[0-9a-f]{40}$/;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/@^~{}+-]*$/;
const MAX_COMMITS = 5000;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

// ───────── 单元格与数据指纹（纯函数） ─────────

// 单元格：去换行与控制字符、| 换成 /、压空白、截 200 字；空了写 —。
export function cell(text, { repro = false } = {}) {
  let value = String(text ?? "").replace(CONTROL, " ");
  if (repro) value = value.replace(/`/g, "'");
  value = value.replace(/\|/g, "/").replace(/\s+/g, " ").trim().slice(0, 200).trim();
  if (value === "") return "—";
  return repro ? "`" + value.slice(0, 198) + "`" : value;
}

// 数据指纹 = 按编号排序的 [编号, 状态, 门] 三元组数组的 JSON 的 SHA-256 前 16 位。
export function fingerprint(rows) {
  const triples = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((row) => [row.id, row.status, row.gate]);
  return createHash("sha256").update(JSON.stringify(triples)).digest("hex").slice(0, 16);
}

const blockingGates = (gate) => (gate === "F2" ? ["F2-testnet"] : gate === "G2" ? ["F2-testnet", "G2-prod"] : []);

// F2 阻断状态为 open 且门为 F2-testnet 的行；G2 再加门为 G2-prod 的。没有认识的 gate 时什么也不阻断（调用方先拒绝）。
export function blockingRows(rows, gate) {
  const gates = blockingGates(gate);
  return rows.filter((row) => row.status === "open" && gates.includes(row.gate));
}

// commits: [{ sha, files }]（files 是该提交相对第一父改了的路径）；返回改了 docs/run-report.md 以外文件的提交。
export function isStale(commits) {
  return commits.filter((commit) => commit.files.some((file) => file !== REPORT_PATH));
}

// ───────── 台账的读与写（纯函数） ─────────

// 读 markdown 里的台账一节；没有这一节返回 null。invalid：不合格的表行数（格数不对、编号、状态或门不认识）。
export function parseLedger(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  const at = lines.findIndex((line) => line.trim() === SECTION_TITLE);
  if (at < 0) return null;
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) {
    if (/^#{1,2} /.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines.slice(at + 1, end);
  const header = body.find((line) => line.startsWith("截至提交："));
  const snapshot = /截至提交：\s*([0-9a-f]{40})/.exec(header ?? "")?.[1] ?? null;
  const generatedAt = /生成：\s*(\S+)/.exec(header ?? "")?.[1] ?? null;
  const declared = /数据指纹：\s*([0-9a-f]{16})/.exec(header ?? "")?.[1] ?? null;
  const rows = [];
  let invalid = 0;
  for (const line of body) {
    if (!line.startsWith("|") || /^\|\s*:?-{2,}/.test(line) || line.startsWith("| 编号 |")) continue;
    const cells = line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((part) => part.trim());
    const row = Object.fromEntries(KEYS.map((key, i) => [key, cells[i] ?? ""]));
    if (cells.length !== KEYS.length || !DEBT_ID.test(row.id) || !STATUSES.includes(row.status) || !GATES.includes(row.gate)) {
      invalid++;
      continue;
    }
    rows.push(row);
  }
  return { snapshot, generatedAt, declared, rows, invalid };
}

export function renderRow(row) {
  return "| " + KEYS.map((key) => (key === "repro" || key === "closeEvidence" || key === "status" || key === "gate" || key === "id" ? String(row[key]) : cell(row[key]))).join(" | ") + " |";
}

// rows 里的字段已经过 cell()；previous 的行原样进来、原样出去。
export function renderLedger({ snapshot, rows, rejectedClosures = [], now }) {
  const sorted = [...rows];
  const generated = new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z");
  const lines = [SECTION_TITLE, "", `截至提交：${snapshot}　生成：${generated}　数据指纹：${fingerprint(sorted)}`, "",
    "| " + COLUMNS.join(" | ") + " |", "|" + COLUMNS.map(() => "---").join("|") + "|", ...sorted.map(renderRow)];
  const unreadable = sorted.filter((row) => row.status === "open" && /^D-[1-9][0-9]*-R0$/.test(row.id)).map((row) => "#" + row.id.split("-")[1]);
  if (unreadable.length > 0) lines.push("", "未能读到回执的 PR：" + unreadable.join("、"));
  if (rejectedClosures.length > 0) lines.push("", "未生效的关闭：" + rejectedClosures.map((item) => `${item.id}（${item.reason}）`).join("、"));
  return lines.join("\n");
}

// ───────── 回执 → 台账行 ─────────

// record：签发后的回执（receipt-<头> 产物里的 JSON）。failed 为真：回执的状态是失败（被越过审查合并），处置为 open 的必修项也生成 open 行。
export function rowsFromReceipt(record, { pr, headSha, owner, module = owner, runId, failed = false } = {}) {
  const source = `PR #${pr} @${String(headSha).slice(0, 7)} run ${runId ?? "?"}`;
  const rows = [];
  for (const item of Array.isArray(record?.findings) ? record.findings : []) {
    const id = `D-${pr}-${String(item?.id ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24)}`;
    if (!DEBT_ID.test(id)) continue;
    let status = null;
    let gate = GATES.includes(item.gate) ? item.gate : "none";
    if (item.disposition === "deferred") status = "open";
    else if (item.disposition === "dismissed") status = "dismissed";
    else if (failed && item.disposition === "open" && item.kind === "must") {
      status = "open";
      gate = "F2-testnet";
    }
    if (status === null) continue;
    rows.push({
      id, module: cell(module), owner: cell(owner), severity: cell(item.severity), risk: cell(item.risk), gate, status, summary: cell(item.summary),
      repro: cell(item.repro, { repro: true }), source, closeEvidence: "—",
    });
  }
  return rows;
}

// 取不到回执的 PR：D-<PR 号>-R0，门 F2-testnet（F2、G2 都拦）。
export function missingRow({ pr, headSha, owner, module = owner, reason } = {}) {
  return {
    id: `D-${pr}-R0`, module: cell(module), owner: cell(owner), severity: "P2", risk: "high", gate: "F2-testnet", status: "open",
    summary: cell(`PR #${pr} 没有可读的审查回执（${String(reason ?? "missing").replace(/[^a-z0-9-]/gi, "").slice(0, 30) || "missing"}）`), repro: "—",
    source: `PR #${pr} @${String(headSha).slice(0, 7)}`, closeEvidence: "—",
  };
}

// prs: [{ number, index, closingLines: [{ file, id, text }], reviewed, closes }]；index 是合并提交在第一父链上的先后（越大越晚）。
// 返回关闭声明列表：每条 { id, pr, index, owner（文件名里的负责板块）, text, reviewed（回执为 approve 且读到）, confirmed（closesDebt 含这个编号）}。
export function closuresFrom({ prs }) {
  const out = [];
  for (const pr of prs) {
    for (const line of pr.closingLines ?? []) {
      const owner = /^docs\/decisions\/([^/]+)\.md$/.exec(line.file)?.[1] ?? null;
      out.push({
        id: line.id, pr: pr.number, index: pr.index, owner, text: line.text, reviewed: pr.reviewed === true,
        confirmed: pr.reviewed === true && Array.isArray(pr.closes) && pr.closes.includes(line.id),
      });
    }
  }
  return out;
}

// previous：上一份的行；added：这次新生成的行；closures：closuresFrom 的结果；indexOf：PR 号 → 合并先后（只有这次扫到的 PR 有，没有的算更早）。
// 关闭需要同时满足：① 写在 docs/decisions/<该行的负责>.md；② 关闭 PR 的回执为 approve 且 closesDebt 含这个编号；③ 关闭 PR 合并在该行来源 PR 之后。
// 不满足的在 rejected 里给原因：wrong-owner、not-reviewed、not-confirmed（③ 不满足也算 not-confirmed）。只关 open 的行；编号逐字相等才算（D-12 不会关掉 D-12-F1）。
export function mergeLedger(previous, added, closures = [], indexOf = () => null) {
  const rows = previous.map((row) => ({ ...row }));
  const have = new Set(rows.map((row) => row.id));
  for (const row of added) {
    if (have.has(row.id)) continue;
    have.add(row.id);
    rows.push({ ...row });
  }
  const rejected = [];
  for (const closure of [...closures].sort((a, b) => a.index - b.index)) {
    const row = rows.find((item) => item.id === closure.id);
    if (!row || row.status !== "open") continue;
    let reason = null;
    if (closure.owner !== row.owner) reason = "wrong-owner";
    else if (!closure.reviewed) reason = "not-reviewed";
    else if (!closure.confirmed) reason = "not-confirmed";
    else {
      const sourcePr = Number(DEBT_ID.exec(row.id)[1]);
      const sourceIndex = indexOf(sourcePr);
      if (sourcePr === closure.pr || (sourceIndex !== null && sourceIndex !== undefined && sourceIndex >= closure.index)) reason = "not-confirmed";
    }
    if (reason !== null) {
      rejected.push({ id: closure.id, reason });
      continue;
    }
    row.status = "closed";
    row.closeEvidence = cell(`PR #${closure.pr} ${closure.text}`);
  }
  rows.sort((a, b) => {
    const [, pa, ra] = DEBT_ID.exec(a.id);
    const [, pb, rb] = DEBT_ID.exec(b.id);
    return Number(pa) - Number(pb) || (ra < rb ? -1 : ra > rb ? 1 : 0);
  });
  return { rows, rejected };
}

// ───────── 读 git 与 GitHub（经 io，测试里整块替换） ─────────

class DebtError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

const gitOut = (io, args) => String(io.git(args));
const safeRef = (ref) => {
  if (typeof ref !== "string" || !SAFE_REF.test(ref)) throw new DebtError("引用名不合规：" + String(ref).slice(0, 60));
  return ref;
};
const revParse = (io, ref) => gitOut(io, ["rev-parse", "--verify", "--end-of-options", safeRef(ref) + "^{commit}"]).trim();
const tierIo = (io) => ({ git: (...args) => gitOut(io, args).trim(), show: (spec) => gitOut(io, ["show", spec]) });
const tryTier = (io, ref) => {
  try {
    return readTier(ref, tierIo(io));
  } catch {
    return null;
  }
};
const tryShow = (io, spec) => {
  try {
    return gitOut(io, ["show", spec]);
  } catch {
    return null;
  }
};
const isAncestor = (io, ancestor, descendant) => {
  try {
    io.git(["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch (error) {
    if (error?.status === 1) return false;
    throw new DebtError("git merge-base 出错");
  }
};

function deliveryBranchOf(io) {
  const tier = tryTier(io, "origin/main");
  return tier !== null && allowsDirectMain(tier) ? "main" : "integration";
}

function pullsOfDefault(io, commit) {
  const result = io.gh(["api", "--method", "GET", `repos/{owner}/{repo}/commits/${commit}/pulls?per_page=100`]);
  if (!result || result.status !== 0) throw new DebtError("gh 读不到提交 " + commit.slice(0, 12) + " 的 PR");
  const list = JSON.parse(result.stdout);
  return (Array.isArray(list) ? list : []).filter((pr) => pr?.merged_at && pr.merge_commit_sha === commit)
    .map((pr) => ({ number: pr.number, baseRef: pr.base?.ref, headRef: pr.head?.ref, headSha: pr.head?.sha }));
}

function pullDefault(io, number) {
  const result = io.gh(["api", "--method", "GET", `repos/{owner}/{repo}/pulls/${number}`]);
  if (!result || result.status !== 0) throw new DebtError("gh 读不到 PR #" + number);
  const pr = JSON.parse(result.stdout);
  return { number, baseRef: pr.base?.ref, headRef: pr.head?.ref, headSha: pr.head?.sha };
}

const defaultAccess = {
  pullsOf: (io, commit) => (io.pullsOf ? io.pullsOf(commit) : pullsOfDefault(io, commit)),
  pull: (io, number) => (io.pull ? io.pull(number) : pullDefault(io, number)),
  changes: (io, number) => (io.changesOf ? io.changesOf(number) : listChanges(io, number)),
  record: (io, number, sha) => (io.readRecord ? io.readRecord(number, sha) : readReviewRecord({ pr: number, sha, artifact: "receipt", includeFailed: true }, io)),
};

// 读回执：出错一律当读不到（reason 写 error），不让一次网络错误中断整份台账。
function readRecordSafe(io, number, sha) {
  try {
    const result = defaultAccess.record(io, number, sha);
    return { ok: result?.ok === true, reason: String(result?.reason ?? "missing"), data: result?.data ?? null, runId: result?.runId ?? null };
  } catch {
    return { ok: false, reason: "error", data: null, runId: null };
  }
}

// 某个提交相对第一父新增的"债务关闭"行：[{ file, id, text }]。
function closingLinesOf(io, commit) {
  let diff;
  try {
    diff = gitOut(io, ["diff", "-U0", commit + "^1", commit, "--", "docs/decisions/"]);
  } catch {
    return [];
  }
  const out = [];
  let file = null;
  for (const line of diff.split("\n")) {
    const header = /^\+\+\+ b\/(.+)$/.exec(line);
    if (header) {
      file = header[1];
      continue;
    }
    if (file === null || !line.startsWith("+") || line.startsWith("+++")) continue;
    const match = CLOSE_LINE.exec(line.slice(1));
    if (match) out.push({ file, id: match[1], text: cell(match[2]) });
  }
  return out;
}

// 扫 start..head（start 为 null 扫到根）第一父链上的提交，生成 { added, closures, indexOf }。
function scan(io, { head, start, deliveryBranch }) {
  const range = start ? `${start}..${head}` : head;
  const commits = gitOut(io, ["rev-list", "--first-parent", "--reverse", range]).split("\n").filter((line) => SHA40.test(line.trim())).map((line) => line.trim());
  if (commits.length > MAX_COMMITS) throw new DebtError(`要扫的提交超过 ${MAX_COMMITS} 个，用 --base 指定起点`);
  const added = [];
  const prs = [];
  const indexOf = new Map();
  commits.forEach((commit, index) => {
    for (const pr of defaultAccess.pullsOf(io, commit)) {
      if (indexOf.has(pr.number)) continue;
      indexOf.set(pr.number, index);
      const tier = tryTier(io, commit) ?? "high";
      const changes = (() => {
        try {
          return defaultAccess.changes(io, pr.number);
        } catch {
          return null;
        }
      })();
      const strictCtx = { headBranch: pr.headRef, readBlob: blobReaderGit({ git: (args) => gitOut(io, args), baseRev: commit + "^1", headRev: commit }) };
      const kind = kindOf({ baseRef: pr.baseRef, headRef: pr.headRef, deliveryBranch });
      const required = reviewRequired({ kind, tier, headRef: pr.headRef, changes, strictCtx });
      const owner = branchOwner(pr.headRef ?? "") ?? "foundation";
      const module = branchOwner(pr.headRef ?? "") ?? kind ?? "foundation";
      const info = { number: pr.number, index, closingLines: closingLinesOf(io, commit), reviewed: false, closes: [] };
      if (required) {
        const result = readRecordSafe(io, pr.number, pr.headSha);
        if (result.data) {
          const failed = result.ok !== true;
          added.push(...rowsFromReceipt(result.data, { pr: pr.number, headSha: pr.headSha, owner, module, runId: result.runId, failed }));
          if (!failed && result.data.verdict === "approve") {
            info.reviewed = true;
            info.closes = Array.isArray(result.data.closesDebt) ? result.data.closesDebt : [];
          }
        } else if (result.ok !== true || result.reason !== "exempt") {
          added.push(missingRow({ pr: pr.number, headSha: pr.headSha, owner, module, reason: result.reason }));
        }
      }
      prs.push(info);
    }
  });
  return { added, closures: closuresFrom({ prs }), indexOf: (number) => (indexOf.has(number) ? indexOf.get(number) : null) };
}

// 上一份里状态为 open 的 -R0 行：重读一次回执，读到了就换成回执生成的行。返回 { kept, replacements }。
function rereadMissing(io, previousRows) {
  const kept = [];
  const replacements = [];
  for (const row of previousRows) {
    const pr = /^D-([1-9][0-9]*)-R0$/.exec(row.id)?.[1];
    if (!pr || row.status !== "open") {
      kept.push(row);
      continue;
    }
    let info = null;
    try {
      info = defaultAccess.pull(io, Number(pr));
    } catch {
      info = null;
    }
    const result = info?.headSha ? readRecordSafe(io, Number(pr), info.headSha) : { data: null };
    if (!result.data) {
      kept.push(row);
      continue;
    }
    const failed = result.ok !== true;
    replacements.push(...rowsFromReceipt(result.data, { pr: Number(pr), headSha: info.headSha, owner: row.owner, module: row.module, runId: result.runId, failed }));
  }
  return { kept, replacements };
}

function readLedgerAt(io, ref) {
  const text = tryShow(io, `${ref}:${REPORT_PATH}`);
  return text === null ? null : parseLedger(text);
}

function defaultHead(io) {
  return "origin/" + deliveryBranchOf(io);
}

// 台账行与来源重算的行逐行比较（编号、状态、门）。返回差异说明列表（空表示一致）。
// tolerant 为真（render 验证上一份台账用）：某个 PR 的行里有任何一边是 -R0（回执现在读不到，或上一份留的 -R0 这次读到了）时不比较那个 PR——回执 90 天后过期，
// 读不到的不能当作不符；check --full 不容忍，读不到就是不符（F2、G2 要的是能核对的台账）。
export function diffAgainstSource(haveRows, wantRows, { tolerant = false } = {}) {
  const prOf = (id) => DEBT_ID.exec(id)?.[1] ?? id;
  const unreadable = new Set();
  if (tolerant) for (const row of [...haveRows, ...wantRows]) if (/^D-[1-9][0-9]*-R0$/.test(row.id)) unreadable.add(prOf(row.id));
  const key = (row) => `${row.status}\t${row.gate}`;
  const have = new Map(haveRows.filter((row) => !unreadable.has(prOf(row.id))).map((row) => [row.id, row]));
  const want = new Map(wantRows.filter((row) => !unreadable.has(prOf(row.id))).map((row) => [row.id, row]));
  const diffs = [];
  for (const id of new Set([...have.keys(), ...want.keys()])) {
    if (!have.has(id)) diffs.push(`${id}\t台账里没有（来源里是 ${key(want.get(id))}）`);
    else if (!want.has(id)) diffs.push(`${id}\t来源里没有（台账里是 ${key(have.get(id))}）`);
    else if (key(have.get(id)) !== key(want.get(id))) diffs.push(`${id}\t台账 ${key(have.get(id))} ≠ 来源 ${key(want.get(id))}`);
  }
  return diffs.sort();
}

// render 沿用上一份台账之前先核对它：数据指纹要对得上（否则是手改后重算指纹的，或被改坏的），再在"截至提交"那一刻从来源重算一遍逐行比较。
// 不核对的话，增量生成会把手改过的状态原样带进新台账、再给它盖一个新指纹。
function verifyPrevious(io, previous, headSha) {
  if (!previous.snapshot || previous.declared !== fingerprint(previous.rows)) throw new DebtError("上一份台账的数据指纹对不上，被手改过：删掉整节后重新生成，或回退那次修改", 4);
  let at = headSha;
  try {
    if (isAncestor(io, previous.snapshot, headSha)) at = previous.snapshot;
  } catch {
    at = headSha;
  }
  const diffs = diffAgainstSource(previous.rows, buildLedger(io, { head: at, fresh: true }).rows, { tolerant: true });
  if (diffs.length > 0) throw new DebtError("上一份台账与来源不符，不能在它上面增量生成（删掉整节后重新生成）：" + diffs.slice(0, 3).join("；").replace(/\t/g, " "), 4);
}

// render：生成整节。fresh 为真时不读上一份、不设起点（check --full 用）。
export function buildLedger(io, { head, base = null, fresh = false } = {}) {
  const deliveryBranch = deliveryBranchOf(io);
  const headSha = revParse(io, head);
  const previous = fresh ? null : readLedgerAt(io, headSha);
  if (previous && previous.invalid > 0) throw new DebtError(`上一份台账里有 ${previous.invalid} 行读不出：先修好那几行，或删掉整节后重新生成`);
  if (previous) verifyPrevious(io, previous, headSha);
  let start = null;
  if (!fresh && base) start = revParse(io, base);
  else if (!fresh && previous?.snapshot && isAncestor(io, previous.snapshot, headSha)) start = previous.snapshot;
  const { kept, replacements } = rereadMissing(io, previous?.rows ?? []);
  const { added, closures, indexOf } = scan(io, { head: headSha, start, deliveryBranch });
  const merged = mergeLedger(kept, [...replacements, ...added], closures, indexOf);
  return { headSha, rows: merged.rows, rejected: merged.rejected };
}

// ───────── 命令 ─────────

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command, head: null, base: null, ref: null, gate: null, full: false, open: false };
  const allowed = { render: ["--head", "--base"], check: ["--gate", "--ref", "--full"], list: ["--ref", "--open"] }[command];
  if (!allowed) return { error: "用法：debt.mjs render|check|list（见文件头）" };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!allowed.includes(arg)) return { error: "不认识的参数：" + arg.slice(0, 40) };
    if (arg === "--full") options.full = true;
    else if (arg === "--open") options.open = true;
    else {
      const value = rest[++i];
      if (value === undefined || value.startsWith("-")) return { error: arg + " 需要一个值" };
      options[arg.slice(2)] = value;
    }
  }
  if (command === "check" && !["F2", "G2"].includes(options.gate)) return { error: "check 需要 --gate F2 或 --gate G2" };
  return { options };
}

function describeRow(row) {
  return `${row.id}\t${row.gate}\t${row.status}\t${row.summary}`;
}

export function main(argv = process.argv.slice(2), io = defaultIo()) {
  const parsed = parseArgs(argv);
  const say = (line) => io.print(line);
  const fail = (text) => io.err(`debt: ${text}`);
  if (parsed.error) {
    fail(parsed.error);
    return 2;
  }
  const { options } = parsed;
  try {
    if (options.command === "render") {
      io.git(["fetch", "origin", "--prune"]);
      const head = options.head ?? defaultHead(io);
      const built = buildLedger(io, { head, base: options.base });
      say(renderLedger({ snapshot: built.headSha, rows: built.rows, rejectedClosures: built.rejected, now: io.now() }));
      return 0;
    }
    const ref = options.ref ?? defaultHead(io);
    const refSha = revParse(io, ref);
    const ledger = readLedgerAt(io, refSha);
    if (options.command === "list") {
      if (ledger === null) {
        say("没有台账");
        return 0;
      }
      for (const row of ledger.rows.filter((item) => !options.open || item.status === "open")) say(describeRow(row));
      return 0;
    }
    // check
    if (ledger === null) {
      fail("没有台账一节：先出总报告，或运行 render 把输出贴进 docs/run-report.md");
      return 2;
    }
    if (ledger.invalid > 0 || !ledger.snapshot || ledger.declared !== fingerprint(ledger.rows)) {
      fail("台账被手改过，重新运行 render");
      return 4;
    }
    if (!isAncestor(io, ledger.snapshot, refSha)) {
      fail("台账的截至提交不在 " + ref + " 的历史上，先出报告");
      return 3;
    }
    const commits = gitOut(io, ["rev-list", "--first-parent", `${ledger.snapshot}..${refSha}`]).split("\n").map((line) => line.trim()).filter(Boolean)
      .map((sha) => ({ sha, files: gitOut(io, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha + "^1", sha]).split("\n").filter(Boolean) }));
    const stale = isStale(commits);
    if (stale.length > 0) {
      fail(`台账之后又合入了 ${stale.length} 个提交，先出报告`);
      return 3;
    }
    if (options.full) {
      const fresh = buildLedger(io, { head: refSha, fresh: true });
      const diffs = diffAgainstSource(ledger.rows, fresh.rows);
      if (diffs.length > 0) {
        for (const line of diffs) say(line);
        fail("台账与来源不符，重新运行 render");
        return 4;
      }
    }
    const blocking = blockingRows(ledger.rows, options.gate);
    if (blocking.length > 0) {
      for (const row of blocking) say(`${row.id}\t${row.gate}\t${row.summary}`);
      return 1;
    }
    say(`debt gate ${options.gate} ok: open ${ledger.rows.filter((row) => row.status === "open").length}, blocking 0`);
    return 0;
  } catch (error) {
    fail(String(error?.message ?? error).replace(CONTROL, " ").slice(0, 200));
    return error instanceof DebtError ? error.code : 2;
  }
}

export function defaultIo() {
  const base = reviewIo();
  return {
    ...base,
    git: (args) => execFileSync("git", args, { cwd: base.root, encoding: "utf8", maxBuffer: 64 * 1024 ** 2, timeout: 120000, stdio: ["ignore", "pipe", "pipe"] }),
    print: (line) => process.stdout.write(line + "\n"),
    err: (text) => process.stderr.write(text + "\n"),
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
