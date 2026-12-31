// 把"AI 写给你、要你来定"的 md 原样显示在浏览器里，在每个"我的想法："的位置放一个输入框；你填完，写的内容再写回 md。只用 Node 标准库，不联网，不执行 md 里的任何内容。
//   node .ai/bin/questionnaire-html.mjs render [docs/questionnaire.md] [--section "<标题关键词>"] [--title "<页面标题>"] [--out local/<源文件名>.html] [--open]
//   node .ai/bin/questionnaire-html.mjs import [docs/questionnaire.md] [--section "<标题关键词>"] [--from <文件> | --stdin] [--downloads <目录>]
// 正本永远是 md：网页只是同一份文档的显示和填写界面，md 的写法不为网页改变。网页是自包含的一个 .html（内联样式和脚本，不引用任何外部脚本、字体、图片），默认写到 local/（被 Git 忽略）。
// render：整份文档（或 --section 指定的章节）按原来的顺序显示，不拆卡片、不重排、不折叠；标题、段落、列表、引用、表格、代码块都在。
//   每个以"我的想法："开头的行（代码块里的不算；旧文档里的"我的答案："也认）的位置放一个输入框；表格里表头是"我的想法"（或旧的"我的答案"）的那一列，每个单元格放一个输入框。
//   不预填推荐：输入框里只有 md 里已经写了的内容（那是你自己之前写的），没有就是空的。这一题上面有以"推荐"（或"推荐方案"、旧的"推荐答案"）开头的行，就把冒号后面、"理由"之前的字
//   推荐只在 md 原文里出现一次，照原样显示，不加底色；整页只在第一个输入框正下方写一次"留空 = 同意推荐方案"；没有推荐的题在框上方提示"这题没有推荐，需要你来定"。
//   进度只数"没有推荐、还没写"的题；import 把有推荐的留空题写成"我的想法：按推荐（<推荐文字>）"（行首原来写的是什么就保留什么），没有推荐的留空题保持原样，并列出来请你来定。
//   --section：只显示标题含这个关键词的章节（到下一个同级或更高级标题为止）；--title：页面标题（不给就用文档的一级标题）。默认输出 local/<源文件名去掉扩展名>.html。--open 用 open-file.mjs 打开。
// import：取答案 JSON（--stdin 读标准输入；--from 读指定文件；都不给就去下载目录找最新的 questionnaire-answers-*.json，
//   只认文件名匹配、JSON 里问卷标识和当前 md（同一源文件、同一 --section）一致的文件；下载目录 Windows 上依次找系统“下载”文件夹的真实位置（注册表，可能在别的盘）、%USERPROFILE%\Downloads、浏览器（Chrome、Edge、Firefox）自己设的下载位置，其余取 ~/Downloads，--downloads 可改），
//   先把 md 备份成 local/<源文件名>.bak，再把每个输入框里的字写回它自己的"我的答案："行或表格单元格；其余内容逐字节不动，没回答的保持原样。
//   同一份答案写回两次，md 不变；写完重新解析核对，对不上就从备份还原并报错。render 和 import 要给同样的 md 和 --section。
// 问卷标识：对源文件名、--section，以及每个答案位置按顺序的编号和"上面的标题加上一个答案位置到这一个之间的文字（不含答案）"的指纹取哈希；
//   那些文字被改过、位置多了或少了，或者拿了别的文件、别的章节的答案，import 都会拒绝并说清楚是哪一处。
// 退出码：0 成功（render 写好了页面；import 写回了或没有需要写回的）；1 找不到可用的东西（md 里没有"我的答案："、找不到章节、没有匹配的答案文件、标识不符）；
//         2 用法错误；3 内容有问题（答案 JSON 损坏或结构不对、写回后核对不过）或页面已生成但没能自动打开（会打印完整路径）。
// 为测试可注入：render / import 的 root、cwd、env、platform、openFile、stdin、now。导入本文件没有副作用。
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { msysToWindows, openFile, windowsDownloadsDir } from "./open-file.mjs";

export const SCHEMA = "questionnaire-answers/2";
export const ANSWER_FILE_RE = /^questionnaire-answers-.*\.json$/i;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_ANSWER_CHARS = 20000;
// 页面最下面的补充框写回到 md 末尾这一节（--section 时是那一章的末尾，标题比章节标题低一级）
export const EXTRA_TITLE = "补充想法";
// 补充想法里以 # 开头的行写进 md 时前面加 \，免得变成标题、把这一节截断；读回时去掉
const escExtra = (l) => (/^\s*#/.test(l) ? "\\" + l : l);
const unescExtra = (l) => l.replace(/^\\(?=\s*#)/, "");

// ---------------------------------------------------------------- 小工具

export function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// 放进 <script type="application/json"> 的 JSON：< > & 和行分隔符都写成 \u 转义，里面不可能出现 </script> 或 <!--。
export function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

const lineText = (raw) => raw.replace(/\r$/, "");
const hash = (s, n) => createHash("sha256").update(s).digest("hex").slice(0, n);
const squash = (s) => s.replace(/\s+/g, " ").trim();
const clip = (s) => (s.length > 30 ? s.slice(0, 30) + "…" : s);
const norm = (s) => s.replace(/\r\n?/g, "\n").trim();

// ---------------------------------------------------------------- 解析 md

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEAD_RE = /^(#{1,6})\s+(.+?)\s*$/;
const ANSWER_RE = /^(\s*(?:[-*+]\s+)?(?:\*\*)?我的(?:想法|答案)(?:\*\*)?\s*[:：]\s*(?:\*\*)?\s*)(.*)$/;
// 推荐行：以"推荐"或"推荐答案"开头（可带列表符号、加粗），后面是冒号、空白、加粗结束或行尾；"推荐理由"不算。
const REC_RE = /^\s*(?:[-*+]\s+)?(?:\*\*)?\s*推荐(?:方案|答案)?(?![^\s:：*])\s*(?:\*\*)?\s*[:：]?\s*(?:\*\*)?\s*(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const EMPTY_ANSWER_RE = /^(?:[_＿\-—…·.\s]*|[（(]\s*(?:待填|待回答|请填写|未填|空)\s*[）)])$/;

export function isEmptyAnswer(text) {
  return EMPTY_ANSWER_RE.test(String(text).trim());
}

// 拆表格行：返回 { indent, lead, trail, cells(原文，含空格) }。\| 不算分隔符。
export function splitRow(line) {
  const indent = /^\s*/.exec(line)[0];
  let t = line.trim();
  const lead = t.startsWith("|");
  if (lead) t = t.slice(1);
  const trail = t.endsWith("|") && !t.endsWith("\\|");
  if (trail) t = t.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "\\" && t[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (c === "|") {
      cells.push(cur);
      cur = "";
    } else cur += c;
  }
  cells.push(cur);
  return { indent, lead, trail, cells };
}

function joinRow(row) {
  return row.indent + (row.lead ? "|" : "") + row.cells.join("|") + (row.trail ? "|" : "");
}

const cellText = (raw) => raw.replace(/\\\|/g, "|").replace(/<br\s*\/?>/gi, "\n").trim();
const cellRaw = (text) => " " + text.replace(/\r?\n/g, "<br>").replace(/\|/g, "\\|") + " ";
const stripBold = (s) => s.replace(/^\s*\*\*\s*/, "").replace(/\s*\*\*\s*$/, "").trim();

// "推荐：B。理由：……"：取冒号后面、"理由"之前的字，去掉结尾的标点。
function recText(raw) {
  let t = raw;
  const i = t.search(/[（(]?\s*理由\s*[:：]/);
  if (i >= 0) t = t.slice(0, i);
  t = t.replace(/\*\*\s*$/, "").replace(/[\s。.;；，,、:：—–-]+$/, "").replace(/[（(]\s*$/, "").replace(/[\s。.;；，,、:：—–-]+$/, "");
  return t.trim();
}

// 找标题含关键词的章节：[from, to) 是从该标题到下一个同级或更高级标题之前的行。
export function findSection(ln, inFence, keyword) {
  let from = -1;
  let level = 0;
  for (let i = 0; i < ln.length; i++) {
    if (inFence[i]) continue;
    const m = HEAD_RE.exec(ln[i]);
    if (!m) continue;
    if (from < 0) {
      if (m[2].includes(keyword)) {
        from = i;
        level = m[1].length;
      }
    } else if (m[1].length <= level) return { from, to: i, heading: HEAD_RE.exec(ln[from])[2] };
  }
  return from < 0 ? null : { from, to: ln.length, heading: HEAD_RE.exec(ln[from])[2] };
}

// 解析：返回 { id, source, section, sectionHeading, title, raw, ln, inFence, from, to, slots, tables, skip, crlf, bom }。
// slots 按文档顺序，每个答案位置一项：{ id, n, kind: "line"|"cell", line, fp, heading, label, existing, rec, value, origin }；value 只是已有的答案（不预填推荐）。
export function parseDocument(text, opts = {}) {
  const source = opts.source || "questionnaire.md";
  const section = opts.section || "";
  const bom = text.startsWith("\ufeff");
  const raw = (bom ? text.slice(1) : text).split("\n");
  const ln = raw.map(lineText);
  const crlf = raw.some((l) => l.endsWith("\r"));
  const inFence = new Array(ln.length).fill(false);
  for (let i = 0, open = null; i < ln.length; i++) {
    const fm = FENCE_RE.exec(ln[i]);
    if (open) {
      inFence[i] = true;
      if (fm && ln[i].trim().startsWith(open) && ln[i].trim().replace(/[`~]/g, "") === "") open = null;
    } else if (fm) {
      inFence[i] = true;
      open = fm[1][0].repeat(fm[1].length);
    }
  }
  let from = 0;
  let to = ln.length;
  let sectionHeading = "";
  if (section) {
    const sec = findSection(ln, inFence, section);
    if (!sec) throw new Error("文档里没有标题含“" + section + "”的章节");
    ({ from, to } = sec);
    sectionHeading = sec.heading;
  }
  const h1 = ln.findIndex((l, i) => !inFence[i] && /^#\s+/.test(l));
  const title = h1 >= 0 ? HEAD_RE.exec(ln[h1])[2] : source;

  const slots = [];
  const skip = new Set(); // 答案行后面接着的"> …"续行，属于这个答案，渲染时不单独显示
  const lineSlots = new Map(); // 行号 -> slot
  const tables = new Map(); // 表头行号 -> { start, end, ansCol, head, rows: [{ line, slot }] }
  let heading = "";
  let chunk = []; // 上一个答案位置之后的文字（不含答案）
  const add = (slot) => {
    slot.n = slots.length + 1;
    slot.id = String(slot.n);
    slot.heading = heading;
    slot.fp = hash(heading + "\u0001" + squash(chunk.join("\n")), 8);
    slot.origin = slot.existing && !isEmptyAnswer(slot.existing) ? "existing" : slot.rec ? "rec" : "none";
    slot.value = slot.origin === "existing" ? slot.existing : ""; // 不预填推荐；已有的答案是你自己写的，照常显示
    slot.label = clip(slot.label || heading);
    slots.push(slot);
    chunk = [];
    return slot;
  };
  // 末尾的"补充想法"一节：范围里最后一个标题就是它时才算；它不是答案位置，不参与问卷标识，渲染时也不显示（内容放进页面最下面的补充框）
  const extraLevel = section ? Math.min(6, HEAD_RE.exec(ln[from])[1].length + 1) : 2;
  let extra = null;
  for (let i = to - 1; i > from; i--) {
    if (inFence[i]) continue;
    const m = HEAD_RE.exec(ln[i]);
    if (!m) continue;
    if (m[2] === EXTRA_TITLE) extra = { line: i, existing: norm(ln.slice(i + 1, to).map(unescExtra).join("\n")) };
    break;
  }
  const bodyTo = extra ? extra.line : to;
  for (let i = from; i < bodyTo; i++) {
    if (inFence[i]) {
      chunk.push(ln[i]);
      continue;
    }
    const hm = HEAD_RE.exec(ln[i]);
    if (hm) heading = squash(hm[2]);
    const am = ANSWER_RE.exec(ln[i]);
    if (am) {
      let end = i;
      const parts = [am[2]];
      while (end + 1 < bodyTo && !inFence[end + 1] && /^\s*>/.test(ln[end + 1])) {
        end++;
        parts.push(ln[end].replace(/^\s*> ?/, ""));
        skip.add(end);
      }
      let rec = "";
      for (let k = chunk.length - 1; k >= 0; k--) {
        const rm = REC_RE.exec(chunk[k]);
        if (rm) {
          rec = recText(rm[1]);
          break;
        }
      }
      const slot = add({ kind: "line", line: i, end, prefix: am[1], existing: norm(parts.join("\n")), rec });
      lineSlots.set(i, slot);
      i = end;
      continue;
    }
    if (ln[i].trim().startsWith("|") && i + 1 < bodyTo && TABLE_SEP_RE.test(ln[i + 1])) {
      const head = splitRow(ln[i]).cells.map((c) => stripBold(cellText(c)));
      let end = i + 1;
      while (end + 1 < bodyTo && !inFence[end + 1] && ln[end + 1].trim().startsWith("|")) end++;
      const ansCol = head.findIndex((c) => c === "我的想法" || c === "我的答案");
      const recCol = head.findIndex((c) => /^(?:推荐|推荐方案|推荐答案|AI 推荐)$/.test(c));
      if (ansCol < 0) {
        for (let k = i; k <= end; k++) chunk.push(ln[k]);
      } else {
        const t = { start: i, end, ansCol, head, rows: new Map() };
        chunk.push(ln[i], ln[i + 1]);
        for (let k = i + 2; k <= end; k++) {
          const row = splitRow(ln[k]);
          const cells = row.cells.map(cellText);
          chunk.push(cells.filter((_, c) => c !== ansCol).join("|"));
          const rec = recCol >= 0 && cells[recCol] !== undefined ? recText(cells[recCol]) : "";
          const label = squash(cells.filter((_, c) => c !== ansCol && c !== recCol).join(" "));
          const slot = add({ kind: "cell", line: k, table: i, col: ansCol, existing: norm(cells[ansCol] ?? ""), rec, label });
          t.rows.set(k, slot);
        }
        tables.set(i, t);
      }
      i = end;
      continue;
    }
    chunk.push(ln[i]);
  }
  const id = hash([source, section, ...slots.map((s) => s.fp)].join("\u0000"), 12);
  return { id, source, section, sectionHeading, title, raw, ln, inFence, from, to, bodyTo, extra, extraLevel, slots, tables, lineSlots, skip, crlf, bom };
}

// ---------------------------------------------------------------- 写回

export function validateAnswers(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return "不是 JSON 对象";
  if (json.schema !== SCHEMA) return "schema 应为 " + SCHEMA + "（可能是旧版页面下载的，请重新生成网页再填一次）";
  if (typeof json.questionnaireId !== "string" || json.questionnaireId === "") return "缺少 questionnaireId";
  if (!Array.isArray(json.answers)) return "缺少 answers 数组";
  if (json.extra !== undefined && typeof json.extra !== "string") return "extra（补充想法）应为字符串";
  if (json.project !== undefined && typeof json.project !== "string") return "project 应为字符串";
  if (typeof json.extra === "string" && json.extra.length > MAX_ANSWER_CHARS) return "补充想法超过 " + MAX_ANSWER_CHARS + " 个字符";
  const seen = new Set();
  for (const a of json.answers) {
    if (!a || typeof a !== "object" || typeof a.id !== "string" || typeof a.fp !== "string" || typeof a.answer !== "string") return "answers 里有项缺少 id、fp 或 answer（应为字符串）";
    if (seen.has(a.id)) return "answers 里位置重复：" + a.id;
    if (a.answer.length > MAX_ANSWER_CHARS) return "第 " + a.id + " 处的填写内容超过 " + MAX_ANSWER_CHARS + " 个字符";
    seen.add(a.id);
  }
  return null;
}

// 留空的题按推荐：写进 md 的样子
export const recAnswer = (rec) => "按推荐（" + rec + "）";

const nameOf = (source, section) => source + (section ? "「" + section + "」" : "");

// 标识不符时说清楚是哪回事：答案来自哪个文件和章节、当前要的是哪个；同一个文件就指出哪一处变了。
export function describeMismatch(json, doc) {
  const cur = nameOf(doc.source, doc.section);
  if (typeof json.source !== "string" || json.source === "") return "当前要的是 " + cur + "；这份填写内容没写来源，可能是旧版页面下载的";
  const from = nameOf(json.source, typeof json.section === "string" ? json.section : "");
  if (from !== cur) return "填写内容来自 " + from + "，当前要的是 " + cur + "；拿错了文件或章节，或者漏写了 --section";
  const a = json.answers;
  if (a.length !== doc.slots.length) return "填写内容有 " + a.length + " 处“我的想法”，现在的 md 有 " + doc.slots.length + " 处，文档在填写之后被改过，请重新生成网页再填一次";
  const i = a.findIndex((x, k) => x.fp !== doc.slots[k].fp);
  if (i >= 0) {
    const h = doc.slots[i].heading;
    return "第 " + (i + 1) + " 处“我的想法”上面的内容" + (h ? "（在“" + h + "”之后）" : "") + "在填写之后被改过，请重新生成网页再填一次";
  }
  return "文档在填写之后被改过，请重新生成网页再填一次";
}

// 把答案写进 md 文本。返回 { text, changed: [id], empty: [id], same: [id], recommended: [id] }。
// 答案留空：这题有推荐就写成"按推荐（<推荐文字>）"（recommended 是其中真的改了 md 的那些）；没有推荐就保持原样，记在 empty（要你来答）。
export function applyAnswers(mdText, json, opts = {}) {
  const doc = parseDocument(mdText, opts);
  const problem = validateAnswers(json);
  if (problem) throw new Error(problem);
  if (json.questionnaireId !== doc.id) throw new Error("问卷标识不符：填写内容是 " + json.questionnaireId + "，当前问卷是 " + doc.id + "（" + describeMismatch(json, doc) + "）");
  const byId = new Map(doc.slots.map((s) => [s.id, s]));
  const changed = [];
  const empty = [];
  const same = [];
  const recommended = [];
  const edits = []; // { start, end, lines }
  for (const a of json.answers) {
    const s = byId.get(a.id);
    if (!s) throw new Error("填写内容里的位置这份文档没有：第 " + a.id + " 处");
    if (a.fp !== s.fp) throw new Error("第 " + a.id + " 处的指纹对不上：" + describeMismatch(json, doc));
    let answer = norm(a.answer);
    let byRec = false;
    if (answer === "" || isEmptyAnswer(answer)) {
      if (!s.rec) {
        empty.push(a.id);
        continue;
      }
      answer = recAnswer(s.rec);
      byRec = true;
    }
    if (answer === s.existing) {
      same.push(a.id);
      continue;
    }
    changed.push(a.id);
    if (byRec) recommended.push(a.id);
    const suffix = doc.raw[s.line].endsWith("\r") ? "\r" : "";
    if (s.kind === "line") {
      const [first, ...rest] = answer.split("\n");
      const space = /[*:]$/.test(s.prefix) ? " " : "";
      const lines = [s.prefix + space + first, ...rest.map((l) => (l === "" ? ">" : "> " + l))].map((l) => l + suffix);
      edits.push({ start: s.line, end: s.end, lines });
    } else {
      const row = splitRow(doc.ln[s.line]);
      while (row.cells.length <= s.col) row.cells.push(" ");
      row.cells[s.col] = cellRaw(answer);
      edits.push({ start: s.line, end: s.line, lines: [joinRow(row) + suffix] });
    }
  }
  // 补充想法：写了、而且和 md 里已有的不一样，才写进末尾的"补充想法"一节（没有就新建）；留空不动
  const extraWant = typeof json.extra === "string" ? norm(json.extra) : "";
  const extraChanged = extraWant !== "" && extraWant !== (doc.extra ? doc.extra.existing : "");
  if (extraChanged) {
    const sfx = doc.crlf ? "\r" : "";
    let stop = doc.to; // 不含
    const keepFinal = stop === doc.raw.length && doc.raw[stop - 1] === ""; // 文件末尾的换行留着
    if (keepFinal) stop--;
    const start = Math.min(doc.extra ? doc.extra.line : doc.to, stop);
    const lines = [];
    let prevFix = null;
    if (start > 0 && lineText(doc.raw[start - 1]).trim() !== "") {
      lines.push("");
      if (sfx && !doc.raw[start - 1].endsWith("\r")) prevFix = start - 1; // 原来的最后一行没有换行，现在后面有内容了
    }
    lines.push("#".repeat(doc.extraLevel) + " " + EXTRA_TITLE, "", ...extraWant.split("\n").map(escExtra));
    if (stop < doc.raw.length && !keepFinal) lines.push(""); // 后面还有别的章节，空一行
    const last = !keepFinal && stop === doc.raw.length; // 写到了文件最末尾、原文件不以换行结尾
    edits.push({ start, end: stop - 1, lines: lines.map((l, k) => (last && k === lines.length - 1 ? l : l + sfx)) });
    if (prevFix !== null) edits.push({ start: prevFix, end: prevFix, lines: [doc.raw[prevFix] + sfx] });
  }
  edits.sort((x, y) => y.start - x.start);
  const raw = [...doc.raw];
  for (const e of edits) raw.splice(e.start, e.end - e.start + 1, ...e.lines);
  return { text: (doc.bom ? "\ufeff" : "") + raw.join("\n"), changed, empty, same, recommended, extraChanged };
}

// ---------------------------------------------------------------- 页面里跑的逻辑（也在 Node 里直接测）
// 注意：pageLogic 和 pageBoot 会被 toString() 原样放进 html，里面不能引用本文件的其他变量。
// 输入框里的字就是唯一的真相：页面逻辑只在需要时去读输入框，从不把字写回输入框（所以点哪里、先后顺序怎样，都不会冲掉你已经写的）。

export function pageLogic(data) {
  const slots = data.slots;
  const byId = {};
  slots.forEach((s) => {
    byId[s.id] = s;
  });
  const EMPTY = /^(?:[_＿\-—…·.\s]*|[（(]\s*(?:待填|待回答|请填写|未填|空)\s*[）)])$/;
  const isEmpty = (v) => EMPTY.test(String(v ?? "").trim());
  const stamp = (iso) => iso.replace(/[-:]/g, "").replace(/\.\d+/, "").replace("T", "-").replace("Z", "");
  // 需要你来定的：没有推荐、而且还是空的（有推荐的留空就是按推荐，不算没填）
  const needAnswer = (values) => slots.filter((s) => !s.rec && isEmpty(values[s.id]));
  return {
    slots, byId, isEmpty, needAnswer,
    remaining(values) {
      return needAnswer(values).length;
    },
    describe(s) {
      return "第 " + s.id + " 处" + (s.label ? "（" + s.label + "）" : "");
    },
    fileName(nowIso) {
      return "questionnaire-answers-" + data.id + "-" + stamp(nowIso) + ".json";
    },
    buildExport(values, nowIso, extra) {
      return {
        schema: "questionnaire-answers/2",
        questionnaireId: data.id,
        source: data.source || "",
        section: data.section || "",
        project: data.project || "",
        createdAt: nowIso,
        empty: slots.filter((s) => isEmpty(values[s.id])).length,
        answers: slots.map((s) => ({ id: s.id, fp: s.fp, answer: String(values[s.id] ?? "").trim() })),
        extra: String(extra ?? "").trim(),
      };
    },
  };
}

// 页面的界面部分：只用 doc / win 两个参数里的接口，方便用替身测试。
// 只听 input（输入框里的字变了）一种事件，用来更新顶部的"还有几处需要你来定"；点击、聚焦都不处理，也不改任何输入框。
export function pageBoot(pageLogic, doc, win) {
  const data = JSON.parse(doc.getElementById("q-data").textContent);
  const model = pageLogic(data);
  const boxes = {};
  doc.querySelectorAll("textarea[data-slot]").forEach((el) => {
    boxes[el.getAttribute("data-slot")] = el;
  });
  const $ = (id) => doc.getElementById(id);
  let warned = false;
  let lastFile = "";
  let lastText = "";

  function read() {
    const values = {};
    model.slots.forEach((s) => {
      values[s.id] = boxes[s.id] ? boxes[s.id].value : s.value;
    });
    return values;
  }

  function refresh() {
    const n = model.remaining(read());
    $("progress-text").textContent = n > 0 ? "还有 " + n + " 处没有推荐、需要你来定" : "需要你来定的都写好了，可以点“完成”";
    $("bar").className = n === 0 ? "bar ready" : "bar";
    return n;
  }

  function download(name, text) {
    try {
      const blob = new win.Blob([text], { type: "application/json" });
      const url = win.URL.createObjectURL(blob);
      const a = doc.createElement("a");
      a.href = url;
      a.download = name;
      a.style.display = "none";
      doc.body.appendChild(a);
      a.click();
      doc.body.removeChild(a);
      win.setTimeout(() => win.URL.revokeObjectURL(url), 2000);
      return true;
    } catch (e) {
      return false;
    }
  }

  function copy(text) {
    const nav = win.navigator;
    const fallback = () => {
      try {
        const box = $("result-json");
        box.select();
        return Promise.resolve(!!doc.execCommand("copy"));
      } catch (e) {
        return Promise.resolve(false);
      }
    };
    try {
      if (nav && nav.clipboard && nav.clipboard.writeText) return nav.clipboard.writeText(text).then(() => true, fallback);
    } catch (e) {
      // 往下走备用办法
    }
    return fallback();
  }

  function finish() {
    const n = refresh();
    if (n > 0 && !warned) {
      warned = true;
      const values = read();
      const list = model.needAnswer(values).map((s) => model.describe(s));
      const shown = list.slice(0, 8).join("；") + (list.length > 8 ? "……等共 " + list.length + " 处" : "");
      $("warn").textContent = "这几题没有推荐，需要你来定：" + shown + "。想回去填，就继续写；确定先交（它们会保持空着），再点一次“完成”。";
      $("warn").hidden = false;
      return Promise.resolve("warned");
    }
    const now = new win.Date().toISOString();
    lastFile = model.fileName(now);
    const extraBox = $("a-extra");
    lastText = JSON.stringify(model.buildExport(read(), now, extraBox ? extraBox.value : ""), null, 2);
    $("result-json").value = lastText;
    $("result").hidden = false;
    $("warn").hidden = true;
    const downloaded = download(lastFile, lastText);
    // 下载成功就只说下载：AI 会自己去下载文件夹找这份文件，不用你复制粘贴，也不动你的剪贴板。
    // 只有下载失败，才把内容复制到剪贴板，作为备用。
    if (downloaded) {
      $("result-msg").textContent = "已下载 " + lastFile + "。请回到对话，告诉 AI“好了”，它会自己找到这份文件。";
      return Promise.resolve({ downloaded, copied: false, file: lastFile });
    }
    return copy(lastText).then((copied) => {
      $("result-msg").textContent = copied
        ? "没能自动下载，内容已经复制到剪贴板：回到对话粘贴发给 AI。也可以点下面的“再下载一次”。"
        : "没能自动下载。请点下面的“再下载一次”，或把下面框里的内容全选复制，发给 AI。";
      return { downloaded, copied, file: lastFile };
    });
  }

  doc.addEventListener("input", (e) => {
    const t = e.target;
    if (t && t.getAttribute && t.getAttribute("data-slot") !== null) refresh();
  });
  $("btn-done").addEventListener("click", () => {
    finish();
  });
  $("btn-again").addEventListener("click", () => {
    if (lastText) download(lastFile, lastText);
  });
  refresh();
  return { model, refresh, finish, read };
}

const PAGE_SCRIPT = [
  '"use strict";',
  "const pageLogic = " + pageLogic.toString() + ";",
  "const pageBoot = " + pageBoot.toString() + ";",
  "pageBoot(pageLogic, document, window);",
].join("\n");

// ---------------------------------------------------------------- 渲染 HTML

function inline(s) {
  return String(s).split(/(`[^`\n]+`)/).map((p) => {
    if (p.length > 2 && p.startsWith("`") && p.endsWith("`")) return "<code>" + esc(p.slice(1, -1)) + "</code>";
    return esc(p).replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  }).join("");
}

// 轻量 Markdown：标题、列表（可嵌套）、表格、代码块、引用、段落、加粗、行内代码；
// 没有链接、图片和原始 HTML：所有文字先转义，[x](javascript:…) 之类只会当普通文字显示。
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function buildList(items, pos, base) {
  const first = items[pos];
  const tag = first.ordered ? "ol" : "ul";
  let html = "<" + tag + (first.ordered && first.num !== 1 ? ' start="' + first.num + '"' : "") + ">";
  let i = pos;
  while (i < items.length && items[i].indent >= base) {
    const it = items[i];
    if (it.indent === base && it.ordered !== first.ordered) break;
    i++;
    let li = "<li>" + inline(it.text).replace(/\n/g, "<br>");
    if (i < items.length && items[i].indent > base) {
      const sub = buildList(items, i, items[i].indent);
      li += sub.html;
      i = sub.next;
    }
    html += li + "</li>";
  }
  return { html: html + "</" + tag + ">", next: i };
}

function slotHtml(slot) {
  const rec = slot.rec;
  // "留空 = 同意推荐方案"整页只写一次：放在第一个输入框正下方（id="rule"），一定看得见；其余框都用 aria-describedby 指向它。
  // 只有没有推荐的题，才在框上方单独提示。
  const hint = rec ? "" : '<div class="rec-hint none" id="h-' + slot.id + '">这题没有推荐，需要你来定</div>';
  const rule = slot.n === 1 ? '<div class="rule" id="rule"><strong>留空 = 同意推荐方案</strong>，后面每题都一样；不同意就写下你的想法。没有推荐的题需要你来定。</div>' : "";
  const placeholder = rec ? "" : "在这里写你的想法";
  const describedBy = rec ? "rule" : "h-" + slot.id + " rule";
  const common = '<textarea id="a-' + slot.id + '" data-slot="' + slot.id + '" rows="' + (slot.kind === "cell" ? 2 : 3) + '" aria-describedby="' + describedBy + '"' + (placeholder ? ' placeholder="' + esc(placeholder) + '"' : "");
  if (slot.kind === "cell") {
    return '<td class="cell">' + hint + common + ' aria-label="' + esc("我的想法（" + (slot.label || "第 " + slot.id + " 处") + "）") + '">' + esc(slot.value) + "</textarea>" + rule + "</td>";
  }
  return '<div class="slot ' + (rec ? "has-rec" : "no-rec") + '"><label for="a-' + slot.id + '"><strong>我的想法：</strong></label>' + hint + common + ">" + esc(slot.value) + "</textarea>" + rule + "</div>";
}

// 把 lines[from, to) 渲染成 HTML。ctx 带答案位置：{ lineSlots, tables, skip }；不给就是纯只读渲染。
export function mdLite(lines, ctx = {}, from = 0, to = lines.length) {
  const lineSlots = ctx.lineSlots ?? new Map();
  const tables = ctx.tables ?? new Map();
  const skip = ctx.skip ?? new Set();
  const out = [];
  const stop = (j) => lineSlots.has(j) || skip.has(j);
  let i = from;
  while (i < to) {
    const t = lines[i];
    if (skip.has(i)) { i++; continue; }
    const slot = lineSlots.get(i);
    if (slot) { out.push(slotHtml(slot)); i++; continue; }
    const fm = FENCE_RE.exec(t);
    if (fm) {
      const buf = [];
      i++;
      while (i < to && !(FENCE_RE.test(lines[i]) && lines[i].trim().startsWith(fm[1][0]))) buf.push(lines[i++]);
      i++;
      out.push("<pre><code>" + esc(buf.join("\n")) + "</code></pre>");
      continue;
    }
    if (t.trim() === "") { i++; continue; }
    const hm = HEAD_RE.exec(t);
    if (hm) {
      const n = hm[1].length;
      out.push("<h" + n + ">" + inline(hm[2]) + "</h" + n + ">");
      i++;
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(t)) { out.push("<hr>"); i++; continue; }
    if (t.trim().startsWith("|") && i + 1 < to && TABLE_SEP_RE.test(lines[i + 1])) {
      const tab = tables.get(i);
      const head = splitRow(t).cells.map(cellText);
      const rows = [];
      let end = i + 1;
      while (end + 1 < to && lines[end + 1].trim().startsWith("|")) end++;
      for (let k = i + 2; k <= end; k++) rows.push({ cells: splitRow(lines[k]).cells.map(cellText), slot: tab ? tab.rows.get(k) : null });
      const width = Math.max(head.length, tab ? tab.ansCol + 1 : 0);
      const body = rows.map((r) => {
        const tds = [];
        for (let c = 0; c < Math.max(width, r.cells.length); c++) {
          if (tab && r.slot && c === tab.ansCol) tds.push(slotHtml(r.slot));
          else tds.push("<td>" + inline(r.cells[c] ?? "").replace(/\n/g, "<br>") + "</td>");
        }
        return "<tr>" + tds.join("") + "</tr>";
      });
      out.push('<div class="tw"><table><thead><tr>' + head.map((c) => "<th>" + inline(c) + "</th>").join("") + "</tr></thead><tbody>" + body.join("") + "</tbody></table></div>");
      i = end + 1;
      continue;
    }
    if (LIST_RE.test(t)) {
      const items = [];
      while (i < to && !stop(i)) {
        const m2 = LIST_RE.exec(lines[i]);
        if (m2) {
          items.push({ indent: m2[1].replace(/\t/g, "    ").length, ordered: /\d/.test(m2[2]), num: parseInt(m2[2], 10), text: m2[3] });
          i++;
        } else if (items.length > 0 && /^\s{2,}\S/.test(lines[i]) && !FENCE_RE.test(lines[i]) && !/^\s*[>|#]/.test(lines[i])) {
          items[items.length - 1].text += "\n" + lines[i].trim();
          i++;
        } else break;
      }
      let pos = 0;
      while (pos < items.length) {
        const r = buildList(items, pos, items[pos].indent);
        out.push(r.html);
        pos = r.next;
      }
      continue;
    }
    if (/^\s*>/.test(t)) {
      const buf = [];
      while (i < to && /^\s*>/.test(lines[i]) && !skip.has(i)) buf.push(lines[i++].replace(/^\s*> ?/, ""));
      out.push("<blockquote>" + inline(buf.join("\n")) + "</blockquote>");
      continue;
    }
    const buf = [];
    while (i < to && lines[i].trim() !== "" && !stop(i) && !FENCE_RE.test(lines[i]) && !HEAD_RE.test(lines[i]) && !LIST_RE.test(lines[i]) && !/^\s*>/.test(lines[i]) && !(lines[i].trim().startsWith("|") && i + 1 < to && TABLE_SEP_RE.test(lines[i + 1]))) buf.push(lines[i++]);
    if (buf.length === 0) buf.push(lines[i++]);
    out.push("<p>" + inline(buf.join("\n")) + "</p>");
  }
  return out.join("\n");
}

// 页面样式：一份样式（Ant Design v6 风格，亮色默认 token + 暗色算法，参考 template/docs/design-references/ant-design/DESIGN.md）。
// 页面的 DOM 就是 mdLite 的输出加顶栏、结果区；样式前半段是通用的重置，后半段是 Ant Design 的各个部件。要换样式只改这一段。
// 映射：页面壳=Card（8px 圆角、#F0F0F0 边框、tertiary 阴影，落在 colorBgLayout #F5F5F5 上）；顶栏=Affix 式吸顶 Header，
// 计数=Badge 状态点+文字，规则=Alert(info)，完成=Button primary；答案框=Input.TextArea；提示=Typography secondary；
// “没有推荐”=Tag(warning)；表格=Table；引用=Typography blockquote；代码=Typography code。
// 对比度：白字在 #1677FF 上只有 4.1:1，所以小字按钮底色改用 blue-7 #0958D9（6.2:1），悬停 #1668DC（5.2:1），按下 #003EB3；
// 蓝色小字链接/推荐文字也用 #0958D9；黄/绿状态的文字用深色（#874D00）或常规正文色，不用 #FAAD14/#52C41A 写字。
// 批注页（annotate-html.mjs）也用这一份样式，再加它自己的几条。
export const CSS = `
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0}
button{font:inherit;cursor:pointer}
textarea{display:block;width:100%;font:inherit;resize:vertical}
.tw{overflow-x:auto}
table{border-collapse:collapse;min-width:100%}
th,td{text-align:left;vertical-align:top}
pre{overflow:auto}
p,blockquote{white-space:pre-line}
.bar{position:sticky;top:0;z-index:5}

:root{
--layout:#F5F5F5;--bg:#FFFFFF;--fill:#FAFAFA;
--text:rgba(0,0,0,.88);--text2:rgba(0,0,0,.65);--ph:rgba(0,0,0,.55);
--border:#D9D9D9;--split:#F0F0F0;
--primary:#1677FF;--bd-hover:#4096FF;--bd-focus:#1677FF;--focus:rgba(5,145,255,.1);
--link:#0958D9;--link-hover:#1668DC;--link-active:#003EB3;
--btn:#0958D9;--btn-hover:#1668DC;--btn-active:#003EB3;
--info-bg:#E6F4FF;--info-bd:#91CAFF;
--warn-bg:#FFFBE6;--warn-bd:#FFE58F;--warn-text:#874D00;--warn-icon:#FAAD14;
--ok-bg:#F6FFED;--ok-bd:#B7EB8F;--ok:#389E0D;--on-ok:#FFFFFF;
--dot:#1677FF;--ripple:rgba(22,119,255,.45);
--shadow:0 1px 2px 0 rgba(0,0,0,.05),0 1px 6px -1px rgba(0,0,0,.03),0 2px 4px 0 rgba(0,0,0,.03);
--shadow-pop:0 6px 16px 0 rgba(0,0,0,.08),0 3px 6px -4px rgba(0,0,0,.12),0 9px 28px 8px rgba(0,0,0,.05);
--code-bg:rgba(150,150,150,.1);--code-bd:rgba(100,100,100,.2);
--ease:cubic-bezier(.645,.045,.355,1);
--gutter:48px;
--font:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,'Noto Sans','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;
--mono:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,Courier,monospace;
--w:min(880px,calc(100% - var(--gutter)));
color-scheme:light;
}
@media screen and (prefers-color-scheme:dark){
:root{
--layout:#000000;--bg:#141414;--fill:#1D1D1D;
--text:rgba(255,255,255,.85);--text2:rgba(255,255,255,.65);--ph:rgba(255,255,255,.5);
--border:#424242;--split:#303030;
--primary:#1668DC;--bd-hover:#1668DC;--bd-focus:#3C89E8;--focus:rgba(60,137,232,.25);
--link:#69B1FF;--link-hover:#91CAFF;--link-active:#3C89E8;
--btn:#1668DC;--btn-hover:#1A6BE5;--btn-active:#1554AD;
--info-bg:#111A2C;--info-bd:#15325B;
--warn-bg:#2B2111;--warn-bd:#594214;--warn-text:#FFD666;--warn-icon:#D89614;
--ok-bg:#162312;--ok-bd:#274916;--ok:#49AA19;--on-ok:#000000;
--dot:#3C89E8;--ripple:rgba(60,137,232,.5);
--shadow:0 1px 2px 0 rgba(0,0,0,.4),0 1px 6px -1px rgba(0,0,0,.3),0 2px 4px 0 rgba(0,0,0,.3);
--shadow-pop:0 6px 16px 0 rgba(0,0,0,.32),0 3px 6px -4px rgba(0,0,0,.48),0 9px 28px 8px rgba(0,0,0,.2);
color-scheme:dark;
}
}
html{background:var(--layout);-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{min-height:100vh;background:var(--layout);color:var(--text);font-family:var(--font);font-size:14px;line-height:1.5715;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
::selection{background:var(--info-bd);color:var(--text)}

/* ---- 顶栏：Affix 吸顶 Header ---- */
.bar{background:var(--bg);border-bottom:1px solid var(--split);box-shadow:var(--shadow);padding:8px 0}
.bar-in{width:var(--w);margin:0 auto;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px 16px;align-items:center}
.bar-text{display:contents}
.progress{grid-column:1;grid-row:1;font-weight:600;line-height:22px;color:var(--text)}
.progress::before{content:"";display:inline-block;width:6px;height:6px;margin:0 8px 0 2px;border-radius:50%;background:var(--dot);vertical-align:middle;position:relative;top:-1px;animation:q-ripple 1.6s var(--ease) infinite}
.bar.ready .progress::before{background:var(--ok);animation:none}
@keyframes q-ripple{0%{box-shadow:0 0 0 0 var(--ripple)}80%,100%{box-shadow:0 0 0 7px rgba(0,0,0,0)}}
.bar .primary{grid-column:2;grid-row:1}

/* ---- 页面壳：居中的 Card ---- */
main{width:var(--w);margin:24px auto 48px;padding:24px 32px 32px;background:var(--bg);border:1px solid var(--split);border-radius:8px;box-shadow:var(--shadow);overflow-wrap:break-word}
.howto{margin:0 0 24px;padding:12px 16px;background:var(--fill);border:1px solid var(--split);border-radius:8px;color:var(--text2)}

/* ---- Typography ---- */
h1,h2,h3,h4,h5,h6{margin:1.2em 0 .5em;color:var(--text);font-weight:600}
h1{font-size:30px;line-height:38px;margin-top:32px}
h2{font-size:24px;line-height:32px;margin-top:40px;padding-top:24px;border-top:1px solid var(--split)}
h1+h2{margin-top:24px;padding-top:0;border-top:0}
h3{font-size:20px;line-height:28px;margin-top:32px}
h4{font-size:16px;line-height:24px}
h5,h6{font-size:14px;line-height:22px}
main>h1:first-of-type,.howto+h1{margin-top:0}
p{margin:0 0 16px}
strong{font-weight:600}
ul,ol{margin:0 0 16px;padding:0 0 0 24px}
li{margin:4px 0;padding-left:4px}
li::marker{color:var(--text2)}
li>ul,li>ol{margin:4px 0 0}
hr{height:0;margin:24px 0;border:0;border-top:1px solid var(--split)}
blockquote{margin:0 0 16px;padding:8px 16px;background:var(--fill);border:1px solid var(--split);border-left:4px solid var(--info-bd);border-radius:2px 8px 8px 2px;color:var(--text)}
code{margin:0 .1em;padding:.15em .4em .1em;background:var(--code-bg);border:1px solid var(--code-bd);border-radius:4px;font:13px/1.4 var(--mono);overflow-wrap:anywhere}
pre{margin:0 0 16px;padding:12px 16px;background:var(--fill);border:1px solid var(--split);border-radius:8px;font:13px/20px var(--mono)}
pre code{margin:0;padding:0;background:none;border:0;border-radius:0;font:inherit;overflow-wrap:normal}

/* ---- Table ---- */
.tw{margin:0 0 16px;background:var(--bg);border:1px solid var(--split);border-radius:8px}
table{font-size:14px;line-height:22px}
th,td{padding:12px 16px;border-bottom:1px solid var(--split)}
th{background:var(--fill);color:var(--text);font-weight:600}
tbody tr:last-child td{border-bottom:0}
tbody tr:hover>td{background:var(--fill);transition:background .2s var(--ease)}
td.cell{min-width:240px}

/* ---- 填写位：Card(inner) 里的 Form.Item ---- */
.slot{margin:16px 0 24px;padding:12px 16px 16px;background:var(--fill);border:1px solid var(--split);border-radius:8px}
.slot.no-rec{border-color:var(--warn-bd)}
.slot label{display:block;margin:0 0 4px;color:var(--text);line-height:22px}
.rec-hint{margin:0 0 8px;color:var(--text2);line-height:22px}
.slot.extra{margin-top:40px}
.extra-hint{margin:0 0 8px;color:var(--text2);line-height:22px}
.rec-text{color:var(--link)}
.rule{display:flex;align-items:flex-start;gap:8px;margin:8px 0 0;color:var(--text);font-size:14px;line-height:22px}
.rule::before{content:"i";content:"i"/"";flex:none;width:14px;height:14px;margin-top:4px;border-radius:50%;background:#1677FF;color:#fff;font:600 10px/14px var(--font);text-align:center}
td.cell .rule{font-size:12px;line-height:20px}
td.cell .rule::before{margin-top:3px}
.rec-hint.none{display:inline-block;margin-bottom:8px;padding:0 7px;background:var(--warn-bg);border:1px solid var(--warn-bd);border-radius:4px;color:var(--warn-text);font-size:12px;line-height:20px}
.slot:has(textarea:not(:placeholder-shown)) .rec-hint.none,td.cell:has(textarea:not(:placeholder-shown)) .rec-hint.none{background:var(--bg);border-color:var(--border);color:var(--text2)}
.slot.no-rec:has(textarea:not(:placeholder-shown)){border-color:var(--split)}
td.cell .rec-hint{margin-bottom:8px}

/* ---- Input.TextArea ---- */
textarea{padding:4px 11px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:6px;outline:0;font-size:14px;line-height:22px;transition:border-color .2s var(--ease),box-shadow .2s var(--ease),background-color .2s var(--ease)}
textarea::placeholder{color:var(--ph);opacity:1}
textarea:hover{border-color:var(--bd-hover)}
textarea:focus{border-color:var(--bd-focus);box-shadow:0 0 0 2px var(--focus)}
textarea[readonly]{background:var(--fill);font:12px/20px var(--mono)}

/* ---- Button ---- */
button{height:32px;padding:0 15px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:6px;font-size:14px;line-height:22px;transition:color .2s var(--ease),background-color .2s var(--ease),border-color .2s var(--ease)}
button:hover{color:var(--link-hover);border-color:var(--bd-hover)}
button:active{color:var(--link-active);border-color:var(--link-active)}
button.primary{background:var(--btn);border-color:var(--btn);color:#fff}
button.primary:hover{background:var(--btn-hover);border-color:var(--btn-hover);color:#fff}
button.primary:active{background:var(--btn-active);border-color:var(--btn-active);color:#fff}
button:focus-visible,summary:focus-visible{outline:2px solid var(--bd-focus);outline-offset:2px}

/* ---- 提示、结果 ---- */
#warn{position:sticky;bottom:16px;z-index:4;display:flex;align-items:flex-start;gap:8px;margin:16px 0;padding:8px 12px;background:var(--warn-bg);border:1px solid var(--warn-bd);border-radius:8px;box-shadow:var(--shadow-pop);color:var(--text)}
#warn::before{content:"!";content:"!"/"";flex:none;width:14px;height:14px;margin-top:4px;border-radius:50%;background:var(--warn-icon);color:#000;font:600 10px/14px var(--font);text-align:center}
#result{position:sticky;bottom:16px;z-index:4;max-height:calc(100vh - 32px);margin:24px 0 0;padding:16px;overflow:auto;background:var(--ok-bg);border:1px solid var(--ok-bd);border-radius:8px;box-shadow:var(--shadow-pop)}
#result-msg{margin:0 0 12px;color:var(--text);font-size:16px;font-weight:600;line-height:24px}
#result-msg::before{content:"✓";content:"✓"/"";display:inline-block;width:18px;height:18px;margin-right:8px;border-radius:50%;background:var(--ok);color:var(--on-ok);font-size:12px;font-weight:600;line-height:18px;text-align:center;vertical-align:1px}
details{margin:0 0 12px;background:var(--bg);border:1px solid var(--border);border-radius:8px;overflow:hidden}
summary{padding:8px 16px;background:var(--fill);color:var(--text);cursor:pointer}
summary:hover{color:var(--link-hover)}
details[open]>summary{border-bottom:1px solid var(--border)}
details>textarea{width:calc(100% - 32px);margin:16px}
.actions{margin:0}
noscript p{padding:8px 12px;background:var(--warn-bg);border:1px solid var(--warn-bd);border-radius:8px}

/* ---- 窄屏（到 360px） ---- */
@media (min-width:768px){
.bar-in{grid-template-columns:auto minmax(0,1fr) auto}
.progress{white-space:nowrap}
.bar .primary{grid-column:3}
}
@media (max-width:575.98px){
:root{--gutter:16px}
.bar{padding:8px 0}
main{margin:8px auto 32px;padding:16px 16px 20px}
.howto{padding:8px 12px}
h1{font-size:24px;line-height:32px;margin-top:24px}
h2{font-size:20px;line-height:28px;margin-top:32px;padding-top:20px}
h3{font-size:16px;line-height:24px;margin-top:24px}
h4{font-size:14px;line-height:22px}
th,td{padding:8px 12px}
td.cell{min-width:220px}
.slot{padding:12px}
textarea{font-size:16px;line-height:24px}
textarea[readonly]{font-size:12px;line-height:20px}
button{height:40px;padding:0 16px}
#result{padding:12px}
}

/* ---- 减少动效 ---- */
@media (prefers-reduced-motion:reduce){
*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}
}

/* ---- 打印：只留正文和输入框 ---- */
@media print{
html,body{background:#fff}
body{color:#000;font-size:12pt;min-height:0}
.bar,#warn,#result,noscript{display:none!important}
main{width:auto;margin:0;padding:0;border:0;border-radius:0;box-shadow:none;background:#fff}
.howto,.slot,blockquote,pre{background:#fff;border-color:#bbb}
.slot,.tw,blockquote,pre,tr{break-inside:avoid}
h1,h2,h3,h4,h5,h6{break-after:avoid;color:#000}
h2{border-top-color:#bbb}
.rec-hint,.rec-text,.howto,li::marker{color:#000}
.rec-hint.none{background:#fff;border-color:#000;color:#000}
th{background:#eee;color:#000}
.tw,th,td{border-color:#bbb}
textarea{background:#fff;color:#000;border-color:#666;box-shadow:none;resize:none}
}
`;

function pageData(doc, project) {
  return {
    id: doc.id,
    source: doc.source,
    section: doc.section,
    ...(project ? { project } : {}),
    slots: doc.slots.map((s) => ({ id: s.id, fp: s.fp, value: s.value, origin: s.origin, rec: s.rec, label: s.label })),
  };
}

// opts: { source, section, title, sourceLabel }。title 只影响页面标题，不影响问卷标识。
export function renderHtml(mdText, opts = {}) {
  const doc = parseDocument(mdText, opts);
  const data = pageData(doc, opts.project);
  const pageTitle = (opts.title ?? "").trim() || doc.title;
  const label = opts.sourceLabel || doc.source;
  const body = mdLite(doc.ln, doc, doc.from, doc.bodyTo);
  // 页面最下面的补充框：填完上面的又想到什么，写在这里；写回到 md 末尾的"补充想法"一节，下次打开带着上次写的
  const extraBox = '<div class="slot extra"><label for="a-extra"><strong>还有想补充的吗？</strong></label>' +
    '<div class="extra-hint" id="h-extra">填完上面的，又想到什么都可以写在这里，会记进文档末尾的“' + EXTRA_TITLE + '”；没有就空着。</div>' +
    '<textarea id="a-extra" rows="4" aria-describedby="h-extra" placeholder="想到什么写什么">' + esc(doc.extra ? doc.extra.existing : "") + "</textarea></div>";
  const n = doc.slots.filter((s) => !s.rec && isEmptyAnswer(s.value)).length;
  const progress = n > 0 ? "还有 " + n + " 处没有推荐、需要你来定" : "需要你来定的都写好了，可以点“完成”";
  const intro = (doc.section ? "这里只显示《" + inline(doc.title) + "》里的“" + inline(doc.sectionHeading) + "”这一章。" : "") +
    "下面是 " + esc(label) + " 的原文，每题下面有一个输入框，写你的想法。填完点上面的“完成”，再回到对话告诉 AI：好了。AI 会把你写的内容写回 " + esc(label) + "，正本是那份文档。";
  const head = '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'\">" +
    "<title>" + esc(pageTitle) + "（填写页）</title><style>" + CSS + "</style>";
  return "<!DOCTYPE html>\n<html lang=\"zh-CN\"><head>" + head + "</head><body>\n" +
    '<div id="bar" class="bar' + (n === 0 ? " ready" : "") + '"><div class="bar-in"><div class="bar-text"><div class="progress" id="progress-text" role="status">' + progress + '</div></div>' +
    '<button type="button" id="btn-done" class="primary">完成</button></div></div>\n' +
    '<main><div class="howto">' + intro + "</div>\n" +
    "<noscript><p>要开启浏览器的 JavaScript 才能在这里填写。也可以直接编辑 " + esc(label) + " 里每个“我的想法：”。</p></noscript>\n" +
    body + "\n" + extraBox + "\n" +
    '<div id="warn" role="alert" hidden></div>\n' +
    '<div id="result" hidden><p id="result-msg" role="status"></p><details><summary>没收到文件？把这里的内容全选复制，发给 AI</summary><textarea id="result-json" readonly rows="8"></textarea></details>' +
    '<div class="actions"><button type="button" id="btn-again">再下载一次</button></div></div>\n' +
    '</main>\n<script type="application/json" id="q-data">' + jsonForScript(data) + "</script>\n<script>\n" + PAGE_SCRIPT + "\n</script>\n</body></html>\n";
}

// ---------------------------------------------------------------- 子命令

function readText(file) {
  return readFileSync(file, "utf8");
}

function relOrAbs(root, file) {
  const rel = relative(root, file);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : file;
}

export function defaultDownloads({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === "win32" && env.USERPROFILE) return join(env.USERPROFILE, "Downloads");
  return join(home, "Downloads");
}

// 浏览器自己设的下载位置：Chrome、Edge 的 Preferences 里的 download.default_directory（Default 和 Profile N），
// Firefox 的 prefs.js 里的 browser.download.dir。只取这一个值，读不到就跳过；不读别的内容。
export function browserDownloadDirs({ env = process.env } = {}) {
  const out = [];
  const tryRead = (file) => {
    try {
      const st = statSync(file);
      return st.isFile() && st.size <= 32 * 1024 * 1024 ? readText(file) : "";
    } catch {
      return "";
    }
  };
  const list = (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  if (env.LOCALAPPDATA) {
    for (const base of [join(env.LOCALAPPDATA, "Google", "Chrome", "User Data"), join(env.LOCALAPPDATA, "Microsoft", "Edge", "User Data")]) {
      for (const name of list(base)) {
        if (name !== "Default" && !/^Profile \d+$/.test(name)) continue;
        const text = tryRead(join(base, name, "Preferences"));
        if (!text) continue;
        try {
          const d = JSON.parse(text)?.download?.default_directory;
          if (typeof d === "string" && d.trim() !== "") out.push(d);
        } catch {
          // 不是合法 JSON 就跳过
        }
      }
    }
  }
  if (env.APPDATA) {
    const base = join(env.APPDATA, "Mozilla", "Firefox", "Profiles");
    for (const name of list(base)) {
      const m = /user_pref\("browser\.download\.dir",\s*"((?:[^"\\]|\\.)*)"\)/.exec(tryRead(join(base, name, "prefs.js")));
      if (!m) continue;
      try {
        out.push(JSON.parse('"' + m[1] + '"'));
      } catch {
        // 转义不对就跳过
      }
    }
  }
  return out;
}

// 写回时去哪些地方找下载的填写文件（按顺序，去重）：Windows 上是系统"下载"文件夹的真实位置（可能被挪到别的盘）、
// %USERPROFILE%\Downloads、浏览器自己设的下载位置；其余系统是 ~/Downloads。regDownloads 可注入（测试不碰真实注册表）。
export function downloadDirs({ platform = process.platform, env = process.env, home = os.homedir(), regDownloads = windowsDownloadsDir } = {}) {
  const dirs = [];
  const add = (d) => {
    if (typeof d !== "string" || d.trim() === "") return;
    const key = platform === "win32" ? resolve(d).toLowerCase() : resolve(d);
    if (!dirs.some((x) => (platform === "win32" ? resolve(x).toLowerCase() : resolve(x)) === key)) dirs.push(d);
  };
  if (platform === "win32") {
    add(regDownloads({ env }));
    add(defaultDownloads({ platform, env, home }));
    for (const d of browserDownloadDirs({ env })) add(d);
  } else {
    add(defaultDownloads({ platform, env, home }));
  }
  return dirs;
}

// 返回 { code, message, file?, html? }。
export function runRender(mdArg, { root, cwd = process.cwd(), out, open = false, section = "", title = "", platform = process.platform, openFileFn = openFile, env = process.env } = {}) {
  const mdPath = resolve(cwd, msysToWindows(mdArg ?? "docs/questionnaire.md", platform));
  let text;
  try {
    text = readText(mdPath);
  } catch (error) {
    return { code: 1, message: "读不到问卷：" + error.message };
  }
  const source = basename(mdPath);
  const rel = relative(root, mdPath);
  const sourceLabel = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : source;
  let doc;
  let html;
  try {
    doc = parseDocument(text, { source, section });
    if (doc.slots.length === 0) {
      return { code: 1, message: (section ? "章节“" + doc.sectionHeading + "”里" : "这份 md 里") + "没找到“我的想法：”（代码块外以它开头的行，或表头叫“我的想法”的表格列）。不做网页，请直接打开 md 填写。" };
    }
    html = renderHtml(text, { source, section, title, sourceLabel, project: projectKey(root) });
  } catch (error) {
    return { code: 1, message: error.message };
  }
  const stem = source.replace(/\.[^.]*$/, "") || source;
  const outPath = resolve(out ? resolve(cwd, msysToWindows(out, platform)) : join(root, "local", stem + ".html"));
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, html, "utf8");
  } catch (error) {
    return { code: 1, message: "写不出页面：" + error.message };
  }
  const cells = doc.slots.filter((s) => s.kind === "cell").length;
  let message = "已生成填写页：" + relOrAbs(root, outPath) + "（" + doc.slots.length + " 处“我的想法”，其中表格里 " + cells + " 处）问卷标识：" + doc.id + (section ? "；章节：" + doc.sectionHeading : "");
  if (!open) return { code: 0, message, file: outPath, id: doc.id };
  const r = openFileFn(outPath, { root, cwd, platform, env });
  if (r.code === 0) return { code: 0, message: message + "；" + r.message, file: outPath, id: doc.id };
  return { code: 3, message: message + "；" + r.message, file: outPath, id: doc.id };
}

// 在下载目录里找最新的、标识一致的答案文件。返回 { ok, file, json, matched, broken, wrongId } 或 { ok:false, ... }。
// dir 可以是一个目录，也可以是几个目录（都找，取最新的）；全都读不到才算 reason "dir"。
export function findAnswerFile(dir, id) {
  const dirs = Array.isArray(dir) ? dir : [dir];
  const files = [];
  const unreadable = [];
  for (const d of dirs) {
    let names;
    try {
      names = readdirSync(d);
    } catch (error) {
      unreadable.push(d + "（" + error.message + "）");
      continue;
    }
    for (const name of names) {
      if (!ANSWER_FILE_RE.test(name)) continue;
      const file = join(d, name);
      try {
        const st = statSync(file);
        if (st.isFile() && st.size <= MAX_JSON_BYTES) files.push({ name, file, mtime: st.mtimeMs });
      } catch {
        // 读不到的文件跳过
      }
    }
  }
  if (dirs.length > 0 && unreadable.length === dirs.length) {
    return { ok: false, reason: "dir", matched: 0, broken: 0, wrongId: 0, wrongFrom: [], message: "下载目录读不到：" + unreadable.join("；") };
  }
  files.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1));
  let broken = 0;
  let wrongId = 0;
  const wrongFrom = new Set();
  for (const f of files) {
    let json;
    try {
      json = JSON.parse(readText(f.file).replace(/^\ufeff/, ""));
    } catch {
      broken++;
      continue;
    }
    if (validateAnswers(json) !== null) {
      broken++;
      continue;
    }
    if (json.questionnaireId !== id) {
      wrongId++;
      if (typeof json.source === "string" && json.source !== "") wrongFrom.add(nameOf(json.source, typeof json.section === "string" ? json.section : ""));
      continue;
    }
    return { ok: true, file: f.file, name: f.name, json, matched: files.length, broken, wrongId, wrongFrom: [...wrongFrom] };
  }
  return { ok: false, reason: "none", matched: files.length, broken, wrongId, wrongFrom: [...wrongFrom] };
}

// 返回 { code, message }。stdin 是个函数，需要时才读。
// 项目标记：项目根目录路径的哈希（不含路径本身），写进页面和下载的文件，用来认出"这个项目的旧填写文件"。
export const projectKey = (root) => hash(resolve(root).split(sep).join("/").toLowerCase(), 12);

// 写回后收拾下载目录：把这份问卷用过的填写文件，连同同一个项目、同一份文档（同一章节）的旧版本，
// 挪进 local/questionnaire-answers/（被 Git 忽略，留作记录），免得下载目录越堆越多。
// 只挪能认出是这一份的：文件名带当前问卷标识的；或 JSON 里的项目标记、来源、章节都和当前一致的（文档改过之后留下的旧版本）。
// 别的项目、别的文档的文件不动（它们可能还没写回）。挪不动的跳过，不影响写回。返回 { moved, failed, dest }。
export function tidyDownloads(dir, { id, project, source, section, root }) {
  const dest = join(root, "local", "questionnaire-answers");
  const out = { moved: 0, failed: 0, dest };
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!ANSWER_FILE_RE.test(name)) continue;
    const file = join(dir, name);
    let ours = name.toLowerCase().startsWith(("questionnaire-answers-" + id + "-").toLowerCase());
    if (!ours) {
      try {
        if (statSync(file).size > MAX_JSON_BYTES) continue;
        const j = JSON.parse(readText(file).replace(/^\ufeff/, ""));
        ours = !!project && j && j.project === project && j.source === source && (j.section || "") === (section || "");
      } catch {
        continue;
      }
    }
    if (!ours) continue;
    try {
      mkdirSync(dest, { recursive: true });
      let target = join(dest, name);
      for (let k = 2; existsSync(target); k++) target = join(dest, name.replace(/\.json$/i, "") + "-" + k + ".json");
      try {
        renameSync(file, target);
      } catch {
        copyFileSync(file, target); // 跨盘时 rename 不行，改成复制后删除
        unlinkSync(file);
      }
      out.moved++;
    } catch {
      out.failed++;
    }
  }
  return out;
}

const tidyNote = (t, root) => (t && t.moved ? "下载目录里这份问卷的 " + t.moved + " 个填写文件已收进 " + relOrAbs(root, t.dest) + "/。" : "") + (t && t.failed ? "还有 " + t.failed + " 个没能挪走，留在下载目录里。" : "");

export function runImport(mdArg, { root, cwd = process.cwd(), from, useStdin = false, section = "", downloads, platform = process.platform, env = process.env, home, stdin = () => readFileSync(0, "utf8"), regDownloads = env === process.env ? windowsDownloadsDir : () => "" } = {}) {
  const mdPath = resolve(cwd, msysToWindows(mdArg ?? "docs/questionnaire.md", platform));
  let text;
  try {
    text = readText(mdPath);
  } catch (error) {
    return { code: 1, message: "读不到问卷：" + error.message };
  }
  const source = basename(mdPath);
  const opts = { source, section };
  let doc;
  try {
    doc = parseDocument(text, opts);
  } catch (error) {
    return { code: 1, message: error.message };
  }
  if (doc.slots.length === 0) return { code: 1, message: (section ? "章节“" + doc.sectionHeading + "”里" : "这份 md 里") + "没找到“我的想法：”，没法写回。" };
  const paste = "下一步：请使用者把页面上复制好的内容粘贴到对话里（页面里“没收到文件？”展开后也能全选复制），AI 存成文件后用 --from <文件> 或 --stdin 再运行 import（" + (section ? "仍然带上 --section “" + section + "”" : "参数和 render 时一致") + "）。";
  let json;
  let fromName;
  let tidyFrom = null;
  if (useStdin || from) {
    let raw;
    try {
      raw = useStdin ? stdin() : readText(resolve(cwd, msysToWindows(from, platform)));
    } catch (error) {
      return { code: 1, message: "读不到填写内容：" + error.message };
    }
    if (Buffer.byteLength(raw) > MAX_JSON_BYTES) return { code: 3, message: "内容太大，不像问卷的填写内容。" };
    try {
      json = JSON.parse(raw.replace(/^\ufeff/, ""));
    } catch (error) {
      return { code: 3, message: "填写内容不是合法的 JSON（可能复制不完整）：" + error.message + "。" + paste };
    }
    const problem = validateAnswers(json);
    if (problem) return { code: 3, message: "填写内容的结构不对：" + problem + "。" + paste };
    if (json.questionnaireId !== doc.id) return { code: 1, message: "填写内容对应的问卷标识（" + json.questionnaireId + "）和当前问卷（" + doc.id + "）不一致：" + describeMismatch(json, doc) + "。" };
    fromName = useStdin ? "标准输入" : basename(from);
  } else {
    const dirs = downloads ? [resolve(cwd, msysToWindows(downloads, platform))] : downloadDirs({ platform, env, home: home ?? os.homedir(), regDownloads });
    const found = findAnswerFile(dirs, doc.id);
    if (!found.ok) {
      let why;
      if (found.reason === "dir") why = found.message;
      else if (found.matched === 0) why = "找过的下载位置（" + dirs.join("、") + "）里都没有 questionnaire-answers-*.json。浏览器可能存到了别处：先问使用者浏览器把文件存在哪个文件夹（浏览器的下载列表里点“在文件夹中显示”就能看到），再加 --downloads <那个文件夹> 运行 import";
      else why = "下载目录里有 " + found.matched + " 个 questionnaire-answers-*.json，但没有一个能用（内容损坏 " + found.broken + " 个，问卷标识不符 " + found.wrongId + " 个" + (found.wrongFrom.length ? "（来自 " + found.wrongFrom.join("、") + "）" : "") + "；当前问卷是 " + nameOf(source, section) + "，标识 " + doc.id + "）";
      return { code: 1, message: "没找到可用的填写文件：" + why + "。" + paste };
    }
    json = found.json;
    fromName = found.name;
    tidyFrom = dirs;
  }
  // 写回成功（或本来就一样）之后才收拾下载目录（找过的每个位置都收拾）；失败时文件留着，方便再试
  const tidy = () => {
    if (!tidyFrom) return "";
    const sum = { moved: 0, failed: 0, dest: join(root, "local", "questionnaire-answers") };
    for (const d of tidyFrom) {
      const t = tidyDownloads(d, { id: doc.id, project: projectKey(root), source, section, root });
      sum.moved += t.moved;
      sum.failed += t.failed;
    }
    return tidyNote(sum, root);
  };
  let result;
  try {
    result = applyAnswers(text, json, opts);
  } catch (error) {
    return { code: 3, message: "不能写回：" + error.message };
  }
  const needs = result.empty.length > 0 ? "没有推荐也没写的有 " + result.empty.length + " 处（第 " + result.empty.join("、") + " 处），需要你来定。" : "";
  if (result.changed.length === 0 && !result.extraChanged) return { code: 0, message: "填写内容和 md 里已有的一样，没有改动。" + needs + tidy() };
  const backup = join(root, "local", source + ".bak");
  try {
    mkdirSync(dirname(backup), { recursive: true });
    copyFileSync(mdPath, backup);
  } catch (error) {
    return { code: 3, message: "备份失败，没有写回：" + error.message };
  }
  const check = (newText) => {
    const again = parseDocument(newText, opts);
    if (again.id !== doc.id) return "写回后问卷标识变了";
    const want = new Map(json.answers.map((a) => [a.id, norm(a.answer)]));
    for (const s of again.slots) {
      let w = want.get(s.id);
      if (w === undefined) continue;
      if (isEmptyAnswer(w)) {
        if (!s.rec) continue;
        w = recAnswer(s.rec);
      }
      if (s.existing !== w) return "写回后第 " + s.id + " 处读回来对不上";
    }
    if (result.extraChanged && (!again.extra || again.extra.existing !== norm(json.extra))) return "写回后补充想法读回来对不上";
    return null;
  };
  const bad = check(result.text);
  if (bad) return { code: 3, message: "不写回：" + bad + "（md 没有改动）。" };
  try {
    writeFileSync(mdPath, result.text, "utf8");
    const problem = check(readText(mdPath));
    if (problem) {
      copyFileSync(backup, mdPath);
      return { code: 3, message: "写回后核对不过（" + problem + "），已从备份还原。" };
    }
  } catch (error) {
    try {
      copyFileSync(backup, mdPath);
    } catch {
      // 还原也失败，下面的说明里带上备份位置
    }
    return { code: 3, message: "写回失败：" + error.message + "；备份在 " + relOrAbs(root, backup) };
  }
  return {
    code: 0,
    message: "已写回 " + relOrAbs(root, mdPath) + "：改了 " + result.changed.length + " 处" + (result.recommended.length ? "（其中 " + result.recommended.length + " 处留空，已写成“按推荐（…）”）" : "") + "，" + result.empty.length + " 处没有推荐也没写、保持原样" + (result.extraChanged ? "；补充想法写进了末尾的“" + EXTRA_TITLE + "”一节" : "") + "；备份在 " + relOrAbs(root, backup) + "；填写内容取自 " + fromName + "。" + needs + tidy(),
  };
}

const USAGE = [
  "用法：",
  "  node .ai/bin/questionnaire-html.mjs render [docs/questionnaire.md] [--section \"<标题关键词>\"] [--title \"<页面标题>\"] [--out local/<源文件名>.html] [--open]",
  "  node .ai/bin/questionnaire-html.mjs import [docs/questionnaire.md] [--section \"<标题关键词>\"] [--from <文件> | --stdin] [--downloads <目录>]",
].join("\n");

export function parseArgs(argv) {
  const [sub, ...rest] = argv;
  const opts = { sub, positional: [], open: false, useStdin: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--open") opts.open = true;
    else if (a === "--stdin") opts.useStdin = true;
    else if (a === "--out" || a === "--from" || a === "--downloads" || a === "--section" || a === "--title") {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) return { error: a + " 后面要跟一个值" };
      opts[a.slice(2)] = v;
    } else if (a.startsWith("--")) return { error: "不认识的参数：" + a };
    else opts.positional.push(a);
  }
  if (sub !== "render" && sub !== "import") return { error: "子命令只有 render 和 import" };
  if (opts.positional.length > 1) return { error: "最多给一个 md 路径" };
  if (sub === "render" && (opts.from || opts.useStdin || opts.downloads)) return { error: "render 不接受 --from、--stdin、--downloads" };
  if (sub === "import" && (opts.out || opts.open || opts.title)) return { error: "import 不接受 --out、--open、--title" };
  if (opts.from && opts.useStdin) return { error: "--from 和 --stdin 只能给一个" };
  return opts;
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    console.error(opts.error + "\n" + USAGE);
    process.exit(2);
  }
  const md = opts.positional[0];
  const r = opts.sub === "render"
    ? runRender(md, { root, out: opts.out, open: opts.open, section: opts.section, title: opts.title })
    : runImport(md, { root, from: opts.from, useStdin: opts.useStdin, section: opts.section, downloads: opts.downloads });
  (r.code === 0 ? console.log : console.error)(r.message);
  if (r.code === 3 && r.file) console.log("请自己打开，完整路径：" + r.file);
  process.exit(r.code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
