// 锁定验收资产脚本的公用函数（M4B 1.12 起）：Markdown 表格解析、标题查找、路径安全。
// 只用 Node 标准库。导入本文件没有副作用。
// 约定：行号一律从 1 起；表格单元格只去掉 Markdown 排版用的外侧空白；代码围栏（以三个反引号开头的行之间）里的内容不算标题也不算表格。
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

const SEPARATOR = /^\s*\|(\s*:?-{3,}:?\s*\|)+\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*$/;

function isFence(line) {
  return line.trimStart().startsWith("```");
}

// 标题行：`#` 数决定层级，文本去掉前后的 `#` 与空白。不在围栏里才算。
function headingOf(line) {
  const m = HEADING.exec(line);
  if (!m) return null;
  return { level: m[1].length, title: m[2].replace(/\s+#+\s*$/, "").trim() };
}

// 单元格切分：去掉首尾 `|`，按未被反斜线转义的 `|` 切开，`\|` 还原为 `|`，每格 trim。
export function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (c === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += c;
    }
  }
  cells.push(cur.trim());
  return cells;
}

// 所有标题（不含围栏内的），[{ line, level, title }]。
export function listHeadings(text) {
  const lines = String(text).split("\n");
  const out = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (isFence(lines[i])) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const h = headingOf(lines[i]);
    if (h) out.push({ line: i + 1, ...h });
  }
  return out;
}

// → [{ headingPath, headerLine, header: [..], rows: [{ line, cells: [..] }] }]
export function parseMarkdownTables(text) {
  const lines = String(text).split("\n");
  const tables = [];
  const stack = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isFence(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const h = headingOf(line);
    if (h) {
      while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
      stack.push(h);
      continue;
    }
    if (line.trimStart().startsWith("|") && i + 1 < lines.length && SEPARATOR.test(lines[i + 1])) {
      const table = { headingPath: stack.map((s) => s.title), headerLine: i + 1, header: splitRow(line), rows: [] };
      let j = i + 2;
      while (j < lines.length && lines[j].trimStart().startsWith("|")) {
        table.rows.push({ line: j + 1, cells: splitRow(lines[j]) });
        j++;
      }
      tables.push(table);
      i = j - 1;
    }
  }
  return tables;
}

// 第一个标题文本匹配 pattern（正则）的小节：{ start, end, level, title } | null。
// start 是标题行号，end 是下一个同级或更高级标题的前一行（没有就是最后一行）。
export function sectionByHeading(text, pattern) {
  const lines = String(text).split("\n");
  const heads = listHeadings(text);
  const idx = heads.findIndex((h) => pattern.test(h.title));
  if (idx < 0) return null;
  const h = heads[idx];
  const next = heads.slice(idx + 1).find((x) => x.level <= h.level);
  return { start: h.line, end: next ? next.line - 1 : lines.length, level: h.level, title: h.title };
}

// 相对路径检查：空、绝对路径、含反斜线、含 `..` 段都拒绝。
export function safeRelPath(p) {
  const bad = () => new Error("bad path: " + p);
  if (typeof p !== "string" || p === "" || p.includes("\0")) throw bad();
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) throw bad();
  if (p.includes("\\")) throw bad();
  if (p.split("/").includes("..")) throw bad();
  return p;
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function inside(root, p) {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// 写文件前用：返回目标的绝对路径。已存在的最近一级目录的真实路径必须仍在 root 的真实路径之内；目标本身存在时不能是符号链接。
export function safeWriteTarget(rel, root = process.cwd()) {
  safeRelPath(rel);
  const bad = () => new Error("bad path: " + rel);
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    throw bad();
  }
  const abs = resolve(root, rel);
  if (!inside(resolve(root), abs)) throw bad();
  const own = lstatOrNull(abs);
  if (own?.isSymbolicLink()) throw bad();
  let probe = abs;
  while (!lstatOrNull(probe)) {
    const up = dirname(probe);
    if (up === probe) throw bad();
    probe = up;
  }
  let real;
  try {
    real = realpathSync(probe);
  } catch {
    throw bad();
  }
  if (!inside(realRoot, real)) throw bad();
  return abs;
}

// ---- M4B 2.12：分词与用例切分（启发式，不声称与 JavaScript 语义等价，只用来比较同一份 spec 的两个版本）----

// 用例编号：板块 ID:短名（小写英文、数字、短横线）。
export const CASE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*:[a-z0-9]+(?:-[a-z0-9]+)*$/;

const REGEX_AFTER_PUNCT = new Set("(,=:[!&|?{};+-*%<>~^".split(""));
const REGEX_AFTER_ID = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await"]);
const MODIFIERS = ["skip", "only", "fixme", "fail", "slow"];

// → [{ type: "id"|"num"|"str"|"tpl"|"regex"|"punct", value, line, hasExpr? }]；未闭合的字符串、模板、块注释、正则抛 SyntaxError("unterminated <kind> at line <n>")。
export function tokenize(src) {
  const s = String(src);
  const out = [];
  let i = 0;
  let line = 1;
  const fail = (kind, at) => {
    throw new SyntaxError(`unterminated ${kind} at line ${at}`);
  };
  // 跳过模板里 ${ … } 的内容（花括号计数；里面的字符串、模板、注释按各自规则跳过）。i 指向 `${` 之后。
  const skipExpr = (startLine) => {
    let depth = 1;
    while (i < s.length) {
      const c = s[i];
      if (c === "\n") {
        line++;
        i++;
      } else if (c === "{") {
        depth++;
        i++;
      } else if (c === "}") {
        depth--;
        i++;
        if (depth === 0) return;
      } else if (c === '"' || c === "'") {
        i++;
        while (i < s.length && s[i] !== c) {
          if (s[i] === "\\") i++;
          if (s[i] === "\n") fail("string", line);
          i++;
        }
        if (i >= s.length) fail("string", line);
        i++;
      } else if (c === "`") {
        i++;
        skipTemplate(line);
      } else {
        i++;
      }
    }
    fail("template", startLine);
  };
  // 读模板正文到收尾的反引号（i 指向开头反引号之后）。返回 { value, hasExpr }。
  const skipTemplate = (startLine) => {
    const from = i;
    let hasExpr = false;
    while (i < s.length) {
      const c = s[i];
      if (c === "\\") {
        if (s[i + 1] === "\n") line++;
        i += 2;
      } else if (c === "`") {
        const value = s.slice(from, i);
        i++;
        return { value, hasExpr };
      } else if (c === "$" && s[i + 1] === "{") {
        hasExpr = true;
        i += 2;
        skipExpr(line);
      } else {
        if (c === "\n") line++;
        i++;
      }
    }
    return fail("template", startLine);
  };
  const prevSignificant = () => out[out.length - 1];
  const regexAllowed = () => {
    const p = prevSignificant();
    if (!p) return true;
    if (p.type === "punct") return REGEX_AFTER_PUNCT.has(p.value);
    if (p.type === "id") return REGEX_AFTER_ID.has(p.value);
    return false;
  };
  while (i < s.length) {
    const c = s[i];
    if (c === "\n") {
      line++;
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
    } else if (c === "/" && s[i + 1] === "*") {
      const startLine = line;
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) {
        if (s[i] === "\n") line++;
        i++;
      }
      if (i >= s.length) fail("comment", startLine);
      i += 2;
    } else if (c === '"' || c === "'") {
      const startLine = line;
      i++;
      const from = i;
      while (i < s.length && s[i] !== c) {
        if (s[i] === "\\") i++;
        if (s[i] === "\n" || i >= s.length) fail("string", startLine);
        i++;
      }
      if (i >= s.length) fail("string", startLine);
      out.push({ type: "str", value: s.slice(from, i), line: startLine });
      i++;
    } else if (c === "`") {
      const startLine = line;
      i++;
      const { value, hasExpr } = skipTemplate(startLine);
      out.push({ type: "tpl", value, line: startLine, ...(hasExpr ? { hasExpr: true } : {}) });
    } else if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][\w$]*/.exec(s.slice(i, i + 200));
      out.push({ type: "id", value: m[0], line });
      i += m[0].length;
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(s[i + 1] ?? ""))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][+-]?\d+)?n?)/.exec(s.slice(i, i + 100)) ?? [c];
      out.push({ type: "num", value: m[0], line });
      i += m[0].length;
    } else if (c === "/" && regexAllowed()) {
      const startLine = line;
      let j = i + 1;
      let inClass = false;
      while (j < s.length) {
        const d = s[j];
        if (d === "\n") fail("regex", startLine);
        if (d === "\\") j += 2;
        else if (d === "[") {
          inClass = true;
          j++;
        } else if (d === "]") {
          inClass = false;
          j++;
        } else if (d === "/" && !inClass) break;
        else j++;
      }
      if (j >= s.length) fail("regex", startLine);
      j++;
      while (j < s.length && /[a-z]/.test(s[j])) j++;
      out.push({ type: "regex", value: s.slice(i, j), line: startLine });
      i = j;
    } else {
      out.push({ type: "punct", value: c, line });
      i++;
    }
  }
  return out;
}

const isP = (t, v) => t?.type === "punct" && t.value === v;

// 与第 open 个记号（一个 `(`）配对的 `)` 的下标；找不到返回 -1。
export function matchParen(tokens, open) {
  let depth = 0;
  for (let k = open; k < tokens.length; k++) {
    if (isP(tokens[k], "(")) depth++;
    else if (isP(tokens[k], ")")) {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

// → { blocks, modifierCalls, bad, deliveredCalls, tokens }
//   blocks：[{ title, id, line, startTok, endTok }]，id 是标题第一段（匹配 CASE_ID 时），否则 null
//   modifierCalls：[{ kind, via: "test"|"describe", line }]（含 test.describe.skip 等；slow 也记，是否报错由调用方定）
//   bad：[{ line, reason: "bad-title" }]；deliveredCalls：[{ moduleId, line, depth }]，depth 是括号与花括号的嵌套层数（0 = 文件顶层）
export function testBlocks(src) {
  const tokens = tokenize(src);
  const blocks = [];
  const modifierCalls = [];
  const bad = [];
  const deliveredCalls = [];
  const depthAt = new Array(tokens.length);
  let depth = 0;
  tokens.forEach((t, k) => {
    depthAt[k] = depth;
    if (t.type === "punct" && (t.value === "(" || t.value === "{")) depth++;
    else if (t.type === "punct" && (t.value === ")" || t.value === "}")) depth--;
  });
  const literalTitle = (k) => {
    const t = tokens[k];
    if (!t || !(t.type === "str" || (t.type === "tpl" && !t.hasExpr))) return null;
    const next = tokens[k + 1];
    if (!(isP(next, ",") || isP(next, ")"))) return null;
    return t.value;
  };
  const addBlock = (k, open, title) => {
    const end = matchParen(tokens, open);
    const first = title.split(/\s+/)[0] ?? "";
    blocks.push({ title, id: CASE_ID.test(first) ? first : null, line: tokens[k].line, startTok: k, endTok: end < 0 ? tokens.length - 1 : end });
  };
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.type !== "id") continue;
    if (t.value === "skipUnlessDelivered" && !isP(tokens[k - 1], ".") && isP(tokens[k + 1], "(") && tokens[k + 2]?.type === "str") {
      deliveredCalls.push({ moduleId: tokens[k + 2].value, line: t.line, depth: depthAt[k] });
      continue;
    }
    if (t.value !== "test" || isP(tokens[k - 1], ".")) continue;
    const a = tokens[k + 1];
    if (isP(a, "(")) {
      const title = literalTitle(k + 2);
      if (title === null) bad.push({ line: t.line, reason: "bad-title" });
      else addBlock(k, k + 1, title);
    } else if (isP(a, ".") && tokens[k + 2]?.type === "id") {
      const member = tokens[k + 2].value;
      if (MODIFIERS.includes(member) && isP(tokens[k + 3], "(")) {
        modifierCalls.push({ kind: member, via: "test", line: t.line });
        const title = literalTitle(k + 4);
        if (title !== null) addBlock(k, k + 3, title);
      } else if (member === "describe") {
        const b = tokens[k + 3];
        if (isP(b, ".") && MODIFIERS.includes(tokens[k + 4]?.value) && isP(tokens[k + 5], "(")) {
          modifierCalls.push({ kind: tokens[k + 4].value, via: "describe", line: t.line });
        }
      }
    }
  }
  return { blocks, modifierCalls, bad, deliveredCalls, tokens };
}

// ---- M4B 2.2：接线表（docs/wiring.md）与 Playwright JSON 报告的解析 ----

export const LINK_HEADER = ["编号", "提供者", "消费者", "消费者用例", "入口", "测试身份", "最小合成输入", "持久化结果", "拒绝或清理结果", "占位实现", "证明用例"];
export const SERVER_HEADER = ["编号", "类别", "服务端入口或授权", "调用身份与凭据来源", "允许时", "拒绝时", "清理后", "证明用例"];
export const SERVER_KINDS = ["夹具授权", "清理", "删除授权", "表读写"];

const sameHeader = (cells, want) => cells.length === want.length && cells.every((c, i) => c === want[i]);
const unwrapTicks = (v) => (v.length >= 2 && v.startsWith("`") && v.endsWith("`") ? v.slice(1, -1).trim() : v);
const splitList = (v) => unwrapTicks(v).split(/[、,，\s]+/).map((x) => unwrapTicks(x.trim())).filter(Boolean);

// → { links: [{ id, provider, consumers, consumerCases, entry, placeholder, proof, line, cells }],
//     server: [{ id, kind, proof, line, cells }], linkTable, serverTable, serverNA, errors: [{ code, subject, message }] }
export function parseWiring(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const out = { links: [], server: [], linkTable: false, serverTable: false, serverNA: false, errors: [] };
  for (const table of parseMarkdownTables(src)) {
    if (sameHeader(table.header, LINK_HEADER)) {
      out.linkTable = true;
      for (const row of table.rows) {
        const c = LINK_HEADER.map((_, i) => unwrapTicks(row.cells[i] ?? ""));
        out.links.push({
          id: c[0], provider: c[1], consumers: splitList(row.cells[2] ?? ""), consumerCases: splitList(row.cells[3] ?? ""),
          entry: c[4], placeholder: c[9], proof: splitList(row.cells[10] ?? ""), line: row.line, cells: c,
        });
      }
    } else if (sameHeader(table.header, SERVER_HEADER)) {
      out.serverTable = true;
      for (const row of table.rows) {
        const c = SERVER_HEADER.map((_, i) => unwrapTicks(row.cells[i] ?? ""));
        out.server.push({ id: c[0], kind: c[1], proof: splitList(row.cells[7] ?? ""), line: row.line, cells: c });
      }
    }
  }
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*服务端契约：不适用（(.*)）\s*$/.exec(lines[i]);
    if (!m) continue;
    if ([...m[1].trim()].length >= 4) out.serverNA = true;
    else out.errors.push({ code: "wiring-table", subject: "服务端契约", message: "第 " + (i + 1) + ' 行："不适用"的理由太短（至少 4 个字）' });
  }
  return out;
}

// Playwright JSON 报告 → Map<"<编号>@<项目>", [{ status, last, error }]>（数组长度大于 1 表示重复）。
// 规格标题按空白切开的第一段是编号；status 是 tests[].status（expected、unexpected、flaky、skipped），last 是最后一次 results[].status。
export function parseReport(json) {
  const out = new Map();
  const strip = (s) => String(s ?? "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  const visit = (suite) => {
    for (const spec of suite?.specs ?? []) {
      const id = String(spec.title ?? "").trim().split(/\s+/)[0] ?? "";
      for (const t of spec.tests ?? []) {
        const results = Array.isArray(t.results) ? t.results : [];
        const last = results.length ? results[results.length - 1] : null;
        const messages = [];
        if (last?.error?.message) messages.push(last.error.message);
        for (const e of last?.errors ?? []) if (e?.message) messages.push(e.message);
        const key = id + "@" + String(t.projectName ?? "");
        const list = out.get(key) ?? [];
        list.push({ status: String(t.status ?? ""), last: last ? String(last.status ?? "") : null, error: strip(messages.join("\n")) });
        out.set(key, list);
      }
    }
    for (const child of suite?.suites ?? []) visit(child);
  };
  for (const s of json?.suites ?? []) visit(s);
  return out;
}
