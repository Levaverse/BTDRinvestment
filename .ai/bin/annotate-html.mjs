// 批注页：把一份 md（默认 README.md）大致照 GitHub 上的样子显示在浏览器里，你在想改的地方写批注，AI 照着改。只用 Node 标准库，不联网，不执行 md 里的任何内容。
//   node .ai/bin/annotate-html.mjs render [README.md] [--title "<页面标题>"] [--out local/annotate/<源文件名>.html] [--open]
//   node .ai/bin/annotate-html.mjs import [README.md] [--from <文件> | --stdin] [--downloads <目录>]
// 正本永远是 md：页面只用来看和写批注；import 只把批注读出来交给 AI，md 一个字都不改，由 AI 照批注去改。
// 页面是自包含的一个 .html（内联样式和脚本，不引用外部脚本、字体），默认写到 local/annotate/（被 Git 忽略）；
//   md 里引用的本仓库图片（png、jpg、gif、webp，5 MB 以内）内嵌进页面，网上的图只显示一个占位；只有 http(s)、mailto 链接能点，在新标签页打开。
// render：标题、段落、列表（每个顶层列表项单独一段）、引用、表格、代码块按原来的顺序显示；md 里的原始 HTML 只显示其中的文字和图片。
//   每段右边有"批注"按钮；选中一段文字，旁边也会冒出"批注"按钮，批注带上选中的原文。页面底部有"整体意见"框。
//   顶栏两个按钮："交批注"和"没问题"，点了都会下载一个 annotate-notes-<文档标识>-<时间>.json（下载不了就复制到剪贴板）。
//   写到一半的批注存在浏览器里（只认这一版页面），误刷新不会丢。
//   每次 render 在 local/annotate/ 留一份这一版的快照：和上一版（内容不同的那一版）比，改过或新加的段落左边标一条竖线，并说删掉了几段；
//   上一轮 import 过的批注（针对的正是上一版）列在页面顶上，方便核对每条有没有改到。
// import：取批注 JSON（--stdin 读标准输入；--from 读指定文件；都不给就去下载目录找最新的 annotate-notes-*.json，只认同一个项目、同一份 md 的；
//   下载目录的找法同 questionnaire-html.mjs），打印结论和每条批注（哪一节、第几行、引用的原文、写的意见），
//   把这份 JSON 存成 local/annotate/<源文件名>.notes.json（下次 render 列在页面顶上），再把下载目录里这份 md 的批注文件收进 local/annotate/notes/。
//   页面生成后 md 又改过的："交批注"照样读出（行号可能对不上，按引用的原文找）；"没问题"不算数（是对旧版点的），退出码 1。
// 退出码：0 成功（render 写好了页面；import 读到了结论）；1 找不到可用的东西（读不到 md、没有匹配的批注文件、"没问题"是对旧版点的）；
//         2 用法错误；3 内容有问题（批注 JSON 损坏或结构不对）或页面已生成但没能自动打开（会打印完整路径）。
// 为测试可注入：render / import 的 root、cwd、env、platform、openFileFn、stdin、home、regDownloads。导入本文件没有副作用。
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { msysToWindows, openFile, windowsDownloadsDir } from "./open-file.mjs";
import { CSS as BASE_CSS, downloadDirs, esc, jsonForScript, projectKey } from "./questionnaire-html.mjs";

export const SCHEMA = "annotate-notes/1";
export const NOTE_FILE_RE = /^annotate-notes-.*\.json$/i;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_NOTE_CHARS = 20000;
const MAX_NOTES = 500;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

const hash = (s, n) => createHash("sha256").update(s).digest("hex").slice(0, n);
const normText = (s) => String(s).replace(/^\ufeff/, "").replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
const squash = (s) => String(s).replace(/\s+/g, " ").trim();
// 这一版的内容标识（换行写法不同算同一版）；文档标识只看项目和文件路径，改了内容也不变。
export const versionOf = (text) => hash(normText(text), 12);
export const docIdOf = (project, source) => hash(project + "\n" + source, 12);

// ---------------------------------------------------------------- 行内

const SAFE_HREF = /^(?:https?:\/\/|mailto:)/i;
// 地址里允许一层成对的括号（维基百科那类链接），和 GitHub 一样。
const IMG_RE = /!\[([^\]\n]*)\]\(\s*((?:[^()\s]|\([^()\s]*\))+)(?:\s+&quot;[^\n]*?&quot;)?\s*\)/g;
const LINK_RE = /\[([^\]\n]+)\]\(\s*((?:[^()\s]|\([^()\s]*\))+)(?:\s+&quot;[^\n]*?&quot;)?\s*\)/g;
const AUTO_RE = /&lt;((?:https?:\/\/|mailto:)[^\s<>]*?)&gt;/g;
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function emph(h) {
  return h
    .replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w])__([^_\n]+?)__(?![\w])/g, "$1<strong>$2</strong>")
    .replace(/(^|[^*\w])\*(?![\s*])([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/~~([^~\n]+?)~~/g, "<del>$1</del>");
}

function image(alt, src, ctx) {
  const remote = /^[a-z][a-z0-9+.-]*:/i.test(unesc(src)) || src.startsWith("//");
  const data = !remote && typeof ctx.image === "function" ? ctx.image(unesc(src)) : null;
  if (data) return '<img alt="' + alt + '" src="' + esc(data) + '">';
  return '<span class="img" title="' + src + '">图片：' + (alt || src) + (remote ? "（网上的图，这里不显示）" : "") + "</span>";
}

function link(textHtml, href) {
  if (SAFE_HREF.test(href)) return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + textHtml + "</a>";
  if (/^[a-z][a-z0-9+.-]*:/i.test(unesc(href))) return textHtml; // javascript: 之类只留文字
  return '<span class="lnk" title="' + href + '">' + textHtml + "</span>"; // 仓库里的相对链接：在这里点不开，只标出来
}

// 先整体转义，标签都是这里拼的：md 里写的 <script>、<a onclick> 之类只会当文字显示。
export function inline(s, ctx = {}) {
  return String(s).split(/(`[^`\n]+`)/).map((part) => {
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) return "<code>" + esc(part.slice(1, -1)) + "</code>";
    const tokens = [];
    const keep = (html) => "\u0000" + (tokens.push(html) - 1) + "\u0000";
    let h = esc(part);
    h = h.replace(IMG_RE, (m, alt, src) => keep(image(alt, src, ctx)));
    h = h.replace(LINK_RE, (m, text, href) => keep(link(emph(text), href)));
    h = h.replace(AUTO_RE, (m, href) => keep(link(href, href)));
    h = emph(h);
    for (let k = 0; k < 3 && h.includes("\u0000"); k++) h = h.replace(/\u0000(\d+)\u0000/g, (m, n) => tokens[Number(n)]);
    return h;
  }).join("");
}

// 段落里的几行：行尾两个空格或反斜杠是硬换行，其余换行按 GitHub 的显示当空白。
function inlineLines(lines, ctx) {
  return lines.map((l, k) => {
    const more = k < lines.length - 1;
    const hard = more && (/ {2,}$/.test(l) || /\\$/.test(l));
    return inline(l.trim().replace(/\\$/, ""), ctx) + (more ? (hard ? "<br>" : "\n") : "");
  }).join("");
}

const plain = (s) => squash(String(s)
  .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]+>/g, "").replace(/[`*_~]/g, ""));

// ---------------------------------------------------------------- 分段

const FENCE_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const HEAD_RE = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*$/;
const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])(?:\s+(.*)|\s*$)/;
const HR_RE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const QUOTE_RE = /^\s{0,3}>/;
const HTML_RE = /^\s{0,3}<\/?[a-zA-Z][\w-]*(?:\s|>|\/>|$)/;
const COMMENT_RE = /^\s{0,3}<!--/;
const SETEXT_RE = /^\s{0,3}(=+|-+)\s*$/;
const ALERTS = { NOTE: "注意", TIP: "提示", IMPORTANT: "重要", WARNING: "警告", CAUTION: "小心" };

const indentOf = (line) => /^\s*/.exec(line)[0].replace(/\t/g, "    ").length;

function isTableStart(lines, i) {
  const next = lines[i + 1];
  return lines[i].includes("|") && next !== undefined && TABLE_SEP_RE.test(next) && next.includes("-") &&
    (next.includes("|") || lines[i].trim().startsWith("|"));
}

function startsBlock(lines, i) {
  const t = lines[i];
  return FENCE_RE.test(t) || HEAD_RE.test(t) || HR_RE.test(t) || QUOTE_RE.test(t) || COMMENT_RE.test(t) || HTML_RE.test(t) ||
    isTableStart(lines, i) || (LIST_RE.test(t) && indentOf(t) < 4);
}

export function splitCells(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let k = 0; k < s.length; k++) {
    if (s[k] === "\\" && s[k + 1] === "|") {
      cur += "|";
      k++;
    } else if (s[k] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += s[k];
  }
  cells.push(cur.trim());
  return cells;
}

// 从 start 起的代码块：返回 { lines, next }。没有收尾的围栏就到文件末尾。
function readFence(lines, start) {
  const fm = FENCE_RE.exec(lines[start]);
  const mark = fm[2];
  const pad = fm[1].length;
  const close = new RegExp("^\\s*" + (mark[0] === "`" ? "`" : "~") + "{" + mark.length + ",}\\s*$");
  const buf = [];
  let i = start + 1;
  while (i < lines.length && !close.test(lines[i])) {
    buf.push(lines[i].replace(new RegExp("^ {0," + pad + "}"), ""));
    i++;
  }
  return { lines: buf, next: Math.min(i + 1, lines.length) };
}

// 一个列表：顶层项各自一段，下面的子项、续行、代码块跟着它。返回 { tops, next }。
function readList(lines, start) {
  const base = indentOf(lines[start]);
  const tops = [];
  let stack = [];
  let last = null;
  let top = null;
  let blank = false;
  let i = start;
  const textPart = (item) => item.parts[item.parts.length - 1];
  while (i < lines.length) {
    const t = lines[i];
    if (t.trim() === "") {
      blank = true;
      i++;
      continue;
    }
    const ind = indentOf(t);
    if (ind < base) break;
    const m = LIST_RE.exec(t);
    if (m && !HR_RE.test(t) && (ind <= base + 1 || last)) {
      const item = { indent: ind, ordered: /\d/.test(m[2]), num: parseInt(m[2], 10) || 1, parts: [{ kind: "text", lines: m[3] ? [m[3]] : [] }], children: [], from: i, to: i + 1 };
      if (ind <= base + 1) {
        if (tops.length > 0 && tops[0].ordered !== item.ordered) break; // 换了一种列表，另起一个
        tops.push(item);
        top = item;
        stack = [item];
      } else {
        while (stack.length > 1 && stack[stack.length - 1].indent >= ind) stack.pop();
        stack[stack.length - 1].children.push(item);
        stack.push(item);
      }
      last = item;
      top.to = i + 1;
      blank = false;
      i++;
      continue;
    }
    if (!last) break;
    if (FENCE_RE.test(t) && (ind > base || !blank)) {
      const f = readFence(lines, i);
      last.parts.push({ kind: "code", lines: f.lines });
      i = f.next;
      top.to = i;
      blank = false;
      continue;
    }
    if (ind >= base + 2 || (!blank && !startsBlock(lines, i))) {
      if (blank || textPart(last).kind === "code") last.parts.push({ kind: "text", lines: [t.trim()] });
      else textPart(last).lines.push(t.trim());
      top.to = i + 1;
      blank = false;
      i++;
      continue;
    }
    break;
  }
  return { tops, next: tops.length ? tops[tops.length - 1].to : start + 1 };
}

function taskBox(lines) {
  if (lines.length === 0) return lines;
  const m = /^\[( |x|X)\]\s+(.*)$/.exec(lines[0]);
  return m ? [(m[1] === " " ? "☐ " : "☑ ") + m[2], ...lines.slice(1)] : lines;
}

function itemInner(item, ctx) {
  let h = "";
  item.parts.forEach((p, k) => {
    if (p.kind === "code") h += "<pre><code>" + esc(p.lines.join("\n")) + "</code></pre>";
    else if (p.lines.length > 0) {
      const body = inlineLines(k === 0 ? taskBox(p.lines) : p.lines, ctx);
      h += k === 0 ? body : "<p>" + body + "</p>";
    }
  });
  if (item.children.length > 0) h += listHtml(item.children, ctx);
  return h;
}

function listHtml(items, ctx) {
  let h = "";
  let k = 0;
  while (k < items.length) {
    const ordered = items[k].ordered;
    const start = items[k].num;
    let inner = "";
    while (k < items.length && items[k].ordered === ordered) inner += "<li>" + itemInner(items[k++], ctx) + "</li>";
    h += ordered ? "<ol" + (start !== 1 ? ' start="' + start + '"' : "") + ">" + inner + "</ol>" : "<ul>" + inner + "</ul>";
  }
  return h;
}

// 原始 HTML：只取文字和图片，别的标签都去掉。
function htmlText(src, ctx) {
  const tokens = [];
  const keep = (html) => "\u0000" + (tokens.push(html) - 1) + "\u0000";
  const attr = (tag, name) => {
    const m = new RegExp("\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i").exec(tag);
    return m ? (m[1] ?? m[2] ?? m[3]) : "";
  };
  let s = src.replace(/<!--[\s\S]*?-->/g, "").replace(/<img\b[^>]*>/gi, (tag) => keep(image(esc(attr(tag, "alt")), esc(attr(tag, "src")), ctx)));
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, " ");
  s = unesc(s.replace(/&nbsp;/g, " "));
  const text = esc(s.split("\n").map(squash).filter(Boolean).join("\n")).replace(/\n/g, "<br>");
  const out = text.replace(/\u0000(\d+)\u0000/g, (m, n) => tokens[Number(n)]);
  return out.trim() === "" ? '<p class="raw-note">（一段 HTML，这里不显示）</p>' : '<p class="raw">' + out + "</p>";
}

// 把整份 md 分成一段一段：{ title, blocks: [{ n, kind, from, to, heading, html, key, ex }] }。
// from 是第一行的下标（从 0 数），to 是最后一行的下一行；heading 是这一段所在那一节的标题（标题自己就是它本身）；
// key 用来和上一版比（去掉空白差别和有序列表的序号）；ex 是开头几十个字，给 import 说"那一段"用。
export function parseBlocks(text, ctx = {}) {
  const lines = normText(text).split("\n");
  const blocks = [];
  let heading = "";
  let title = "";
  const push = (kind, from, to, html, extra = {}) => {
    const src = lines.slice(from, to).join("\n");
    const key = squash(src.replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+/, ""));
    blocks.push({ n: blocks.length + 1, kind, from, to, heading, html, key, ex: plain(src.replace(/^\s*(?:#{1,6}|[-*+>]|\d{1,9}[.)])\s+/, "")).slice(0, 60), ...extra });
  };
  let i = 0;
  while (i < lines.length) {
    const t = lines[i];
    if (t.trim() === "") {
      i++;
      continue;
    }
    if (COMMENT_RE.test(t)) {
      let j = i;
      while (j < lines.length && !lines[j].includes("-->")) j++;
      i = j + 1;
      continue;
    }
    if (FENCE_RE.test(t) && indentOf(t) < 4) {
      const f = readFence(lines, i);
      push("code", i, f.next, "<pre><code>" + esc(f.lines.join("\n")) + "</code></pre>");
      i = f.next;
      continue;
    }
    const hm = HEAD_RE.exec(t);
    if (hm) {
      const level = hm[1].length;
      const body = (hm[2] ?? "").replace(/\s+#+$/, "").replace(/^#+$/, "");
      heading = plain(body);
      if (level === 1 && !title) title = heading;
      push("heading", i, i + 1, "<h" + level + ">" + inline(body, ctx) + "</h" + level + ">");
      i++;
      continue;
    }
    if (HR_RE.test(t)) {
      push("hr", i, i + 1, "<hr>");
      i++;
      continue;
    }
    if (isTableStart(lines, i)) {
      const head = splitCells(t);
      let end = i + 2;
      while (end < lines.length && lines[end].trim() !== "" && lines[end].includes("|")) end++;
      const rows = lines.slice(i + 2, end).map(splitCells);
      const width = Math.max(head.length, ...rows.map((r) => r.length));
      const cell = (tag, c) => "<" + tag + ">" + inline(c ?? "", ctx) + "</" + tag + ">";
      const html = '<div class="tw"><table><thead><tr>' + head.map((c) => cell("th", c)).join("") + "</tr></thead><tbody>" +
        rows.map((r) => "<tr>" + Array.from({ length: width }, (_, c) => cell("td", r[c])).join("") + "</tr>").join("") + "</tbody></table></div>";
      push("table", i, end, html);
      i = end;
      continue;
    }
    if (LIST_RE.test(t) && indentOf(t) < 4) {
      const r = readList(lines, i);
      r.tops.forEach((item, k) => {
        const num = r.tops[0].num + k;
        const open = item.ordered ? '<ol start="' + num + '">' : "<ul>";
        push("item", item.from, item.to, open + "<li>" + itemInner(item, ctx) + "</li>" + (item.ordered ? "</ol>" : "</ul>"), { lastItem: k === r.tops.length - 1 });
      });
      i = Math.max(r.next, i + 1);
      continue;
    }
    if (QUOTE_RE.test(t)) {
      const start = i;
      const buf = [];
      while (i < lines.length && lines[i].trim() !== "" && (QUOTE_RE.test(lines[i]) || (buf.length > 0 && !startsBlock(lines, i)))) {
        buf.push(lines[i].replace(/^\s{0,3}> ?/, ""));
        i++;
      }
      let label = "";
      const am = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(buf[0] ?? "");
      if (am) {
        label = ALERTS[am[1].toUpperCase()];
        buf.shift();
      }
      const groups = [[]];
      for (const l of buf) {
        if (l.trim() === "") groups.push([]);
        else groups[groups.length - 1].push(l);
      }
      const inner = groups.filter((g) => g.length > 0).map((g) => "<p>" + inlineLines(g, ctx) + "</p>").join("");
      push("quote", start, i, (label ? '<blockquote class="alert"><p class="alert-t">' + label + "</p>" : "<blockquote>") + inner + "</blockquote>");
      continue;
    }
    if (HTML_RE.test(t)) {
      const start = i;
      while (i < lines.length && lines[i].trim() !== "") i++;
      push("html", start, i, htmlText(lines.slice(start, i).join("\n"), ctx));
      continue;
    }
    const start = i;
    const buf = [];
    while (i < lines.length && lines[i].trim() !== "" && (i === start || (!startsBlock(lines, i) && !/^\s{0,3}=+\s*$/.test(lines[i])))) buf.push(lines[i++]);
    const se = i < lines.length && buf.length > 0 ? SETEXT_RE.exec(lines[i]) : null;
    if (se) {
      const level = se[1][0] === "=" ? 1 : 2;
      heading = plain(buf.join(" "));
      if (level === 1 && !title) title = heading;
      push("heading", start, i + 1, "<h" + level + ">" + inlineLines(buf, ctx) + "</h" + level + ">");
      i++;
      continue;
    }
    push("p", start, i, "<p>" + inlineLines(buf, ctx) + "</p>");
  }
  return { title, blocks };
}

// ---------------------------------------------------------------- 页面脚本

// 批注的增删改和导出；不碰页面，方便单独测试。
export function pageLogic(data) {
  const blocks = data.blocks;
  const byN = {};
  blocks.forEach((b) => {
    byN[b.n] = b;
  });
  const notes = [];
  let seq = 0;
  const clean = (s) => String(s == null ? "" : s).replace(/\r\n?/g, "\n").trim();
  const clipQuote = (s) => {
    const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    return t.length > 200 ? t.slice(0, 200) + "…" : t;
  };
  const stamp = (iso) => iso.replace(/[-:]/g, "").replace(/\.\d+/, "").replace("T", "-").replace("Z", "");
  const get = (id) => notes.find((x) => x.id === id) || null;
  return {
    blocks, notes, clipQuote, get,
    add(block, quote, note) {
      const t = clean(note);
      if (!t || !byN[block]) return null;
      const x = { id: ++seq, block, quote: clipQuote(quote), note: t };
      notes.push(x);
      return x;
    },
    update(id, note) {
      const x = get(id);
      if (!x) return null;
      const t = clean(note);
      if (!t) {
        notes.splice(notes.indexOf(x), 1);
        return null;
      }
      x.note = t;
      return x;
    },
    remove(id) {
      const x = get(id);
      if (x) notes.splice(notes.indexOf(x), 1);
      return x;
    },
    forBlock(block) {
      return notes.filter((x) => x.block === block);
    },
    count() {
      return notes.length;
    },
    restore(list) {
      if (!Array.isArray(list)) return 0;
      list.forEach((x) => {
        if (x && byN[x.block] && typeof x.note === "string" && clean(x.note)) notes.push({ id: ++seq, block: x.block, quote: clipQuote(x.quote), note: clean(x.note) });
      });
      return notes.length;
    },
    fileName(nowIso) {
      return "annotate-notes-" + data.docId + "-" + stamp(nowIso) + ".json";
    },
    // 点"没问题"时不带批注和整体意见：那是"不用改"的意思。
    buildExport(verdict, nowIso, overall) {
      const list = verdict === "ok" ? [] : notes.slice().sort((a, b) => a.block - b.block || a.id - b.id);
      return {
        schema: "annotate-notes/1",
        docId: data.docId,
        source: data.source || "",
        project: data.project || "",
        version: data.version || "",
        createdAt: nowIso,
        verdict,
        notes: list.map((x) => ({ block: x.block, heading: byN[x.block].heading || "", lines: [byN[x.block].from, byN[x.block].to], excerpt: byN[x.block].ex || "", quote: x.quote, note: x.note })),
        overall: verdict === "ok" ? "" : clean(overall),
      };
    },
  };
}

// 页面的界面部分：只用 doc / win 两个参数里的接口，方便用替身测试。
export function pageBoot(pageLogic, doc, win) {
  const data = JSON.parse(doc.getElementById("a-data").textContent);
  const m = pageLogic(data);
  const $ = (id) => doc.getElementById(id);
  const KEY = "annotate-notes:" + data.docId + ":" + data.version;
  const h = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  let open = null;
  let pending = null;
  let warned = false;
  let timer = 0;
  let lastFile = "";
  let lastText = "";

  function store() {
    try {
      win.localStorage.setItem(KEY, JSON.stringify({ notes: m.notes, overall: $("overall").value }));
    } catch (e) {
      // 存不了就算了：这只是防误刷新
    }
  }
  function load() {
    try {
      const raw = win.localStorage ? win.localStorage.getItem(KEY) : null;
      if (!raw) return;
      const saved = JSON.parse(raw);
      m.restore(saved.notes);
      if (typeof saved.overall === "string" && saved.overall && !$("overall").value) $("overall").value = saved.overall;
    } catch (e) {
      // 存的东西坏了就当没有
    }
  }
  function card(x) {
    return '<div class="note">' + (x.quote ? '<div class="note-q">针对：「' + h(x.quote) + "」</div>" : "") + '<div class="note-t">' + h(x.note) + "</div>" +
      '<div class="note-a"><button type="button" data-act="edit" data-id="' + x.id + '">改</button><button type="button" data-act="del" data-id="' + x.id + '">删</button></div></div>';
  }
  function editor(quote, value) {
    return '<div class="editor">' + (quote ? '<div class="note-q">针对：「' + h(quote) + "」</div>" : "") +
      '<textarea id="ed-text" rows="3" aria-label="批注" placeholder="这里想怎么改？写下来就行">' + h(value) + "</textarea>" +
      '<div class="note-a"><button type="button" class="primary" data-act="save">保存</button><button type="button" data-act="cancel">取消</button></div></div>';
  }
  function draw(block) {
    const box = $("n-" + block);
    if (!box) return;
    let html = "";
    m.forBlock(block).forEach((x) => {
      html += open && open.id === x.id ? editor(x.quote, x.note) : card(x);
    });
    if (open && open.block === block && !open.id) html += editor(open.quote, "");
    box.innerHTML = html;
    if (open && open.block === block) {
      const ed = $("ed-text");
      if (ed && ed.focus) ed.focus();
    }
  }
  function refresh() {
    const n = m.count();
    $("status").textContent = n === 0 ? "还没写批注：哪里想改，点那一段右边的“批注”，或选中文字再点“批注”" : "已写 " + n + " 条批注，写完点“交批注”";
    $("btn-send").textContent = n > 0 ? "交批注（" + n + " 条）" : "交批注";
    $("bar").className = n > 0 ? "bar ready" : "bar";
    return n;
  }
  function say(text) {
    $("warn").textContent = text;
    $("warn").hidden = false;
  }
  function commit() {
    if (!open) return;
    const ed = $("ed-text");
    const text = ed ? ed.value : "";
    const was = open;
    open = null;
    if (was.id) m.update(was.id, text);
    else m.add(was.block, was.quote, text);
    draw(was.block);
    store();
    refresh();
  }
  function cancel() {
    if (!open) return;
    const b = open.block;
    open = null;
    draw(b);
  }
  function openEditor(block, quote, id) {
    if (open) commit();
    open = { block, quote: quote || "", id: id || 0 };
    $("warn").hidden = true;
    draw(block);
  }
  function hideSel() {
    pending = null;
    $("sel-btn").hidden = true;
  }
  // 选中了某一段里的文字：在选区下面放一个"批注"按钮
  function check() {
    const sel = win.getSelection ? win.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) return hideSel();
    const text = String(sel.toString() || "").trim();
    let node = sel.anchorNode;
    if (node && node.nodeType !== 1) node = node.parentElement || node.parentNode;
    const blk = node && node.closest ? node.closest(".blk") : null;
    if (!text || !blk || node.closest(".notes")) return hideSel();
    pending = { block: Number(blk.getAttribute("data-b")), quote: m.clipQuote(text) };
    const r = sel.getRangeAt(0).getBoundingClientRect();
    const btn = $("sel-btn");
    const width = (doc.documentElement && doc.documentElement.clientWidth) || 600;
    btn.style.top = Math.round(r.bottom + (win.scrollY || 0) + 6) + "px";
    btn.style.left = Math.round(Math.max(8, Math.min(r.left + (win.scrollX || 0), width - 96))) + "px";
    btn.hidden = false;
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
        $("result-json").select();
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
  function finish(verdict) {
    if (open) commit();
    const overall = $("overall").value;
    const n = m.count();
    if (verdict === "notes" && n === 0 && !overall.trim()) {
      say("还没写批注。哪里想改，点那一段右边的“批注”；看完觉得不用改，点“没问题”。");
      return Promise.resolve("empty");
    }
    if (verdict === "ok" && (n > 0 || overall.trim()) && !warned) {
      warned = true;
      say("你写了" + (n > 0 ? " " + n + " 条批注" : "整体意见") + "。要 AI 照着改，点“交批注”；确定不用改了，再点一次“没问题”（写的就不交了）。");
      return Promise.resolve("warned");
    }
    const now = new win.Date().toISOString();
    lastFile = m.fileName(now);
    lastText = JSON.stringify(m.buildExport(verdict, now, overall), null, 2);
    $("result-json").value = lastText;
    $("result").hidden = false;
    $("warn").hidden = true;
    const downloaded = download(lastFile, lastText);
    if (downloaded) {
      $("result-msg").textContent = "已下载 " + lastFile + "。请回到对话，告诉 AI“好了”，它会自己找到这份文件。";
      return Promise.resolve({ downloaded, copied: false, file: lastFile, verdict });
    }
    return copy(lastText).then((copied) => {
      $("result-msg").textContent = copied
        ? "没能自动下载，内容已经复制到剪贴板：回到对话粘贴发给 AI。也可以点下面的“再下载一次”。"
        : "没能自动下载。请点下面的“再下载一次”，或把下面框里的内容全选复制，发给 AI。";
      return { downloaded, copied, file: lastFile, verdict };
    });
  }

  doc.addEventListener("click", (e) => {
    const t = e.target && e.target.closest ? e.target.closest("[data-act]") : e.target;
    if (!t || !t.getAttribute) return;
    const act = t.getAttribute("data-act");
    const id = Number(t.getAttribute("data-id"));
    if (act === "add") openEditor(Number(t.getAttribute("data-b")), "");
    else if (act === "sel") {
      const p = pending;
      hideSel();
      if (p) openEditor(p.block, p.quote);
    } else if (act === "save") commit();
    else if (act === "cancel") cancel();
    else if (act === "edit") {
      const x = m.get(id);
      if (x) openEditor(x.block, x.quote, x.id);
    } else if (act === "del") {
      const x = m.remove(id);
      if (open && open.id === id) open = null;
      if (x) draw(x.block);
      store();
      refresh();
    } else if (act === "ok") finish("ok");
    else if (act === "send") finish("notes");
    else if (act === "again" && lastText) download(lastFile, lastText);
  });
  doc.addEventListener("keydown", (e) => {
    if (!e.target || e.target.id !== "ed-text") return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      if (e.preventDefault) e.preventDefault();
      commit();
    } else if (e.key === "Escape") cancel();
  });
  doc.addEventListener("input", (e) => {
    if (e.target && e.target.id === "overall") store();
  });
  doc.addEventListener("mousedown", (e) => {
    if (!e.target || e.target.id !== "sel-btn") hideSel();
  });
  doc.addEventListener("mouseup", () => {
    win.setTimeout(check, 0);
  });
  doc.addEventListener("selectionchange", () => {
    if (timer) win.clearTimeout(timer);
    timer = win.setTimeout(check, 300);
  });
  // 按下"批注"按钮时不让浏览器把选区清掉
  const keepSel = (e) => {
    if (e.preventDefault) e.preventDefault();
  };
  $("sel-btn").addEventListener("mousedown", keepSel);
  $("sel-btn").addEventListener("pointerdown", keepSel);

  load();
  m.blocks.forEach((b) => {
    if (m.forBlock(b.n).length > 0) draw(b.n);
  });
  refresh();
  return { model: m, refresh, finish, check, commit, openEditor };
}

const PAGE_SCRIPT = [
  '"use strict";',
  "const pageLogic = " + pageLogic.toString() + ";",
  "const pageBoot = " + pageBoot.toString() + ";",
  "pageBoot(pageLogic, document, window);",
].join("\n");

// ---------------------------------------------------------------- 渲染 HTML

// 在问卷页样式（questionnaire-html.mjs 的 CSS）上加批注页自己的部件。
const CSS = BASE_CSS + `
.bar-in{grid-template-columns:minmax(0,1fr) auto}
@media (min-width:768px){.bar-in{grid-template-columns:minmax(0,1fr) auto}.progress{white-space:normal}}
.btns{grid-column:2;grid-row:1;display:flex;gap:8px}
.blk{position:relative;margin:0 -12px;padding:2px 64px 2px 12px;border-radius:6px;transition:background-color .2s var(--ease)}
.blk:hover,.blk:focus-within{background:var(--fill)}
.blk.changed{box-shadow:inset 3px 0 0 var(--primary)}
.blk p,.blk blockquote{white-space:normal}
.blk>h1,.blk>h2,.blk>h3{margin-top:24px}
noscript+.blk>h1{margin-top:8px}
.blk.item>ul,.blk.item>ol{margin:0}
.blk.item.last>ul,.blk.item.last>ol{margin-bottom:16px}
.blk .add{position:absolute;top:2px;right:8px;height:24px;padding:0 8px;font-size:12px;line-height:22px;opacity:0}
.blk:hover .add,.blk:focus-within .add,.blk .add:focus-visible{opacity:1}
@media (hover:none){.blk .add{opacity:1}}
.notes:empty{display:none}
.note,.editor{margin:4px 0 12px;padding:8px 12px;border-radius:8px}
.note{background:var(--warn-bg);border:1px solid var(--warn-bd)}
.editor{background:var(--bg);border:1px solid var(--bd-focus);box-shadow:0 0 0 2px var(--focus)}
.note-q{margin:0 0 4px;color:var(--text2);font-size:13px;line-height:20px}
.note-t{white-space:pre-wrap}
.note-a{display:flex;gap:8px;margin-top:8px}
.note-a button{height:28px;padding:0 12px;font-size:13px}
button.sel{position:absolute;z-index:6;height:28px;padding:0 12px;font-size:13px;box-shadow:var(--shadow-pop)}
.prev{margin:0 0 24px}
.prev ol{margin:8px 16px 12px}
.prev .q{color:var(--text2)}
a{color:var(--link)}
a:hover{color:var(--link-hover)}
.lnk{color:var(--link);text-decoration:underline dotted}
img{max-width:100%;height:auto;vertical-align:middle}
.img{display:inline-block;margin:0 2px;padding:0 6px;border:1px dashed var(--border);border-radius:4px;color:var(--text2);font-size:13px;line-height:20px}
.raw{color:var(--text)}
.raw-note{color:var(--text2)}
.alert-t{margin:0 0 4px;font-weight:600}
del{color:var(--text2)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
@media (max-width:575.98px){
.blk{margin:0 -8px;padding:2px 8px}
.blk .add{position:static;display:inline-block;margin:0 0 8px;opacity:1}
.btns button{padding:0 12px}
}
@media print{
.add,.sel,.notes,.extra,.prev{display:none!important}
.blk.changed{box-shadow:none}
}
`;

function prevPanel(prev) {
  if (!prev) return "";
  const items = prev.notes.map((x) => "<li>" + (x.heading ? "<span class=\"q\">「" + esc(x.heading) + "」</span> " : "") +
    (x.quote ? "<span class=\"q\">针对“" + esc(x.quote) + "”：</span>" : "") + esc(x.note) + "</li>").join("");
  const overall = prev.overall && prev.overall.trim() ? "<p><strong>整体意见：</strong>" + esc(prev.overall.trim()) + "</p>" : "";
  return '<details class="prev" open><summary>上一轮你写的 ' + prev.notes.length + " 条批注" + (overall ? "和整体意见" : "") + "（对照着看有没有改到）</summary>" +
    (items ? "<ol>" + items + "</ol>" : "") + overall + "</details>";
}

// opts: { source, title, project, image, base（上一版的 md 文字，没有就不比）, prevNotes }。返回 { html, doc, changed, removed }。
export function buildPage(mdText, opts = {}) {
  const ctx = { image: opts.image };
  const doc = parseBlocks(mdText, ctx);
  const source = opts.source || "README.md";
  const project = opts.project || "";
  const version = versionOf(mdText);
  const docId = docIdOf(project, source);
  let changed = 0;
  let removed = 0;
  const compared = typeof opts.base === "string";
  if (compared) {
    const old = parseBlocks(opts.base).blocks.map((b) => b.key);
    const oldSet = new Set(old);
    const curSet = new Set(doc.blocks.map((b) => b.key));
    for (const b of doc.blocks) {
      b.changed = !oldSet.has(b.key);
      if (b.changed) changed++;
    }
    removed = old.filter((k) => !curSet.has(k)).length;
  }
  const data = { docId, source, project, version, blocks: doc.blocks.map((b) => ({ n: b.n, heading: b.heading, from: b.from + 1, to: b.to, ex: b.ex })) };
  const body = doc.blocks.map((b) => {
    const cls = "blk " + b.kind + (b.kind === "item" && b.lastItem ? " last" : "") + (b.changed ? " changed" : "");
    return '<div class="' + cls + '" data-b="' + b.n + '" id="b-' + b.n + '">' + (b.changed ? '<span class="sr">（这一版改过）</span>' : "") + b.html +
      '<button type="button" class="add" data-act="add" data-b="' + b.n + '" aria-label="批注这一段">批注</button><div class="notes" id="n-' + b.n + '"></div></div>';
  }).join("\n");
  const pageTitle = (opts.title ?? "").trim() || doc.title || source;
  const diff = !compared ? "" : changed === 0 && removed === 0 ? "和上一版比没有改动。" :
    "和上一版比，" + (changed ? "改过或新加了 " + changed + " 段（左边有一条蓝色竖线）" : "没有新加或改过的段落") + (removed ? "，删掉了 " + removed + " 段" : "") + "。";
  const intro = "这是 " + esc(source) + " 现在的样子，和放到 GitHub 上看到的大致一样。哪里想改，点那一段右边的“批注”写下来；也可以先选中一段文字，再点旁边冒出来的“批注”。" +
    "写完点上面的“交批注”；看完觉得不用改，点“没问题”。然后回到对话告诉 AI：好了。" + diff;
  const head = '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'\">" +
    "<title>" + esc(pageTitle) + "（批注页）</title><style>" + CSS + "</style>";
  const overallBox = '<div class="slot extra"><label for="overall"><strong>整体上还有什么想法？</strong></label>' +
    '<div class="extra-hint" id="h-overall">比如想加一节、想换个说法、哪里写多了；没有就空着。</div>' +
    '<textarea id="overall" rows="4" aria-describedby="h-overall" placeholder="想到什么写什么"></textarea></div>';
  const html = "<!DOCTYPE html>\n<html lang=\"zh-CN\"><head>" + head + "</head><body>\n" +
    '<div id="bar" class="bar"><div class="bar-in"><div class="progress" id="status" role="status">还没写批注：哪里想改，点那一段右边的“批注”，或选中文字再点“批注”</div>' +
    '<div class="btns"><button type="button" id="btn-ok" data-act="ok">没问题</button><button type="button" id="btn-send" class="primary" data-act="send">交批注</button></div></div></div>\n' +
    '<main><div class="howto">' + intro + "</div>\n" + prevPanel(opts.prevNotes) +
    "<noscript><p>要开启浏览器的 JavaScript 才能写批注。也可以直接在对话里告诉 AI 哪里要改。</p></noscript>\n" +
    body + "\n" + overallBox + "\n" +
    '<div id="warn" role="alert" hidden></div>\n' +
    '<div id="result" hidden><p id="result-msg" role="status"></p><details><summary>没收到文件？把这里的内容全选复制，发给 AI</summary><textarea id="result-json" readonly rows="8"></textarea></details>' +
    '<div class="actions"><button type="button" id="btn-again" data-act="again">再下载一次</button></div></div>\n' +
    '</main>\n<button type="button" id="sel-btn" class="primary sel" data-act="sel" hidden>批注</button>\n' +
    '<script type="application/json" id="a-data">' + jsonForScript(data) + "</script>\n<script>\n" + PAGE_SCRIPT + "\n</script>\n</body></html>\n";
  return { html, doc, changed, removed, docId, version };
}

export const renderHtml = (mdText, opts = {}) => buildPage(mdText, opts).html;

// ---------------------------------------------------------------- 批注文件

export function validateNotes(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return "不是一个 JSON 对象";
  if (json.schema !== SCHEMA) return "schema 不是 " + SCHEMA;
  for (const k of ["docId", "source", "version", "createdAt"]) if (typeof json[k] !== "string") return k + " 不是字符串";
  if (json.verdict !== "ok" && json.verdict !== "notes") return "verdict 只能是 ok 或 notes";
  if (!Array.isArray(json.notes) || json.notes.length > MAX_NOTES) return "notes 不是数组，或多于 " + MAX_NOTES + " 条";
  for (let k = 0; k < json.notes.length; k++) {
    const x = json.notes[k];
    const at = "第 " + (k + 1) + " 条批注";
    if (!x || typeof x !== "object" || Array.isArray(x)) return at + "不是对象";
    if (!Number.isInteger(x.block) || x.block < 1) return at + "的 block 不是正整数";
    if (typeof x.note !== "string" || x.note.trim() === "" || x.note.length > MAX_NOTE_CHARS) return at + "的 note 是空的或太长";
    for (const f of ["quote", "heading"]) if (typeof x[f] !== "string" || x[f].length > 1000) return at + "的 " + f + " 不对";
    if (x.excerpt !== undefined && (typeof x.excerpt !== "string" || x.excerpt.length > 1000)) return at + "的 excerpt 不对";
    if (!Array.isArray(x.lines) || x.lines.length !== 2 || !x.lines.every((v) => Number.isInteger(v) && v >= 0)) return at + "的 lines 不对";
  }
  if (typeof json.overall !== "string" || json.overall.length > MAX_NOTE_CHARS) return "overall 不对";
  if (json.verdict === "ok" && (json.notes.length > 0 || json.overall.trim() !== "")) return "点了“没问题”却带着批注";
  if (json.verdict === "notes" && json.notes.length === 0 && json.overall.trim() === "") return "交了批注却一条也没有";
  return null;
}

const indentMore = (s, pad) => String(s).trim().replace(/\n/g, "\n" + pad);

// import 打印给 AI 看的结论。
export function describeNotes(json, { label, stale = false }) {
  if (json.verdict === "ok") return "结论：没问题。使用者看过 " + label + " 现在这一版，说不用改。";
  const n = json.notes.length;
  const what = n > 0 ? n + " 条批注" + (json.overall.trim() ? "和整体意见" : "") : "整体意见";
  const out = ["结论：要改。使用者对 " + label + " 交了 " + what + "。" + (stale ? "页面生成之后 " + label + " 又改过，行号可能对不上，按引用的原文找。" : "")];
  json.notes.forEach((x, k) => {
    const [a, b] = x.lines;
    out.push((k + 1) + ". " + (x.heading ? "「" + x.heading + "」一节，" : "") + (a === b || b < a ? "第 " + a + " 行" : "第 " + a + "～" + b + " 行"));
    if (x.quote) out.push("   针对：" + x.quote);
    else if (x.excerpt) out.push("   那一段：" + x.excerpt);
    out.push("   批注：" + indentMore(x.note, "         "));
  });
  if (json.overall.trim()) out.push("整体意见：" + indentMore(json.overall, "          "));
  out.push("下一步（AI 做）：按这些意见改 " + label + "，改完重新运行 node .ai/bin/annotate-html.mjs render " + label + " --open，请使用者再看一遍；使用者点了“没问题”才算定稿。");
  return out.join("\n");
}

// 在下载目录里找最新的、属于这份 md 的批注文件。dir 可以是一个目录，也可以是几个目录。
export function findNoteFile(dir, docId) {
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
      if (!NOTE_FILE_RE.test(name)) continue;
      const file = join(d, name);
      try {
        const st = statSync(file);
        if (st.isFile() && st.size <= MAX_JSON_BYTES) files.push({ name, file, mtime: st.mtimeMs });
      } catch {
        // 读不到的文件跳过
      }
    }
  }
  if (dirs.length > 0 && unreadable.length === dirs.length) return { ok: false, reason: "dir", matched: 0, broken: 0, other: 0, message: "下载目录读不到：" + unreadable.join("；") };
  files.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1));
  let broken = 0;
  let other = 0;
  for (const f of files) {
    let json;
    try {
      json = JSON.parse(readFileSync(f.file, "utf8").replace(/^\ufeff/, ""));
    } catch {
      broken++;
      continue;
    }
    if (validateNotes(json) !== null) {
      broken++;
      continue;
    }
    if (json.docId !== docId) {
      other++;
      continue;
    }
    return { ok: true, file: f.file, name: f.name, json, matched: files.length, broken, other };
  }
  return { ok: false, reason: "none", matched: files.length, broken, other };
}

// 把下载目录里这份 md 的批注文件（文件名带它的文档标识）收进 local/annotate/notes/。挪不动的跳过。
export function tidyNotes(dir, { docId, root }) {
  const dest = join(root, "local", "annotate", "notes");
  const out = { moved: 0, failed: 0, dest };
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  const prefix = ("annotate-notes-" + docId + "-").toLowerCase();
  for (const name of names) {
    if (!NOTE_FILE_RE.test(name) || !name.toLowerCase().startsWith(prefix)) continue;
    const file = join(dir, name);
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

// ---------------------------------------------------------------- 子命令

function relOrAbs(root, file) {
  const rel = relative(root, file);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : file;
}

// md 在项目里就用相对路径（README.md、docs/x.md）当名字，不在就用文件名。
const labelOf = (root, file) => {
  const rel = relOrAbs(root, file);
  return rel === file ? basename(file) : rel;
};
const stemOf = (label) => label.replace(/\.[^./]*$/, "").replace(/[\\/:]/g, "__") || "doc";

// md 里引用的本仓库图片：读成 data: 地址内嵌（只认项目目录里、扩展名认得、不超过 5 MB 的普通文件）；其余返回 null。
// 相对路径先按 md 所在目录找，找不到再按项目根目录找（草稿放在 local/readme/ 时，图片路径照 README.md 在根目录时写）。
function imageResolver(root, baseDir) {
  const top = resolve(root);
  const load = (file) => {
    const rel = relative(top, file);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
    const type = IMAGE_TYPES[extname(file).toLowerCase()];
    if (!type) return null;
    try {
      const st = statSync(file);
      if (!st.isFile() || st.size > MAX_IMAGE_BYTES) return null;
      return "data:" + type + ";base64," + readFileSync(file).toString("base64");
    } catch {
      return null;
    }
  };
  return (src) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("//")) return null;
    let path = src.split(/[?#]/)[0];
    try {
      path = decodeURIComponent(path);
    } catch {
      // 不是合法的百分号编码就照原样
    }
    if (path.startsWith("/")) return load(resolve(top, "." + path));
    return load(resolve(baseDir, path)) ?? load(resolve(top, path));
  };
}

const readOr = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

// 返回 { code, message, file?, html? }。
export function runRender(mdArg, { root, cwd = process.cwd(), out, open = false, title = "", platform = process.platform, openFileFn = openFile, env = process.env } = {}) {
  const mdPath = resolve(cwd, msysToWindows(mdArg ?? "README.md", platform));
  const text = readOr(mdPath);
  if (text === null) return { code: 1, message: "读不到要批注的文件：" + mdPath };
  const source = labelOf(root, mdPath);
  const stem = stemOf(source);
  const dir = join(root, "local", "annotate");
  const lastFile = join(dir, stem + ".last.md");
  const prevFile = join(dir, stem + ".prev.md");
  const version = versionOf(text);
  // 比的是"上一个不同的版本"：同一版再 render 一次，竖线还在。
  const last = readOr(lastFile);
  let base = null;
  let rotate = false;
  if (last !== null) {
    if (versionOf(last) === version) base = readOr(prevFile);
    else {
      base = last;
      rotate = true;
    }
  }
  let prevNotes = null;
  const saved = readOr(join(dir, stem + ".notes.json"));
  if (saved !== null && base !== null) {
    try {
      const j = JSON.parse(saved);
      if (validateNotes(j) === null && j.verdict === "notes" && j.version === versionOf(base)) prevNotes = j;
    } catch {
      // 坏了就不列
    }
  }
  let page;
  try {
    page = buildPage(text, { source, title, project: projectKey(root), image: imageResolver(root, dirname(mdPath)), base, prevNotes });
  } catch (error) {
    return { code: 1, message: "做不出页面：" + error.message };
  }
  const outPath = resolve(out ? resolve(cwd, msysToWindows(out, platform)) : join(dir, stem + ".html"));
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, page.html, "utf8");
    mkdirSync(dir, { recursive: true });
    if (rotate) writeFileSync(prevFile, last, "utf8");
    writeFileSync(lastFile, text, "utf8");
  } catch (error) {
    return { code: 1, message: "写不出页面：" + error.message };
  }
  const message = "已生成批注页：" + relOrAbs(root, outPath) + "（" + page.doc.blocks.length + " 段" +
    (base !== null ? "；和上一版比改过或新加 " + page.changed + " 段、删掉 " + page.removed + " 段" : "") +
    (prevNotes ? "；页面顶上列着上一轮的 " + prevNotes.notes.length + " 条批注" : "") + "）";
  const result = { file: outPath, docId: page.docId, version };
  if (!open) return { code: 0, message, ...result };
  const r = openFileFn(outPath, { root, cwd, platform, env });
  if (r.code === 0) return { code: 0, message: message + "；" + r.message, ...result };
  return { code: 3, message: message + "；" + r.message, ...result };
}

export function runImport(mdArg, { root, cwd = process.cwd(), from, useStdin = false, downloads, platform = process.platform, env = process.env, home, stdin = () => readFileSync(0, "utf8"), regDownloads = env === process.env ? windowsDownloadsDir : () => "" } = {}) {
  const mdPath = resolve(cwd, msysToWindows(mdArg ?? "README.md", platform));
  const text = readOr(mdPath);
  if (text === null) return { code: 1, message: "读不到要批注的文件：" + mdPath };
  const source = labelOf(root, mdPath);
  const docId = docIdOf(projectKey(root), source);
  const paste = "下一步：请使用者把页面上“没收到文件？”展开后的内容全选复制，粘贴到对话里；AI 存成文件后用 --from <文件> 再运行 import。";
  let json;
  let fromName;
  let tidyFrom = null;
  if (useStdin || from) {
    let raw;
    try {
      raw = useStdin ? stdin() : readFileSync(resolve(cwd, msysToWindows(from, platform)), "utf8");
    } catch (error) {
      return { code: 1, message: "读不到批注内容：" + error.message };
    }
    if (Buffer.byteLength(raw) > MAX_JSON_BYTES) return { code: 3, message: "内容太大，不像批注页交的文件。" };
    try {
      json = JSON.parse(raw.replace(/^\ufeff/, ""));
    } catch (error) {
      return { code: 3, message: "批注内容不是合法的 JSON（可能复制不完整）：" + error.message + "。" + paste };
    }
    const problem = validateNotes(json);
    if (problem) return { code: 3, message: "批注内容的结构不对：" + problem + "。" + paste };
    if (json.docId !== docId) return { code: 1, message: "这份批注不是给这个项目的 " + source + " 的（它写的是 " + (json.source || "别的文件") + "）。" };
    fromName = useStdin ? "标准输入" : basename(from);
  } else {
    const dirs = downloads ? [resolve(cwd, msysToWindows(downloads, platform))] : downloadDirs({ platform, env, home: home ?? os.homedir(), regDownloads });
    const found = findNoteFile(dirs, docId);
    if (!found.ok) {
      let why;
      if (found.reason === "dir") why = found.message;
      else if (found.matched === 0) why = "找过的下载位置（" + dirs.join("、") + "）里都没有 annotate-notes-*.json。浏览器可能存到了别处：先问使用者浏览器把文件存在哪个文件夹（浏览器的下载列表里点“在文件夹中显示”就能看到），再加 --downloads <那个文件夹> 运行 import";
      else why = "下载目录里有 " + found.matched + " 个 annotate-notes-*.json，但没有一个是这个项目的 " + source + " 的（内容损坏 " + found.broken + " 个，别的文件或项目的 " + found.other + " 个）";
      return { code: 1, message: "没找到可用的批注文件：" + why + "。" + paste };
    }
    json = found.json;
    fromName = found.name;
    tidyFrom = dirs;
  }
  const tidy = () => {
    if (!tidyFrom) return "";
    let moved = 0;
    let failed = 0;
    for (const d of tidyFrom) {
      const t = tidyNotes(d, { docId, root });
      moved += t.moved;
      failed += t.failed;
    }
    return (moved ? "下载目录里这份文档的 " + moved + " 个批注文件已收进 local/annotate/notes/。" : "") + (failed ? "还有 " + failed + " 个没能挪走，留在下载目录里。" : "");
  };
  const stale = json.version !== versionOf(text);
  if (json.verdict === "ok" && stale) {
    return { code: 1, verdict: "stale", message: "结论：不算数。使用者点“没问题”的是旧版页面，之后 " + source + " 又改过。下一步：重新运行 node .ai/bin/annotate-html.mjs render " + source + " --open，请使用者看现在这一版。" + tidy() };
  }
  try {
    const dir = join(root, "local", "annotate");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, stemOf(source) + ".notes.json"), JSON.stringify(json, null, 2) + "\n", "utf8");
  } catch (error) {
    return { code: 3, message: "存不下批注记录：" + error.message };
  }
  return { code: 0, verdict: json.verdict, message: describeNotes(json, { label: source, stale }) + "\n批注取自 " + fromName + "。" + tidy() };
}

const USAGE = [
  "用法：",
  "  node .ai/bin/annotate-html.mjs render [README.md] [--title \"<页面标题>\"] [--out local/annotate/<源文件名>.html] [--open]",
  "  node .ai/bin/annotate-html.mjs import [README.md] [--from <文件> | --stdin] [--downloads <目录>]",
].join("\n");

export function parseArgs(argv) {
  const [sub, ...rest] = argv;
  const opts = { sub, positional: [], open: false, useStdin: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--open") opts.open = true;
    else if (a === "--stdin") opts.useStdin = true;
    else if (a === "--out" || a === "--from" || a === "--downloads" || a === "--title") {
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
    ? runRender(md, { root, out: opts.out, open: opts.open, title: opts.title })
    : runImport(md, { root, from: opts.from, useStdin: opts.useStdin, downloads: opts.downloads });
  (r.code === 0 ? console.log : console.error)(r.message);
  if (r.code === 3 && r.file) console.log("请自己打开，完整路径：" + r.file);
  process.exit(r.code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
