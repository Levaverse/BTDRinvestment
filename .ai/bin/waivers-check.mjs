// Usage: node .ai/bin/waivers-check.mjs --gate f1 [--batch <batch name> [--only <id,id>]] [--ref origin/main | --file <path>]
//   Reads docs/waivers.md on origin/main (or a local file) and looks for waivers whose expiry condition says "F1 开跑前"
//   and whose status is 生效 or 待批准. origin/main is fetched explicitly (refs/heads/main → refs/remotes/origin/main), the fetched
//   commit is pinned once, and every later read uses that commit id (never a short name a local tag or branch could shadow).
//   Exit codes:
//     0  none (or no waiver file at all, or an E3 pilot batch which is not stopped by this gate: see waiversGateApplies)
//     1  there are open waivers (stderr: 未关闭的 F1 开跑前豁免：W-001、W-003)
//     2  the file cannot be read or its table is not recognised
// Importing this file has no side effects; every external call goes through an injectable io.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { verifyModules } from "./batch-state.mjs";

const HEADER_CELLS = ["编号", "被豁免的门项", "影响范围", "理由", "补偿措施", "风险", "到期条件", "批准人与日期", "状态"];
const OPEN_STATES = new Set(["生效", "待批准"]);
const GATES = { f1: "F1 开跑前" };
const WAIVER_FILE = "docs/waivers.md";
const PLAN_FILE = "docs/modules.json";
// The only ref the gate reads. Fully qualified on purpose: a short "origin/main" is resolved by Git in the order refs/<name>,
// refs/tags/<name>, refs/heads/<name>, refs/remotes/<name>, so a local tag or branch of that name would win.
const MAIN_REF = "refs/remotes/origin/main";
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function cellsOf(line) {
  const text = line.trim();
  if (!text.startsWith("|")) return null;
  const inner = text.slice(1, text.endsWith("|") ? -1 : undefined);
  return inner.split("|").map((cell) => cell.trim());
}

// → list of waiver ids (in file order) that are still open for the gate.
export function openWaivers(text, gate) {
  const condition = GATES[gate];
  if (!condition) throw new Error("Unknown gate: " + String(gate));
  const lines = String(text).split(/\r?\n/);
  const header = lines.findIndex((line) => {
    const cells = cellsOf(line);
    return cells && cells.length === HEADER_CELLS.length && cells.every((cell, i) => cell === HEADER_CELLS[i]);
  });
  if (header < 0) throw new Error("The waiver table header is not recognised");
  const ids = [];
  for (let i = header + 1; i < lines.length; i++) {
    const cells = cellsOf(lines[i]);
    if (cells === null) break;
    if (i === header + 1 && cells.every((cell) => /^:?-{3,}:?$/.test(cell) || cell === "")) continue;
    if (cells.every((cell) => cell === "")) continue;
    if (cells.length !== HEADER_CELLS.length) throw new Error("A waiver row does not have " + HEADER_CELLS.length + " cells");
    if (cells[6].includes(condition) && OPEN_STATES.has(cells[8])) ids.push(cells[0] || "(no id)");
  }
  return ids;
}

function defaultIo(root) {
  return {
    git: (...args) => execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }),
  };
}

// Fetches origin's main into refs/remotes/origin/main and returns the commit id it now points at. A failed fetch throws: a leftover
// local ref from an earlier fetch is never used in its place.
export function pinOriginMain(io) {
  io.git("fetch", "--no-tags", "origin", "+refs/heads/main:" + MAIN_REF);
  const [id, name, ...rest] = String(io.git("show-ref", "--verify", MAIN_REF)).trim().split(/\s+/);
  if (name !== MAIN_REF || rest.length || !OBJECT_ID.test(id ?? "")) throw new Error("Could not pin origin/main");
  io.git("rev-parse", "--verify", id + "^{commit}");
  return id;
}

// → the file text at the pinned commit, or null when the file is really not there. Anything unreadable throws (never "no file" by accident).
function readWaiversAt(commit, io) {
  let present = true;
  try {
    io.git("cat-file", "-e", commit + ":" + WAIVER_FILE);
  } catch {
    present = false;
  }
  if (present) return io.git("show", commit + ":" + WAIVER_FILE);
  const listing = io.git("ls-tree", "--name-only", commit, "docs/");
  if (String(listing).split(/\r?\n/).some((name) => name.trim() === WAIVER_FILE)) throw new Error("docs/waivers.md exists but could not be read");
  return null;
}

// → the file text of docs/waivers.md on the main just fetched, or null when the file is really not there. `ref` is kept for callers
// that name it; only origin/main can be read.
export function readWaivers(ref, io) {
  if (ref !== "origin/main") throw new Error("Only origin/main can be read");
  return readWaiversAt(pinOriginMain(io), io);
}

// → { ok: true } | { ok: false, ids }; throws when the file cannot be read or understood.
export function assertNoOpenWaivers({ io, ref = "origin/main", root = process.cwd() } = {}) {
  const text = readWaivers(ref, io ?? defaultIo(root));
  if (text === null) return { ok: true };
  const ids = openWaivers(text, "f1");
  return ids.length ? { ok: false, ids } : { ok: true };
}

// The submit service asks every round; read the file at most once per ttl. Only an answer is cached (a failure is retried next round).
export function cachedAssert(read, { ttlMs = 10 * 60 * 1000, now = () => Date.now() } = {}) {
  let cached = null;
  return async () => {
    const at = now();
    if (cached && at - cached.at < ttlMs) return cached.verdict;
    const verdict = await read();
    cached = { at, verdict };
    return verdict;
  };
}

// The E3 pilot ("e3pilot", and the local drill "e3drill") is not stopped by open waivers: the high-assurance E3 deferral waiver expires
// at "F1 开跑前" and must not block the pilot that has to settle it. The exception is bound to the confirmed pilot scope, not to the
// name alone: the batch name starts with "e3" AND the batch was started with CEZAR_BATCH_ONLY naming a non-empty set of modules that
// is smaller than the whole plan (scope = { only, planned }: the ids, and how many modules the plan has besides foundation). `launch`
// ({ batch, only }, the identity the service started with), when given, must agree with the ledger. Anything else, a missing or
// non-string name, no scope, an empty or full-plan scope, a launch that differs, counts as a formal batch (strict by default).
export function waiversGateApplies(batch, scope, launch) {
  if (!(typeof batch === "string" && /^e3/.test(batch))) return true;
  const only = scope?.only;
  if (!Array.isArray(only) || only.length === 0 || only.some((id) => typeof id !== "string" || id === "")) return true;
  const ids = new Set(only);
  if (!Number.isSafeInteger(scope.planned) || scope.planned < 1 || ids.size >= scope.planned) return true;
  if (launch !== undefined) {
    const launched = Array.isArray(launch?.only) ? new Set(launch.only) : null;
    if (launch?.batch !== batch || launched === null || launched.size !== ids.size || [...ids].some((id) => !launched.has(id))) return true;
  }
  return false;
}

// → the ids of the plan modules at `commit`, besides foundation.
function plannedIds(commit, io) {
  const plan = JSON.parse(io.git("show", commit + ":" + PLAN_FILE));
  return verifyModules(plan.modules).map((module) => module.id).filter((id) => id !== "foundation");
}

const USAGE = "Usage: waivers-check.mjs --gate f1 [--batch <name> [--only <id,id>]] [--ref origin/main | --file <path>]\n";

export function main(argv = process.argv.slice(2), { io, out = (text) => process.stdout.write(text), err = (text) => process.stderr.write(text), root = process.cwd() } = {}) {
  let gate = null;
  let batch;
  let only = null;
  let ref = "origin/main";
  let file = null;
  let refGiven = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === "--gate" && value !== undefined) { gate = value; i++; }
    else if (arg === "--batch" && value !== undefined) { batch = value; i++; }
    else if (arg === "--only" && value !== undefined) { only = value === "" ? [] : value.split(",").map((id) => id.trim()); i++; }
    else if (arg === "--ref" && value !== undefined) { ref = value; refGiven = true; i++; }
    else if (arg === "--file" && value !== undefined) { file = value; i++; }
    else { err(USAGE); return 2; }
  }
  if (gate !== "f1" || (file !== null && refGiven) || ref !== "origin/main" || (only !== null && batch === undefined)) { err(USAGE); return 2; }
  const e3Named = typeof batch === "string" && /^e3/.test(batch);
  let text;
  try {
    if (file !== null) {
      text = readFileSync(file, "utf8");
    } else {
      const git = io ?? defaultIo(root);
      const commit = pinOriginMain(git);
      // The E3 exception needs the pilot scope: --only (the "本批只做" modules) must be a non-empty, known, proper subset of the plan
      // on the commit just pinned. Without it (or when it names every module) the batch is checked like a formal one.
      if (e3Named && only !== null && only.length > 0) {
        const planned = plannedIds(commit, git);
        const unknown = only.filter((id) => !planned.includes(id));
        if (unknown.length) throw new Error("--only lists unknown modules: " + unknown.join(", "));
        if (!waiversGateApplies(batch, { only, planned: planned.length })) {
          out("E3 批次不受豁免停派限制（试点范围：" + [...new Set(only)].join("、") + "）\n");
          return 0;
        }
      }
      text = readWaiversAt(commit, git);
    }
  } catch (error) {
    err("豁免文件读不了：" + String(error.message).split("\n")[0].slice(0, 200) + "\n");
    return 2;
  }
  if (e3Named) err("E3 批次没有限定到试点板块（缺 --only，或它已是完整计划），按正式批次检查\n");
  if (text === null) {
    out("没有豁免文件\n");
    return 0;
  }
  let ids;
  try {
    ids = openWaivers(text, gate);
  } catch (error) {
    err("豁免文件格式不对：" + error.message + "\n");
    return 2;
  }
  if (ids.length) {
    err("未关闭的 F1 开跑前豁免：" + ids.join("、") + "\n");
    return 1;
  }
  out("没有未关闭的 F1 开跑前豁免\n");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
