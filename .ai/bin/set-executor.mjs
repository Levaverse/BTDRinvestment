#!/usr/bin/env node
// 选择执行器：把模板定型为"云端版"或"本地版"；以后想换，用 switch。
//
//   node .ai/bin/set-executor.mjs cloud|local        [--dir <项目目录>] [--dry-run] [--force]
//   node .ai/bin/set-executor.mjs switch cloud|local [--dir <项目目录>] [--dry-run] [--force] [--after-d1]
//   node .ai/bin/set-executor.mjs --print-paths      [--dir <项目目录>]
//
// 模板原件从哪里取：不取现在磁盘上的文件，取导入模板的那个提交。原因是定型排在 C2 末尾，这时磁盘上的模板文件
// 可能已经写进了项目内容；原件包是压缩的，D1 的隐私扫描看不进去，却会跟着推上去。
//   - 规则：HEAD 的根提交（没有父提交的提交）里含 .ai/executor.json 的那一个。Use this template 建出来的首个
//     提交、解压后做的 chore: import template 都是根提交，里面只有模板自带的文件。几个根提交都含清单时，取提交
//     说明是 chore: import template 的那一个。浅克隆看不到真正的根提交，直接拒绝。
//   - 找不到这样的提交：只有要存的文件都和 HEAD 一样、并且从最早出现 .ai/executor.json 的提交之后没有任何提交
//     改过它们，才用现在的文件；否则拒绝。
//
// 定型做五件事（先全部在内存里算好，没有错误才落盘）：
//   1. 把会改到、删到的文件的原件打包成 .ai/variants/pristine.json.gz（压缩是为了让搜索搜不到另一版的文字）。
//   2. 删掉另一个执行器独有的文件（清单在 .ai/executor.json）。
//   3. 用 .ai/variants/<执行器>/ 下的整文件变体覆盖同路径文件。
//   4. 处理文字里的执行器标记：保留所选执行器的段落，删掉另一边的段落和标记行。
//      unset 段是"定型前才有用"的说明（比如开发方式怎么定），定型时一律删掉。
//        <!--@cloud--> … <!--@/cloud-->     （Markdown）
//        #@local … #@/local                 （脚本、yml、.gitignore）
//      标记必须单独占一行，不能嵌套。
//      只处理模板自己的文件：.ai/executor.json 的 marked 清单。项目里别的文件（使用者和 AI 写的需求、问卷、
//      方案等）就算有整行标记也原样不动，不进原件包，切换时也不碰。模板里新增带标记的文件要登记进 marked。
//   5. 写下 .ai/executor（内容是所选执行器），删掉清单和变体文件（它们都已在原件包里）。
// 定型前改过的模板文件不会丢：按原件生成新版后，和磁盘上的做三方合并（和 switch 同一套，原文 = 原件）。
// 合不了就拒绝、项目文件不动；--force 按定型后的版本覆盖，原内容先备份。
// 最后打印两行 git 命令（git rm --cached …、git add …），定型提交只暂存这些路径；--print-paths 可以再打印一次。
//
// switch：从原件包取回原件，按目标版本走和定型同一套生成逻辑。只动两个版本内容不一样的文件，别的文件一概不碰。
//   - 这些文件在上次定型或切换之后被改过：用 git merge-file 做三方合并（原文 = 当前版本原本生成的内容，
//     一边是磁盘上改过的，另一边是目标版本生成的）。合得干净就写合并结果，改动前的内容先备份到
//     local/executor-switch-backup/<时间>/。比较时不计换行符是 CRLF 还是 LF。
//   - 合不了的（改到了同一处、删过、后来新建的同名文件、目标版本没有这个文件）：拒绝并列出，项目文件不动，
//     冲突结果放到 local/executor-switch-backup/<时间>/ 供查看；--force 按目标版本覆盖，原内容先备份到同样的地方。
//   - 看起来已经做过 D1 配置（见 d1Signs）：拒绝；--after-d1 表示知道要重做哪些，照样切换。
//   退出码：0 成功；2 拒绝定型或切换（项目文件都没改）；1 出错。
//
// 只用标准库；读导入提交、三方合并调用本机的 git。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const EXECUTORS = ["cloud", "local"];
const MARKER = /^(?:<!--@(\/?)(cloud|local|unset)-->|#@(\/?)(cloud|local|unset))$/;
const SKIP_DIRS = new Set([".git", "node_modules"]);
const SELF = ".ai/bin/set-executor.mjs";
const MANIFEST = ".ai/executor.json";
const CHOSEN = ".ai/executor";
const VARIANTS = ".ai/variants";
const STORE = `${VARIANTS}/pristine.json.gz`;
const BACKUPS = "local/executor-switch-backup";
const NAMES = { cloud: "云端版", local: "本地版" };
const IMPORT_SUBJECT = "chore: import template";

export class Refusal extends Error {}

// skipLocal：项目根下的 local/ 是使用者的私有目录（被 Git 忽略），里面的东西不处理，更不能进原件包。
function walk(root, rel = "", skipLocal = false) {
  const out = [];
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !(skipLocal && r === "local")) out.push(...walk(root, r, skipLocal));
    } else if (e.isFile()) {
      out.push(r);
    }
  }
  return out;
}

// 返回处理后的文本；标记有误时抛出带"文件:行号"的错误。
export function applyMarkers(text, executor, label = "<文本>") {
  const lines = text.split("\n");
  const out = [];
  let open = null;
  let openLine = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = MARKER.exec(lines[i].replace(/\r$/, "").trim());
    if (!m) {
      if (open === null || open === executor) out.push(lines[i]);
      continue;
    }
    const closing = (m[1] ?? m[3]) === "/";
    const kind = m[2] ?? m[4];
    if (!closing) {
      if (open !== null) throw new Error(`${label}:${i + 1} 标记不能嵌套（第 ${openLine} 行的 ${open} 段还没结束）`);
      open = kind;
      openLine = i + 1;
    } else {
      if (open !== kind) throw new Error(`${label}:${i + 1} 结束标记 ${kind} 与开始标记不匹配`);
      open = null;
    }
  }
  if (open !== null) throw new Error(`${label}:${openLine} 的 ${open} 段没有结束标记`);
  return out.join("\n");
}

function isText(buf) {
  return !buf.includes(0);
}

const otherOf = (executor) => (executor === "cloud" ? "local" : "cloud");
const isVariant = (f) => EXECUTORS.some((x) => f.startsWith(`${VARIANTS}/${x}/`));

function checkExecutor(executor) {
  if (!EXECUTORS.includes(executor)) throw new Error(`执行器只能是 ${EXECUTORS.join(" 或 ")}，收到：${executor}`);
}

// 定型和切换共用的生成逻辑：由未定型的原件算出某一版。files 是原件路径，read(路径) 给原件内容。
// 返回的 out 里：路径 → 新内容，null 表示这一版没有它；不在 out 里的文件保持原样。
function generate(files, read, executor) {
  const manifest = JSON.parse(read(MANIFEST).toString("utf8"));
  const entries = (x) => (manifest[`${x}_only`] ?? []).map((p) => p.replace(/\/$/, ""));
  const under = (p) => files.filter((f) => f === p || f.startsWith(`${p}/`));
  const remove = entries(otherOf(executor));
  for (const p of [...remove, ...entries(executor)]) {
    if (under(p).length === 0) throw new Error(`清单里的文件不存在：${p}`);
  }
  const removed = new Set(remove.flatMap(under));
  // 只有模板登记过带标记的文件才处理标记。靠清单而不是靠"内容里有没有标记"：使用者和 AI 写的文档里
  // 也可能出现整行标记（比如抄了一段模板文字），那些文件不归这个脚本管。清单里的文件被删掉了就跳过。
  const marked = new Set(manifest.marked ?? []);

  const overrides = new Map(); // 整文件变体
  const prefix = `${VARIANTS}/${executor}/`;
  for (const f of files) if (f.startsWith(prefix)) overrides.set(f.slice(prefix.length), read(f));

  const out = new Map();
  const rewrite = [];
  for (const f of files) {
    if (f === MANIFEST || isVariant(f) || removed.has(f)) {
      out.set(f, null);
      continue;
    }
    if (f === SELF || f.startsWith(`${VARIANTS}/`)) continue;
    let buf = overrides.get(f) ?? read(f);
    if (marked.has(f) && isText(buf)) {
      const text = buf.toString("utf8");
      if (/@\/?(cloud|local|unset)/.test(text)) {
        buf = Buffer.from(applyMarkers(text, executor, f), "utf8");
        rewrite.push(f);
      }
    }
    out.set(f, buf);
  }
  for (const [f, buf] of overrides) if (!out.get(f)) out.set(f, buf);
  return { out, remove, overwrite: [...overrides.keys()], rewrite };
}

// 某一版里这个路径的内容；null 表示没有这个文件。
const valueIn = (side, originals, f) => (side.out.has(f) ? side.out.get(f) : (originals.get(f) ?? null));

// 指纹不计 CRLF / LF 的差别（仓库按 LF 入库，编辑器改了换行符不算改过内容）。
function hashOf(buf) {
  if (buf === null) return null;
  const data = isText(buf) ? Buffer.from(buf.toString("latin1").replace(/\r\n/g, "\n"), "latin1") : buf;
  return createHash("sha256").update(data).digest("hex");
}

const readIfFile = (abs) => (fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs) : null);

function pack(buf) {
  const text = buf.toString("utf8");
  return Buffer.from(text, "utf8").equals(buf) ? text : { base64: buf.toString("base64") };
}
const unpack = (v) => (typeof v === "string" ? Buffer.from(v, "utf8") : Buffer.from(v.base64, "base64"));

// 原件包：originals 定型时写一次，以后永远不变；current 和 generated（当前版本各文件的指纹）每次切换后更新。
function writeStore(root, originals, side, current) {
  const names = [...new Set([...originals.keys(), ...side.overwrite])].sort(); // 只记受管文件，使用者的文件不记
  const generated = {};
  for (const f of names) {
    const v = valueIn(side, originals, f);
    if (v !== null) generated[f] = hashOf(v);
  }
  const packed = {};
  for (const f of [...originals.keys()].sort()) packed[f] = pack(originals.get(f));
  const data = zlib.gzipSync(Buffer.from(JSON.stringify({ format: 1, current, originals: packed, generated }), "utf8"), { level: 9 });
  const abs = path.join(root, STORE);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(`${abs}.tmp`, data);
  fs.renameSync(`${abs}.tmp`, abs);
}

function readStore(root) {
  try {
    const store = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(root, STORE))).toString("utf8"));
    if (store.format !== 1) throw new Error(`不认识的格式 ${store.format}`);
    const originals = new Map(Object.entries(store.originals).map(([f, v]) => [f, unpack(v)]));
    return { current: store.current, generated: new Map(Object.entries(store.generated)), originals };
  } catch (e) {
    throw new Error(`模板原件包 ${STORE} 读不出来（${e.message}）。用 git 把它还原成上次提交的样子再试。`);
  }
}

// 只清理因为删文件而变空的目录；使用者自己建的空目录不动。
function pruneParents(root, removedFiles) {
  for (const f of removedFiles) {
    for (let d = path.posix.dirname(f); d !== "."; d = path.posix.dirname(d)) {
      const abs = path.join(root, d);
      if (!fs.existsSync(abs) || fs.readdirSync(abs).length > 0) break;
      fs.rmdirSync(abs);
    }
  }
}

// 把算好的内容写到磁盘：内容是 null 的删掉，其余写入。
function apply(root, changes) {
  const removed = [];
  for (const [f, buf] of changes) {
    const abs = path.join(root, f);
    if (buf === null) {
      fs.rmSync(abs, { force: true });
      removed.push(f);
    } else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, buf);
    }
  }
  pruneParents(root, removed);
}

function git(root, args, input) {
  const r = spawnSync("git", args, { cwd: root, input, maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status === null) {
    throw new Error(`git 没有跑成（${r.error?.message ?? "被中断"}）。先确认 git 能运行。`);
  }
  return r;
}

// 成功时返回按换行或 NUL 切开的非空项；命令失败返回 null。
function gitItems(root, args) {
  const r = git(root, args);
  return r.status === 0 ? r.stdout.toString("utf8").split(/[\0\n]/).filter(Boolean) : null;
}

// 某个提交里项目目录下的文件：路径（相对项目根）→ blob 号。local/、node_modules/ 和原件包不算。
function treeOf(root, commit) {
  const r = git(root, ["ls-tree", "-r", "-z", commit]);
  const out = new Map();
  if (r.status !== 0) return out;
  for (const entry of r.stdout.toString("utf8").split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const [, type, id] = entry.slice(0, tab).split(" ");
    const f = entry.slice(tab + 1);
    if (type !== "blob" || f === STORE || f.startsWith("local/") || f.split("/").some((part) => SKIP_DIRS.has(part))) continue;
    out.set(f, id);
  }
  return out;
}

// 一次 git cat-file 读出所有 blob：blob 号 → 内容（入库时的原始字节）。
function readBlobs(root, ids) {
  const want = [...new Set(ids)];
  const r = git(root, ["cat-file", "--batch"], `${want.join("\n")}\n`);
  const data = r.stdout;
  const out = new Map();
  let at = 0;
  for (const id of want) {
    const eol = data.indexOf(10, at);
    const size = eol < 0 ? NaN : Number(data.subarray(at, eol).toString("utf8").split(" ")[2]);
    if (r.status !== 0 || !Number.isInteger(size)) throw new Error(`git 读不出提交里的文件（${id}）。`);
    out.set(id, data.subarray(eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  return out;
}

// 清单里按文件名点到的路径（marked、cloud_only、local_only）；清单读不懂时为空。
function namedIn(manifestText) {
  try {
    const m = JSON.parse(manifestText);
    return [...(m.marked ?? []), ...(m.cloud_only ?? []), ...(m.local_only ?? [])].map((p) => p.replace(/\/$/, ""));
  } catch {
    return [];
  }
}

const hasHead = (root) => git(root, ["rev-parse", "-q", "--verify", "HEAD"]).status === 0;

// 模板导入提交里的文件（规则见文件开头）。返回 { files, read }；找不到返回 null。
function importSource(root) {
  if (!hasHead(root)) return null;
  if (gitItems(root, ["rev-parse", "--is-shallow-repository"])?.[0] === "true") {
    throw new Refusal("没有定型，项目文件都没改。这是浅克隆，看不到导入模板的那个提交。先运行 git fetch --unshallow 再定型。");
  }
  let found = (gitItems(root, ["rev-list", "--max-parents=0", "HEAD"]) ?? [])
    .map((commit) => ({ commit, tree: treeOf(root, commit) }))
    .filter((c) => c.tree.has(MANIFEST));
  if (found.length > 1) {
    found = found.filter((c) => gitItems(root, ["log", "-1", "--format=%s", c.commit])?.[0] === IMPORT_SUBJECT);
  }
  if (found.length !== 1) return null;
  const { tree } = found[0];
  const blobs = readBlobs(root, tree.values());
  const read = (f) => blobs.get(tree.get(f));
  // 清单点到、磁盘上也有的文件，导入提交里却没有：这个提交不是完整的模板，不能当原件。
  const named = [...namedIn(read(MANIFEST).toString("utf8")), ...namedIn(readIfFile(path.join(root, MANIFEST)).toString("utf8"))];
  if (named.some((f) => !tree.has(f) && readIfFile(path.join(root, f)) !== null)) return null;
  return { files: [...tree.keys()], read };
}

// 没有导入提交时的退路：只有要存的文件确实还是模板原样，才能把现在的文件当原件。
function checkStillPristine(root, originals) {
  const refuse = (why) => new Refusal([
    "没有定型，项目文件都没改。",
    "模板原件要从导入模板的那个提交（第一个提交，chore: import template）里取，这里找不到；现在的文件又没法确认还是模板原样，" +
      "直接存进原件包，你后来写的内容会跟着推上去。",
    ...why,
    "怎么办：解压得到、还没提交过、文件一个都没改过的模板，先运行 git init -b main、git add -A、" +
      `git commit -m "${IMPORT_SUBJECT}"，再定型。已经改过文件或提交历史对不上的，重新从模板建一个项目（第一个提交只放模板自带的文件），` +
      "再把你写的文档抄过去。",
  ].join("\n"));
  if (!hasHead(root)) throw refuse(["原因：这里不是 git 仓库，或者还没有任何提交。"]);
  const first = gitItems(root, ["log", "--reverse", "--diff-filter=A", "--format=%H", "HEAD", "--", MANIFEST])?.[0];
  if (!first) throw refuse([`原因：提交历史里没有 ${MANIFEST}。`]);
  const head = treeOf(root, "HEAD");
  const watched = [...new Set([...originals.keys(), ...namedIn(readIfFile(path.join(root, MANIFEST)).toString("utf8"))])]
    .filter((f) => head.has(f) || readIfFile(path.join(root, f)) !== null).sort();
  const blobs = readBlobs(root, watched.filter((f) => head.has(f)).map((f) => head.get(f)));
  const dirty = watched.filter((f) => hashOf(readIfFile(path.join(root, f))) !== hashOf(head.has(f) ? blobs.get(head.get(f)) : null));
  const touched = gitItems(root, ["log", "--full-history", "-m", "--relative", "--name-only", "--format=", `${first}..HEAD`, "--", ...watched]);
  if (touched === null) throw refuse(["原因：git 查不了提交历史。"]);
  const bad = [...new Set([...dirty, ...touched])].sort();
  if (bad.length) throw refuse(["原因：下面这些文件改过（还没提交，或在后来的提交里改过）：", ...bad.map((f) => `  - ${f}`)]);
}

// 把磁盘上的模板文件从 before 换成 after：没改过的直接写，改过的做三方合并，合不了的记进 conflicts。
// recorded(路径) 是磁盘上"没改过"时应有的指纹。
function carry(root, names, { before: beforeOf, after: afterOf, recorded, baseLabel }) {
  const changes = [];
  const conflicts = []; // { f, disk, draft, why }：合不了的
  const beforeMerge = []; // 能自动合并的文件，合并前磁盘上的内容
  const summary = { restored: [], removed: [], regenerated: [], merged: [], backup: null };
  for (const f of [...names].sort()) {
    const before = beforeOf(f);
    const after = afterOf(f);
    if (hashOf(before) === hashOf(after)) continue; // 前后一样的文件不碰
    const abs = path.join(root, f);
    if (fs.existsSync(abs) && !fs.statSync(abs).isFile()) throw new Refusal(`${f} 现在是个文件夹，这个位置要放文件。先把它移走。`);
    const disk = readIfFile(abs);
    if (hashOf(disk) === hashOf(after)) continue;
    if (hashOf(disk) !== recorded(f)) {
      const result = disk !== null && before !== null && after !== null ? merge3(before, disk, after, baseLabel) : null;
      if (result?.clean) {
        changes.push([f, result.data]);
        summary.merged.push(f);
        beforeMerge.push([f, disk]);
        continue;
      }
      const why = disk === null ? "被删掉了"
        : before === null ? "是后来新建的同名文件"
        : after === null ? "改过，新版里没有这个文件"
        : result ? "改过，和新版撞在同一处" : "改过，不是文本文件";
      conflicts.push({ f, disk, draft: result?.data ?? disk, why });
    }
    changes.push([f, after]);
    summary[after === null ? "removed" : disk === null ? "restored" : "regenerated"].push(f);
  }
  return { changes, conflicts, beforeMerge, summary };
}

const newStamp = () => `${BACKUPS}/${new Date().toISOString().replace(/[:.]/g, "-")}`;

// 使用者改过的内容，不管是合并还是覆盖，动手前都备份
const toBackUp = ({ beforeMerge, conflicts }) => [...beforeMerge, ...conflicts.filter((c) => c.disk !== null).map((c) => [c.f, c.disk])];

// 拒绝时说清哪些文件合不了；不是干跑就把合并结果放进备份目录供查看。
function describeConflicts(root, conflicts, stamp, dryRun, text) {
  const drafts = conflicts.filter((c) => c.draft !== null).map((c) => [c.f, c.draft]);
  if (drafts.length && !dryRun) saveUnder(root, stamp, drafts);
  return [
    text.head, ...conflicts.map((c) => `  - ${c.f}（${c.why}）`),
    ...(drafts.length && !dryRun ? [`可以先看 ${stamp}/ 里的合并结果（撞在一起的地方用 <<<<<<< 和 >>>>>>> 标出）。`] : []),
    text.force,
  ].join("\n");
}

// 提交时要暂存的两行命令：磁盘上已经没有的模板文件用 git rm --cached，其余用 git add。
function stageCommands(root, paths, isRemoved = () => false) {
  const all = [...new Set(paths)].sort();
  const gone = all.filter((f) => isRemoved(f) || readIfFile(path.join(root, f)) === null);
  const kept = all.filter((f) => !gone.includes(f));
  return [
    ...(gone.length ? [`git rm --cached --ignore-unmatch -- ${gone.join(" ")}`] : []),
    ...(kept.length ? [`git add -- ${kept.join(" ")}`] : []),
  ];
}

// 云端版谁开发、谁审查（set-agents.mjs 的 FILES，两边一致由测试核对）：定型后由 AI 按你的选择改，
// 不在原件包里，所以云端版的提交命令总是带上它们（磁盘上有的才列；没改过的列上也不会多出改动）。
export const AGENT_FILES = Object.freeze([
  ".ai/cezar/agents.json",
  ".ai/cezar/workflows/final-report.yaml",
  ".ai/cezar/workflows/foundation-delivery.yaml",
  ".ai/cezar/workflows/foundation-revision.yaml",
  ".ai/cezar/workflows/module-delivery.yaml",
  ".ai/cezar/workflows/smoke.yaml",
]);

// 这一版改到、删到的模板文件（和原件不一样的），加上 .ai/executor 和原件包。另一版才改的文件，磁盘上还是
// 模板原样时也列上：切换过的项目里它们是刚取回的原件，漏了就提交不上去；本来就没动过的，列上也不会多出改动。
function versionCommands(root, originals, side, executor) {
  const removed = new Set();
  const paths = [...new Set([...originals.keys(), ...side.overwrite])].filter((f) => {
    const after = valueIn(side, originals, f);
    if (after === null) removed.add(f);
    return hashOf(after) !== hashOf(originals.get(f) ?? null) || hashOf(readIfFile(path.join(root, f))) === hashOf(after);
  });
  const agents = executor === "cloud" ? AGENT_FILES.filter((f) => readIfFile(path.join(root, f)) !== null) : [];
  return stageCommands(root, [...paths, ...agents, CHOSEN, STORE], (f) => removed.has(f));
}

// --print-paths：定型或切换过的项目，按原件包重新算出那两行命令。
export function printPaths(dir) {
  const root = path.resolve(dir);
  const chosen = readIfFile(path.join(root, CHOSEN))?.toString("utf8").trim();
  if (!chosen || !fs.existsSync(path.join(root, STORE))) {
    throw new Refusal(`这里没有 ${CHOSEN} 和 ${STORE}，项目还没定型。请在定型过的项目根目录运行。`);
  }
  checkExecutor(chosen);
  const { originals } = readStore(root);
  return versionCommands(root, originals, generate([...originals.keys()], (f) => originals.get(f), chosen), chosen);
}

export function setExecutor(dir, executor, { dryRun = false, force = false } = {}) {
  checkExecutor(executor);
  const root = path.resolve(dir);
  if (!fs.existsSync(path.join(root, MANIFEST))) {
    const done = path.join(root, CHOSEN);
    if (fs.existsSync(done)) {
      throw new Error(`已经选过执行器（${fs.readFileSync(done, "utf8").trim()}），不能再定型。想换请运行：node ${SELF} switch cloud|local`);
    }
    throw new Error(`找不到 ${MANIFEST}，这不是未定型的模板目录：${root}`);
  }
  let source = importSource(root);
  const fromImport = source !== null;
  if (!source) {
    const cache = new Map();
    source = {
      files: walk(root, "", true).filter((f) => f !== STORE),
      read: (f) => {
        if (!cache.has(f)) cache.set(f, fs.readFileSync(path.join(root, f)));
        return cache.get(f);
      },
    };
  }
  const { files, read } = source;
  const sides = Object.fromEntries(EXECUTORS.map((x) => [x, generate(files, read, x)]));
  const side = sides[executor];

  // 原件包收哪些文件：任一版会改或删的，加上变体覆盖到的。和这次选哪一版无关。
  const present = new Set(files);
  const originals = new Map();
  for (const s of Object.values(sides)) {
    for (const [f, buf] of s.out) {
      if (present.has(f) && (buf === null || !buf.equals(read(f)) || s.overwrite.includes(f))) originals.set(f, read(f));
    }
  }
  if (!fromImport) checkStillPristine(root, originals);

  const original = (f) => originals.get(f) ?? null;
  const merge = carry(root, new Set([...originals.keys(), ...side.overwrite]), {
    before: original,
    after: (f) => valueIn(side, originals, f),
    recorded: (f) => hashOf(original(f)),
    baseLabel: "模板原件",
  });
  const stamp = newStamp();
  if (merge.conflicts.length && !force) {
    throw new Refusal(`没有定型，项目文件都没改。\n${describeConflicts(root, merge.conflicts, stamp, dryRun, {
      head: "下面这些模板文件导入之后改过，没法自动合并：",
      force: `确认按定型后的版本覆盖，加 --force 再运行：现在的内容会先备份到 ${BACKUPS}/，里面如果有你要留的记录，定型后让 AI 从备份抄回新版本。`,
    })}`);
  }
  const saved = toBackUp(merge);
  const plan = {
    remove: side.remove, overwrite: side.overwrite, rewrite: side.rewrite,
    merged: merge.summary.merged, backup: saved.length ? stamp : null, commands: [],
  };
  if (dryRun) return plan;

  saveUnder(root, stamp, saved);
  writeStore(root, originals, side, executor); // 先存原件，再动文件
  apply(root, merge.changes);
  fs.writeFileSync(path.join(root, CHOSEN), `${executor}\n`);
  plan.commands = versionCommands(root, originals, side, executor);
  return plan;
}

const toLF = (buf) => Buffer.from(buf.toString("latin1").replace(/\r\n/g, "\n"), "latin1");

// 三方合并。返回 { clean, data }（不干净时 data 带冲突标记）；有二进制内容时返回 null（没法合并）。
function merge3(base, ours, theirs, baseLabel) {
  if (![base, ours, theirs].every(isText)) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "executor-merge-"));
  try {
    const [o, b, t] = [["ours", ours], ["base", base], ["theirs", theirs]].map(([name, buf]) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, toLF(buf));
      return p;
    });
    const r = spawnSync("git", ["merge-file", "-p", "-L", "你现在的内容", "-L", baseLabel, "-L", "新版", o, b, t],
      { maxBuffer: 64 * 1024 * 1024 });
    // 退出码：0 干净；1～127 是冲突处数；其余是出错。
    if (r.error || r.status === null || r.status < 0 || r.status > 127) {
      throw new Error(`git merge-file 没有跑成（${r.error?.message ?? r.stderr.toString("utf8").trim()}）。先确认 git 能运行。`);
    }
    let data = r.stdout;
    if (ours.includes("\r\n")) data = Buffer.from(data.toString("latin1").replace(/\n/g, "\r\n"), "latin1");
    return { clean: r.status === 0, data };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function saveUnder(root, dir, entries) {
  for (const [f, buf] of entries) {
    const abs = path.join(root, dir, f);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
  }
}

// "D1 配置已经开始"的判断，只看两个文件：
//   docs/intake-checklist.json 里有任何一项的 status 是 configured（已配置）或 verified（已验证）；只是 pending（已发起）不算；
//   docs/ops/authorizations.md 的"外部上限"表有行、"预授权"表有示例以外的行，或 prodMigrationMaxFiles 大于 0。
export function d1Signs(root) {
  const signs = [];
  const checklist = "docs/intake-checklist.json";
  const raw = readIfFile(path.join(root, checklist));
  if (raw !== null) {
    try {
      const data = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, ""));
      const started = [...(data.items ?? []), ...(data.manual_only ?? [])].filter((i) => ["configured", "verified"].includes(i?.status));
      if (started.length) signs.push(`${checklist} 里有 ${started.length} 项已经配置或验证过`);
    } catch {
      signs.push(`${checklist} 读不懂，按已经开始配置处理`);
    }
  }
  const auth = "docs/ops/authorizations.md";
  const text = readIfFile(path.join(root, auth))?.toString("utf8") ?? "";
  const rows = (title) => {
    const section = text.split(/^## /m).find((s) => s.split("\n")[0].trim() === title) ?? "";
    return section.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("|")).slice(2)
      .map((l) => l.split("|").slice(1, -1).map((c) => c.trim())).filter((cells) => cells.some((c) => c !== ""));
  };
  if (rows("外部上限").length) signs.push(`${auth} 的"外部上限"一节已经登记了服务`);
  if (rows("预授权").some((cells) => !cells[0].startsWith("例"))) signs.push(`${auth} 的"预授权"一节已经有你写的行`);
  if (/^prodMigrationMaxFiles:\s*[1-9]/m.test(text)) signs.push(`${auth} 里的 prodMigrationMaxFiles 大于 0`);
  return signs;
}

const REDO = {
  cloud: [
    "一台 Linux 服务器，装好执行器（Cezar）",
    "给执行器用的机器账号和它的令牌、通知渠道",
    "服务器上的环境文件（测试密钥要重新放过去），接入清单和 D1、D3 按云端版再做一遍",
  ],
  local: [
    "一台能长时间开着的电脑和支持 /goal 的 AI 命令行（高保障档还要给 AI 单独开一个 GitHub 账号）",
    "这台电脑上的执行副本和环境文件（测试密钥要重新放过去）",
    "接入清单和 D1、D3 按本地版再做一遍；原来的服务器和机器账号不再用，记得停掉、撤销令牌",
  ],
};

export function switchExecutor(dir, target, { dryRun = false, force = false, afterD1 = false } = {}) {
  checkExecutor(target);
  const root = path.resolve(dir);
  if (fs.existsSync(path.join(root, MANIFEST))) {
    throw new Refusal(`这个项目还没选过执行器，不用切换。直接运行：node ${SELF} ${target}`);
  }
  const chosen = readIfFile(path.join(root, CHOSEN))?.toString("utf8").trim();
  if (!chosen) throw new Refusal(`找不到 ${CHOSEN}，看不出项目选过哪一版。请在项目根目录运行。`);
  if (chosen === target) throw new Refusal(`这个项目现在就是${NAMES[target]}（${target}），不用切换。`);
  if (!fs.existsSync(path.join(root, STORE))) {
    throw new Refusal(`这个项目不能切换：没有模板原件包 ${STORE}（用旧版脚本定型的项目没有保存原件，另一版的内容已经删掉了）。想换只能重新从模板建项目，再把 docs/ 里你写的文档抄过去。`);
  }
  const store = readStore(root);
  if (store.current !== chosen) {
    throw new Refusal(`${CHOSEN} 写的是 ${chosen}，原件包记的是 ${store.current}，对不上。用 git 把这两个文件还原成上次提交的样子再试。`);
  }

  const { originals } = store;
  const files = [...originals.keys()];
  const read = (f) => originals.get(f);
  const from = generate(files, read, chosen);
  const to = generate(files, read, target);

  const names = new Set([...files, ...from.out.keys(), ...to.out.keys()]);
  const plan = carry(root, names, {
    before: (f) => valueIn(from, originals, f),
    after: (f) => valueIn(to, originals, f),
    recorded: (f) => store.generated.get(f) ?? null,
    baseLabel: "原来生成的内容",
  });
  const { changes, conflicts, summary } = plan;

  const problems = [];
  const signs = d1Signs(root);
  if (signs.length && !afterD1) {
    problems.push([
      "看起来 D1 配置已经开始：", ...signs.map((s) => `  - ${s}`),
      `现在换成${NAMES[target]}，下面这些要重新准备：`, ...REDO[target].map((s) => `  - ${s}`),
      "确认要换，加 --after-d1 再运行。",
    ].join("\n"));
  }
  const stamp = newStamp();
  if (conflicts.length && !force) {
    problems.push(describeConflicts(root, conflicts, stamp, dryRun, {
      head: "下面这些模板文件在定型之后有变化，没法自动合并：",
      force: `确认按新版覆盖，加 --force 再运行：现在的内容会先备份到 ${BACKUPS}/，里面如果有你要留的记录，切换后让 AI 从备份抄回新版本。`,
    }));
  }
  if (problems.length) throw new Refusal(`没有切换，项目文件都没改。\n${problems.join("\n")}`);

  const saved = toBackUp(plan);
  if (saved.length) summary.backup = stamp;
  if (dryRun) return summary;

  saveUnder(root, stamp, saved);
  apply(root, changes);
  writeStore(root, originals, to, target);
  fs.writeFileSync(path.join(root, CHOSEN), `${target}\n`);
  return summary;
}

function report(dir, from, target, summary, dryRun) {
  console.log(`${NAMES[from]} → ${NAMES[target]}${dryRun ? "（干跑，未改动任何文件）" : "，已切换"}`);
  console.log(`  取回的文件：${summary.restored.length} 个`);
  console.log(`  删掉的文件：${summary.removed.length} 个`);
  console.log(`  重新生成的文件：${summary.regenerated.length} 个`);
  if (summary.merged.length) console.log(`  你改过、已自动合并的文件：${summary.merged.join(" ")}`);
  if (summary.backup) console.log(`  你改过的文件（合并的和覆盖的），改动前的内容${dryRun ? "会" : "已"}备份到：${summary.backup}/`);
  if (dryRun) return;
  console.log("你写的需求、问卷、方案、计划没有改。里面写了旧版做法的地方，让 AI 过一遍；做过模板盘点的按 prompts/P-B1-inventory.md 重做。");
  console.log("提交这次改动时只运行下面的命令暂存，只在本地提交（先看手册 B1\"切换开发方式\"；main 上锁之后走 PR，由你合入）：");
  const paths = [...summary.restored, ...summary.removed, ...summary.regenerated, ...summary.merged, CHOSEN, STORE];
  for (const line of stageCommands(dir, paths, (f) => summary.removed.includes(f))) console.log(line);
}

function main(argv) {
  const args = argv.slice(2);
  const words = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--dir");
  const di = args.indexOf("--dir");
  const dir = di >= 0 ? args[di + 1] : process.cwd();
  const dryRun = args.includes("--dry-run");
  try {
    if (args.includes("--print-paths")) {
      for (const line of printPaths(dir)) console.log(line);
      return 0;
    }
    if (words[0] === "switch") {
      const known = ["--dir", "--dry-run", "--force", "--after-d1"];
      const unknown = args.find((a) => a.startsWith("--") && !known.includes(a));
      if (unknown) throw new Error(`不认识的参数：${unknown}`);
      const target = words[1];
      const summary = switchExecutor(dir, target, { dryRun, force: args.includes("--force"), afterD1: args.includes("--after-d1") });
      report(path.resolve(dir), otherOf(target), target, summary, dryRun);
      return 0;
    }
    const executor = words[0];
    const plan = setExecutor(dir, executor, { dryRun, force: args.includes("--force") });
    console.log(`执行器：${executor}${dryRun ? "（干跑，未改动任何文件）" : ""}`);
    console.log(`  删除另一边独有文件：${plan.remove.length} 项`);
    console.log(`  整文件变体覆盖：${plan.overwrite.length} 个`);
    console.log(`  处理段落标记的文件：${plan.rewrite.length} 个`);
    if (plan.merged.length) console.log(`  你改过、已自动合并的文件：${plan.merged.join(" ")}`);
    if (plan.backup) console.log(`  你改过的文件，改动前的内容${dryRun ? "会" : "已"}备份到：${plan.backup}/`);
    if (!dryRun) {
      console.log("定型提交只运行下面的命令暂存（别的改动不进这次提交）：");
      for (const line of plan.commands) console.log(line);
    }
    return 0;
  } catch (e) {
    console.error(`${e instanceof Refusal ? "拒绝" : "错误"}：${e.message}`);
    return e instanceof Refusal ? 2 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv));
}
