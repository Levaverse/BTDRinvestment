// annotate-html.mjs：把 README.md 这类 md 显示成批注页（大致照 GitHub 的样子），使用者写批注或点"没问题"，import 把结论读给 AI，md 不改。
// 夹具是虚构的（记账小工具的 README）。不真的打开浏览器：打开用注入的假 openFile；页面脚本放进 vm，用 DOM 替身跑；CLI 只测不带 --open 的情况。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  buildPage, describeNotes, docIdOf, findNoteFile, inline, pageLogic, parseArgs, parseBlocks, renderHtml, runImport, runRender, SCHEMA,
  splitCells, tidyNotes, validateNotes, versionOf,
} from "../../../.ai/bin/annotate-html.mjs";
import { projectKey } from "../../../.ai/bin/questionnaire-html.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const binDir = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", ".ai", "bin");
const dir = makeFixtureDir("annotate-html");
after(() => removeFixtureDir(dir));

const NOW = "2026-12-27T10:00:00.000Z";

const SAMPLE = `# 记账小工具

一个只给自己用的记账网页，
打开就能记一笔。

## 能做什么

- 记一笔：金额和分类
  - 日期默认今天
- 看本月花了多少
- [x] 导出表格

## 本地运行

1. 装依赖：
   \`\`\`
   pnpm install
   \`\`\`
2. 启动：\`pnpm dev\`

| 命令 | 做什么 |
|---|---|
| \`pnpm test\` | 跑测试 |

> [!TIP]
> 先复制 \`.env.example\` 成 \`.env.local\`。

<!-- 注释不显示 -->
<p align="center"><img src="logo.png" alt="标志"></p>

其他说明
---

看 [计划](docs/plan.md) 和 [官网](https://example.com)，别点 [这个](javascript:alert(1))。<script>x</script>

***
`;

const read = (f) => readFileSync(f, "utf8");
const pageScript = (html) => /<script>\n([\s\S]*?)\n<\/script>/.exec(html)[1];
const pageData = (html) => JSON.parse(/<script type="application\/json" id="a-data">([\s\S]*?)<\/script>/.exec(html)[1]);

function project(name, md = SAMPLE) {
  const root = join(dir, name);
  mkdirSync(join(root, ".ai", "bin"), { recursive: true });
  writeFileSync(join(root, "README.md"), md);
  mkdirSync(join(root, "Downloads"), { recursive: true });
  return root;
}

// 页面交出来的 JSON（用页面里同一段逻辑生成，和浏览器里点出来的一样）
function exportFor(html, verdict, notes = [], overall = "") {
  const m = pageLogic(pageData(html));
  for (const [block, quote, note] of notes) m.add(block, quote, note);
  return m.buildExport(verdict, NOW, overall);
}

describe("分段", () => {
  test("AN-01 标题、段落、顶层列表项各一段（子项、代码块跟着它）、表格、提示框、原始 HTML、setext 标题、分隔线；注释不显示；行号和所在小节都对", () => {
    const d = parseBlocks(SAMPLE);
    assert.equal(d.title, "记账小工具");
    assert.deepEqual(d.blocks.map((b) => b.kind), ["heading", "p", "heading", "item", "item", "item", "heading", "item", "item", "table", "quote", "html", "heading", "p", "hr"]);
    assert.deepEqual(d.blocks.map((b) => [b.from, b.to]), [[0, 1], [2, 4], [5, 6], [7, 9], [9, 10], [10, 11], [12, 13], [14, 18], [18, 19], [20, 23], [24, 26], [28, 29], [30, 32], [33, 34], [35, 36]]);
    assert.equal(d.blocks[3].heading, "能做什么");
    assert.equal(d.blocks[9].heading, "本地运行");
    assert.equal(d.blocks[12].heading, "其他说明");
    assert.match(d.blocks[3].html, /^<ul><li>记一笔：金额和分类<ul><li>日期默认今天<\/li><\/ul><\/li><\/ul>$/);
    assert.match(d.blocks[5].html, /☑ 导出表格/);
    assert.match(d.blocks[7].html, /^<ol start="1"><li>装依赖：<pre><code>pnpm install<\/code><\/pre><\/li><\/ol>$/);
    assert.match(d.blocks[8].html, /^<ol start="2">/);
    assert.match(d.blocks[10].html, /class="alert"><p class="alert-t">提示<\/p>/);
    assert.match(d.blocks[11].html, /图片：标志/);
    assert.equal(d.blocks[12].html, "<h2>其他说明</h2>");
    assert.ok(!d.blocks.some((b) => b.html.includes("注释不显示")));
    assert.equal(d.blocks[1].ex, "一个只给自己用的记账网页， 打开就能记一笔。");
  });

  test("AN-02 行内：先转义；只有 http(s)、mailto 能点，新标签页打开；相对链接只标出来；javascript: 只留文字；图片按能不能读内嵌或占位；徽章链接套图片", () => {
    const img = (s) => (s === "a.png" ? "data:image/png;base64,AA==" : null);
    const h = inline("<script>x</script> [官网](https://example.com/a?b=1&c=2) [计划](docs/plan.md) [坏](javascript:alert(1)) [维基](https://w.org/A_(B)) ![图](a.png) ![远](https://x/y.png) [![CI](https://x/b.svg)](https://x/ci) **粗** *斜* ~~删~~ `<b>`", { image: img });
    assert.ok(h.startsWith("&lt;script&gt;x&lt;/script&gt; "));
    assert.ok(h.includes('<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">官网</a>'));
    assert.ok(h.includes('<span class="lnk" title="docs/plan.md">计划</span>'));
    assert.ok(h.includes(" 坏 ") && !h.includes("javascript"));
    assert.ok(h.includes('href="https://w.org/A_(B)"'));
    assert.ok(h.includes('<img alt="图" src="data:image/png;base64,AA==">'));
    assert.ok(h.includes("图片：远（网上的图，这里不显示）"));
    assert.ok(h.includes('<a href="https://x/ci" target="_blank" rel="noopener noreferrer"><span class="img" title="https://x/b.svg">图片：CI（网上的图，这里不显示）</span></a>'));
    assert.ok(h.includes("<strong>粗</strong> <em>斜</em> <del>删</del> <code>&lt;b&gt;</code>"));
    assert.deepEqual(splitCells("| a | b \\| c |"), ["a", "b | c"]);
  });
});

describe("页面", () => {
  test("AN-03 自包含：有 CSP、不引用外部脚本和样式；每段一个批注按钮；页面数据的段数、行号（从 1 数）和标识都对", () => {
    const { html, docId, version } = buildPage(SAMPLE, { source: "README.md", project: "p1" });
    assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:/);
    assert.ok(!/<link\b|<script [^>]*src=|<img [^>]*src="http/i.test(html));
    assert.match(html, /<title>记账小工具（批注页）<\/title>/);
    const data = pageData(html);
    assert.equal(data.blocks.length, 15);
    assert.equal((html.match(/data-act="add"/g) ?? []).length, 15);
    assert.deepEqual(data.blocks[1], { n: 2, heading: "记账小工具", from: 3, to: 4, ex: "一个只给自己用的记账网页， 打开就能记一笔。" });
    assert.equal(data.docId, docIdOf("p1", "README.md"));
    assert.equal(docId, data.docId);
    assert.equal(data.version, versionOf(SAMPLE));
    assert.equal(versionOf(SAMPLE.replace(/\n/g, "\r\n")), versionOf(SAMPLE));
    assert.ok(!html.includes("和上一版比"));
    assert.ok(!html.includes('class="prev"'));
  });

  test("AN-04 和上一版比：改过或新加的段落标竖线并计数，删掉的计数；只是有序列表换了序号或空白不同的不算改过", () => {
    const base = SAMPLE;
    const next = SAMPLE.replace("看本月花了多少", "看本月和上月花了多少").replace("1. 装依赖：", "1. 先装 Node 24\n2. 装依赖：").replace("2. 启动：", "3. 启动：")
      .replace("| `pnpm test` | 跑测试 |", "|   `pnpm test`   |   跑测试 |").replace("***\n", "");
    const page = buildPage(next, { base });
    assert.equal(page.changed, 2);
    assert.equal(page.removed, 2);
    const changed = page.doc.blocks.filter((b) => b.changed).map((b) => b.ex);
    assert.deepEqual(changed, ["看本月和上月花了多少", "先装 Node 24"]);
    assert.match(page.html, /和上一版比，改过或新加了 2 段（左边有一条蓝色竖线），删掉了 2 段。/);
    assert.equal((page.html.match(/class="blk [a-z]+(?: last)? changed"/g) ?? []).length, 2);
    assert.match(buildPage(SAMPLE, { base: SAMPLE }).html, /和上一版比没有改动。/);
  });

  test("AN-05 上一轮的批注列在页面顶上（带小节、原文和整体意见），内容都转义", () => {
    const prev = { notes: [{ block: 2, heading: "记账小工具", lines: [3, 4], quote: "打开就能记一笔", note: "写清楚<要登录>吗" }], overall: "短一点" };
    const html = renderHtml(SAMPLE, { prevNotes: prev });
    assert.match(html, /<details class="prev" open><summary>上一轮你写的 1 条批注和整体意见（对照着看有没有改到）<\/summary>/);
    assert.ok(html.includes("写清楚&lt;要登录&gt;吗"));
    assert.ok(html.includes("<strong>整体意见：</strong>短一点"));
  });
});

describe("批注逻辑与文件格式", () => {
  test("AN-06 加、改、删、恢复；空批注和不存在的段不加；导出按段排序；“没问题”不带批注；文件名带文档标识；导出能通过校验", () => {
    const data = pageData(renderHtml(SAMPLE, { project: "p1" }));
    const m = pageLogic(data);
    assert.equal(m.add(4, "", "   "), null);
    assert.equal(m.add(99, "", "x"), null);
    const a = m.add(9, "  `pnpm dev`\n ", "要写端口");
    const b = m.add(2, "", "第一句太长");
    assert.equal(a.quote, "`pnpm dev`");
    assert.equal(m.count(), 2);
    m.update(b.id, "第一句太长，改成一句话");
    const exp = m.buildExport("notes", NOW, " 整体短一点 ");
    assert.equal(validateNotes(exp), null);
    assert.equal(exp.schema, SCHEMA);
    assert.deepEqual(exp.notes.map((x) => x.block), [2, 9]);
    assert.deepEqual(exp.notes[0], { block: 2, heading: "记账小工具", lines: [3, 4], excerpt: "一个只给自己用的记账网页， 打开就能记一笔。", quote: "", note: "第一句太长，改成一句话" });
    assert.equal(exp.overall, "整体短一点");
    const ok = m.buildExport("ok", NOW, "这句不交");
    assert.deepEqual([ok.notes, ok.overall, validateNotes(ok)], [[], "", null]);
    assert.equal(m.fileName(NOW), "annotate-notes-" + data.docId + "-20261227-100000.json");
    m.update(a.id, "");
    assert.equal(m.count(), 1);
    m.remove(b.id);
    assert.equal(m.count(), 0);
    assert.equal(m.restore([{ block: 3, quote: "q", note: "n" }, { block: 99, note: "x" }, { block: 3, note: "" }, null]), 1);
    assert.equal(m.clipQuote("字".repeat(250)).length, 201);
  });

  test("AN-07 校验拒绝：schema 不对、“没问题”带批注、交批注却没有内容、行号或段号不对、批注太长", () => {
    const good = exportFor(renderHtml(SAMPLE), "notes", [[2, "", "改"]]);
    assert.equal(validateNotes(good), null);
    const bad = (patch) => validateNotes({ ...structuredClone(good), ...patch });
    assert.match(bad({ schema: "x" }), /schema/);
    assert.match(bad({ verdict: "ok" }), /没问题/);
    assert.match(bad({ notes: [], overall: "" }), /一条也没有/);
    assert.match(bad({ notes: [{ ...good.notes[0], lines: [1] }] }), /lines/);
    assert.match(bad({ notes: [{ ...good.notes[0], block: 0 }] }), /block/);
    assert.match(bad({ notes: [{ ...good.notes[0], note: "x".repeat(20001) }] }), /太长/);
    assert.match(validateNotes([]), /不是一个 JSON 对象/);
  });

  test("AN-08 给 AI 看的结论：没问题一句话；要改的逐条写小节、行号、原文（没选文字就写那一段开头）和批注，最后写下一步；旧版页面提醒按原文找", () => {
    const html = renderHtml(SAMPLE, { project: "p1" });
    assert.equal(describeNotes(exportFor(html, "ok"), { label: "README.md" }), "结论：没问题。使用者看过 README.md 现在这一版，说不用改。");
    const text = describeNotes(exportFor(html, "notes", [[9, "pnpm dev", "要写端口\n和网址"], [2, "", "太长"]], "整体短一点"), { label: "README.md", stale: true });
    assert.equal(text, [
      "结论：要改。使用者对 README.md 交了 2 条批注和整体意见。页面生成之后 README.md 又改过，行号可能对不上，按引用的原文找。",
      "1. 「记账小工具」一节，第 3～4 行",
      "   那一段：一个只给自己用的记账网页， 打开就能记一笔。",
      "   批注：太长",
      "2. 「本地运行」一节，第 19 行",
      "   针对：pnpm dev",
      "   批注：要写端口\n         和网址",
      "整体意见：整体短一点",
      "下一步（AI 做）：按这些意见改 README.md，改完重新运行 node .ai/bin/annotate-html.mjs render README.md --open，请使用者再看一遍；使用者点了“没问题”才算定稿。",
    ].join("\n"));
  });
});

// ---------------------------------------------------------------- 页面脚本（vm + DOM 替身）

class El {
  constructor(attrs = {}) {
    this.attrs = { ...attrs };
    this.handlers = {};
    this.hidden = false;
    this.textContent = "";
    this.value = "";
    this.style = {};
    this.className = "";
    this.html = "";
  }
  getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
  closest(sel) {
    if (sel === "[data-act]") return this.attrs["data-act"] !== undefined ? this : null;
    if (sel === ".blk") return this.blk ?? null;
    if (sel === ".notes") return this.inNotes ? this : null;
    return null;
  }
  focus() { this.focused = (this.focused ?? 0) + 1; }
  select() {}
  click() {}
}

// 页面脚本跑在 vm 里，它造的数组和对象换成本进程的，才能用 deepEqual 比
const plain = (v) => JSON.parse(JSON.stringify(v));
const unescHtml = (s) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function boot(html, { storage = new Map(), blobFails = false } = {}) {
  const data = pageData(html);
  const ids = {};
  for (const id of ["bar", "status", "btn-ok", "btn-send", "warn", "result", "result-msg", "result-json", "btn-again", "overall", "sel-btn"]) {
    ids[id] = new El();
    ids[id].id = id;
  }
  ids.warn.hidden = true;
  ids.result.hidden = true;
  ids["sel-btn"].hidden = true;
  ids["a-data"] = new El();
  ids["a-data"].textContent = JSON.stringify(data);
  const edText = new El();
  edText.id = "ed-text";
  ids["ed-text"] = edText;
  // 每段的批注区：写进 innerHTML 时，如果里面有编辑框，就像浏览器那样换成一个新的编辑框（带上预填的字）
  for (const b of data.blocks) {
    const box = new El();
    Object.defineProperty(box, "innerHTML", {
      get() { return this.html; },
      set(v) {
        this.html = v;
        const m = /<textarea id="ed-text"[^>]*>([\s\S]*?)<\/textarea>/.exec(v);
        if (m) edText.value = unescHtml(m[1]);
      },
    });
    ids["n-" + b.n] = box;
  }
  const downloads = [];
  const doc = new El();
  doc.body = new El();
  doc.body.appendChild = () => {};
  doc.body.removeChild = () => {};
  doc.documentElement = { clientWidth: 1000 };
  doc.getElementById = (id) => ids[id] ?? null;
  doc.createElement = () => {
    const a = new El();
    a.click = () => downloads.push({ name: a.download, href: a.href });
    return a;
  };
  doc.execCommand = () => true;
  const blobs = [];
  let selection = null;
  const win = {
    Blob: class { constructor(parts, opts) { if (blobFails) throw new Error("no blob"); this.text = parts.join(""); this.type = opts.type; } },
    URL: { createObjectURL: (b) => { blobs.push(b); return "blob:fake"; }, revokeObjectURL() {} },
    navigator: { clipboard: { writeText: async (t) => { win.copied = t; } } },
    Date: class extends Date { constructor() { super(NOW); } },
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) },
    getSelection: () => selection,
    scrollX: 0,
    scrollY: 100,
  };
  const ctl = vm.runInNewContext(pageScript(html), { document: doc, window: win, console });
  const fire = (type, target, extra = {}) => (doc.handlers[type] ?? []).forEach((fn) => fn({ target, type, ...extra }));
  const button = (act, attrs = {}) => new El({ "data-act": act, ...attrs });
  const click = (act, attrs) => fire("click", button(act, attrs));
  const select = (block, text) => {
    const blk = new El({ "data-b": String(block) });
    const node = new El();
    node.nodeType = 1;
    node.blk = blk;
    selection = text === null ? { isCollapsed: true, rangeCount: 0 } : {
      isCollapsed: false, rangeCount: 1, anchorNode: { nodeType: 3, parentElement: node }, toString: () => text,
      getRangeAt: () => ({ getBoundingClientRect: () => ({ bottom: 40, left: 120 }) }),
    };
  };
  const lastJson = () => JSON.parse(blobs[blobs.length - 1].text);
  return { ids, edText, doc, win, downloads, blobs, storage, fire, click, select, lastJson, data, ctl };
}

describe("页面脚本（vm + DOM 替身）", () => {
  const html = renderHtml(SAMPLE, { project: "p1" });

  test("AN-09 点“批注”出编辑框，保存后变成批注卡片，顶栏计数；改、删都生效；Ctrl+Enter 保存、Esc 取消", () => {
    const b = boot(html);
    assert.match(b.ids.status.textContent, /^还没写批注/);
    b.click("add", { "data-b": "2" });
    assert.match(b.ids["n-2"].innerHTML, /<textarea id="ed-text"/);
    b.edText.value = "第一句太长";
    b.click("save");
    assert.match(b.ids["n-2"].innerHTML, /<div class="note"><div class="note-t">第一句太长<\/div>/);
    assert.equal(b.ids.status.textContent, "已写 1 条批注，写完点“交批注”");
    assert.equal(b.ids["btn-send"].textContent, "交批注（1 条）");
    const id = b.ctl.model.notes[0].id;
    b.click("edit", { "data-id": String(id) });
    assert.equal(b.edText.value, "第一句太长");
    b.edText.value = "第一句改短";
    b.fire("keydown", b.edText, { key: "Enter", ctrlKey: true });
    assert.equal(b.ctl.model.notes[0].note, "第一句改短");
    b.click("add", { "data-b": "5" });
    b.edText.value = "不要了";
    b.fire("keydown", b.edText, { key: "Escape" });
    assert.equal(b.ctl.model.count(), 1);
    assert.equal(b.ids["n-5"].innerHTML, "");
    b.click("del", { "data-id": String(id) });
    assert.equal(b.ctl.model.count(), 0);
    assert.equal(b.ids["n-2"].innerHTML, "");
  });

  test("AN-10 选中文字冒出“批注”按钮（放在选区下面），点它出带原文的编辑框；选区收起、点在别处、选在段落外都收起按钮", () => {
    const b = boot(html);
    b.select(9, "  pnpm dev ");
    b.fire("mouseup", null);
    assert.equal(b.ids["sel-btn"].hidden, false);
    assert.deepEqual(b.ids["sel-btn"].style, { top: "146px", left: "120px" });
    b.click("sel");
    assert.equal(b.ids["sel-btn"].hidden, true);
    assert.match(b.ids["n-9"].innerHTML, /针对：「pnpm dev」/);
    b.edText.value = "写上端口";
    b.click("save");
    assert.deepEqual(plain(b.ctl.model.notes.map((x) => [x.block, x.quote, x.note])), [[9, "pnpm dev", "写上端口"]]);
    b.select(3, "能做什么");
    b.fire("selectionchange", null);
    assert.equal(b.ids["sel-btn"].hidden, false);
    b.fire("mousedown", new El());
    assert.equal(b.ids["sel-btn"].hidden, true);
    b.select(3, null);
    b.fire("mouseup", null);
    assert.equal(b.ids["sel-btn"].hidden, true);
    b.select(3, "x");
    b.fire("mouseup", null);
    b.fire("mousedown", b.ids["sel-btn"]); // 按在按钮上不收
    assert.equal(b.ids["sel-btn"].hidden, false);
  });

  test("AN-11 交批注：先把没保存的编辑框存上，再下载（文件名带标识，内容能通过校验）；什么都没写时提示点“没问题”，不下载", () => {
    const b = boot(html);
    b.click("send");
    assert.match(b.ids.warn.textContent, /^还没写批注/);
    assert.equal(b.downloads.length, 0);
    b.click("add", { "data-b": "4" });
    b.edText.value = "加一条：能删记录";
    b.ids.overall.value = "整体再短一点";
    b.click("send");
    assert.equal(b.downloads.length, 1);
    assert.equal(b.downloads[0].name, "annotate-notes-" + b.data.docId + "-20261227-100000.json");
    const j = b.lastJson();
    assert.equal(validateNotes(j), null);
    assert.equal(j.verdict, "notes");
    assert.deepEqual(j.notes.map((x) => [x.block, x.note]), [[4, "加一条：能删记录"]]);
    assert.equal(j.overall, "整体再短一点");
    assert.match(b.ids["result-msg"].textContent, /^已下载 annotate-notes-.*告诉 AI“好了”/);
    assert.equal(b.ids.result.hidden, false);
  });

  test("AN-12 没问题：没写批注直接下载；写了批注先提醒一次，再点才下载，而且不带批注；下载失败就复制到剪贴板", async () => {
    let b = boot(html);
    b.click("ok");
    assert.equal(b.lastJson().verdict, "ok");
    b = boot(html);
    b.click("add", { "data-b": "2" });
    b.edText.value = "改";
    b.click("save");
    b.click("ok");
    assert.equal(b.downloads.length, 0);
    assert.match(b.ids.warn.textContent, /你写了 1 条批注。要 AI 照着改，点“交批注”/);
    b.click("ok");
    assert.deepEqual([b.lastJson().verdict, b.lastJson().notes], ["ok", []]);
    b = boot(html, { blobFails: true });
    const r = await b.ctl.finish("ok");
    assert.deepEqual([r.downloaded, r.copied], [false, true]);
    assert.equal(JSON.parse(b.win.copied).verdict, "ok");
    assert.match(b.ids["result-msg"].textContent, /复制到剪贴板/);
  });

  test("AN-13 写到一半的批注存在浏览器里：重开同一版页面会恢复；换了一版（内容变了）不恢复", () => {
    const storage = new Map();
    let b = boot(html, { storage });
    b.click("add", { "data-b": "6" });
    b.edText.value = "导出要 Excel";
    b.click("save");
    b.ids.overall.value = "挺好";
    b.fire("input", b.ids.overall);
    b = boot(html, { storage });
    assert.deepEqual(plain(b.ctl.model.notes.map((x) => [x.block, x.note])), [[6, "导出要 Excel"]]);
    assert.equal(b.ids.overall.value, "挺好");
    assert.match(b.ids["n-6"].innerHTML, /导出要 Excel/);
    assert.equal(b.ids.status.textContent, "已写 1 条批注，写完点“交批注”");
    b = boot(renderHtml(SAMPLE + "\n新加一段\n", { project: "p1" }), { storage });
    assert.equal(b.ctl.model.count(), 0);
  });
});

// ---------------------------------------------------------------- render / import

const noOpen = () => ({ code: 0, message: "已打开" });

describe("render 与 import", () => {
  test("AN-14 render：写到 local/annotate/README.html 并留快照；同一版再 render 不算改过；改了再 render 和上一版比；再 render 同一版仍和那一版比", () => {
    const root = project("render-flow");
    let r = runRender("README.md", { root, cwd: root, openFileFn: noOpen });
    assert.equal(r.code, 0, r.message);
    assert.equal(r.message, "已生成批注页：local/annotate/README.html（15 段）");
    assert.ok(existsSync(join(root, "local", "annotate", "README.last.md")));
    r = runRender(undefined, { root, cwd: root, openFileFn: noOpen });
    assert.equal(r.message, "已生成批注页：local/annotate/README.html（15 段）");
    writeFileSync(join(root, "README.md"), SAMPLE.replace("看本月花了多少", "看本月和上月花了多少"));
    r = runRender("README.md", { root, cwd: root, open: true, openFileFn: noOpen });
    assert.equal(r.code, 0);
    assert.equal(r.message, "已生成批注页：local/annotate/README.html（15 段；和上一版比改过或新加 1 段、删掉 1 段）；已打开");
    assert.equal(read(join(root, "local", "annotate", "README.prev.md")), SAMPLE);
    r = runRender("README.md", { root, cwd: root, openFileFn: noOpen });
    assert.match(r.message, /改过或新加 1 段、删掉 1 段/);
    r = runRender("README.md", { root, cwd: root, open: true, openFileFn: () => ({ code: 1, message: "打不开" }) });
    assert.equal(r.code, 3);
    assert.equal(runRender("没有.md", { root, cwd: root }).code, 1);
  });

  test("AN-15 import：在下载目录挑最新的、属于这份 md 的批注文件（跳过坏的和别的项目的），打印结论，存下记录，收拾下载目录；md 不改", () => {
    const root = project("import-flow");
    const dl = join(root, "Downloads");
    const r0 = runRender("README.md", { root, cwd: root });
    const html = read(r0.file);
    const exp = exportFor(html, "notes", [[9, "pnpm dev", "写上端口"]]);
    const name = (id, t) => "annotate-notes-" + id + "-" + t + ".json";
    writeFileSync(join(dl, name(exp.docId, "20261227-090000")), "{坏的");
    const other = { ...exp, docId: "000000000000", source: "docs/other.md" };
    writeFileSync(join(dl, name("000000000000", "20261227-110000")), JSON.stringify(other));
    writeFileSync(join(dl, name(exp.docId, "20261227-100000")), JSON.stringify(exp));
    utimesSync(join(dl, name("000000000000", "20261227-110000")), new Date("2026-12-27T11:00:00Z"), new Date("2026-12-27T11:00:00Z"));
    utimesSync(join(dl, name(exp.docId, "20261227-100000")), new Date("2026-12-27T10:00:00Z"), new Date("2026-12-27T10:00:00Z"));
    utimesSync(join(dl, name(exp.docId, "20261227-090000")), new Date("2026-12-27T09:00:00Z"), new Date("2026-12-27T09:00:00Z"));
    const r = runImport("README.md", { root, cwd: root, downloads: dl });
    assert.equal(r.code, 0, r.message);
    assert.equal(r.verdict, "notes");
    assert.match(r.message, /^结论：要改。使用者对 README.md 交了 1 条批注。\n1. 「本地运行」一节，第 19 行\n   针对：pnpm dev\n   批注：写上端口\n/);
    assert.match(r.message, /批注取自 annotate-notes-.*-20261227-100000\.json。下载目录里这份文档的 2 个批注文件已收进 local\/annotate\/notes\/。/);
    assert.deepEqual(readdirSync(dl), [name("000000000000", "20261227-110000")]);
    assert.equal(readdirSync(join(root, "local", "annotate", "notes")).length, 2);
    assert.deepEqual(JSON.parse(read(join(root, "local", "annotate", "README.notes.json"))), exp);
    assert.equal(read(join(root, "README.md")), SAMPLE);
    const none = runImport("README.md", { root, cwd: root, downloads: dl });
    assert.equal(none.code, 1);
    assert.match(none.message, /有 1 个 annotate-notes-\*\.json，但没有一个是这个项目的 README\.md 的（内容损坏 0 个，别的文件或项目的 1 个）/);
    assert.equal(findNoteFile(join(root, "不存在"), exp.docId).reason, "dir");
    assert.equal(tidyNotes(join(root, "不存在"), { docId: exp.docId, root }).moved, 0);
  });

  test("AN-16 改完再 render：页面顶上列出上一轮的批注、标出改过的段；“没问题”对着现在这一版才算数，对着旧版点的退出码 1", () => {
    const root = project("round-two");
    const html1 = read(runRender("README.md", { root, cwd: root }).file);
    const notes = exportFor(html1, "notes", [[9, "pnpm dev", "写上端口"]]);
    assert.equal(runImport("README.md", { root, cwd: root, useStdin: true, stdin: () => JSON.stringify(notes) }).code, 0);
    writeFileSync(join(root, "README.md"), SAMPLE.replace("2. 启动：`pnpm dev`", "2. 启动：`pnpm dev`，打开 http://localhost:3000"));
    const r2 = runRender("README.md", { root, cwd: root });
    assert.match(r2.message, /改过或新加 1 段、删掉 1 段；页面顶上列着上一轮的 1 条批注/);
    const html2 = read(r2.file);
    assert.match(html2, /上一轮你写的 1 条批注/);
    const stale = runImport("README.md", { root, cwd: root, useStdin: true, stdin: () => JSON.stringify(exportFor(html1, "ok")) });
    assert.equal(stale.code, 1);
    assert.match(stale.message, /^结论：不算数。使用者点“没问题”的是旧版页面/);
    const ok = runImport("README.md", { root, cwd: root, useStdin: true, stdin: () => JSON.stringify(exportFor(html2, "ok")) });
    assert.deepEqual([ok.code, ok.verdict], [0, "ok"]);
    assert.match(ok.message, /^结论：没问题。/);
    const staleNotes = runImport("README.md", { root, cwd: root, useStdin: true, stdin: () => JSON.stringify(notes) });
    assert.equal(staleNotes.code, 0);
    assert.match(staleNotes.message, /又改过，行号可能对不上/);
  });

  test("AN-17 --from、--stdin：坏 JSON、结构不对退出码 3；别的项目或别的文件的批注退出码 1", () => {
    const root = project("from-stdin");
    const html = read(runRender("README.md", { root, cwd: root }).file);
    const exp = exportFor(html, "notes", [[2, "", "太长"]]);
    writeFileSync(join(root, "notes.json"), JSON.stringify(exp));
    assert.equal(runImport("README.md", { root, cwd: root, from: "notes.json" }).code, 0);
    assert.equal(runImport("README.md", { root, cwd: root, useStdin: true, stdin: () => "{" }).code, 3);
    assert.equal(runImport("README.md", { root, cwd: root, useStdin: true, stdin: () => JSON.stringify({ ...exp, schema: "x" }) }).code, 3);
    const elsewhere = runImport("README.md", { root, cwd: root, useStdin: true, stdin: () => JSON.stringify({ ...exp, docId: docIdOf(projectKey(root), "docs/x.md"), source: "docs/x.md" }) });
    assert.equal(elsewhere.code, 1);
    assert.match(elsewhere.message, /不是给这个项目的 README\.md 的（它写的是 docs\/x\.md）/);
  });

  test("AN-18 本仓库的图片内嵌，项目外和太大的不内嵌", () => {
    const root = project("images", "# 图\n\n![截图](shots/a.png) ![外面](../x.png) ![大](big.png)\n");
    mkdirSync(join(root, "shots"), { recursive: true });
    writeFileSync(join(root, "shots", "a.png"), Buffer.from([137, 80, 78, 71]));
    writeFileSync(join(dir, "x.png"), Buffer.from([1]));
    writeFileSync(join(root, "big.png"), Buffer.alloc(5 * 1024 * 1024 + 1));
    const html = read(runRender("README.md", { root, cwd: root }).file);
    assert.ok(html.includes('<img alt="截图" src="data:image/png;base64,iVBORw==">'));
    assert.ok(html.includes("图片：外面</span>"));
    assert.ok(html.includes("图片：大</span>"));
    // 草稿放在 local/readme/：图片路径照根目录的 README.md 写，也能找到
    mkdirSync(join(root, "local", "readme"), { recursive: true });
    writeFileSync(join(root, "local", "readme", "README.md"), "# 图\n\n![截图](shots/a.png)\n");
    const draft = runRender("local/readme/README.md", { root, cwd: root });
    assert.equal(draft.message, "已生成批注页：local/annotate/local__readme__README.html（2 段）");
    assert.ok(read(draft.file).includes('<img alt="截图" src="data:image/png;base64,iVBORw==">'));
  });

  test("AN-19 参数", () => {
    assert.match(parseArgs(["show"]).error, /子命令只有/);
    assert.match(parseArgs(["render", "--from", "x"]).error, /render 不接受/);
    assert.match(parseArgs(["import", "--open"]).error, /import 不接受/);
    assert.match(parseArgs(["import", "--from", "a", "--stdin"]).error, /只能给一个/);
    assert.match(parseArgs(["render", "--title"]).error, /后面要跟一个值/);
    assert.match(parseArgs(["render", "a.md", "b.md"]).error, /最多给一个/);
    assert.deepEqual(parseArgs(["render", "README.md", "--open"]), { sub: "render", positional: ["README.md"], open: true, useStdin: false });
  });

  test("AN-20 真实命令行：render → 页面交的 JSON → import --stdin；用法错误退出码 2", () => {
    const root = project("cli");
    for (const f of ["annotate-html.mjs", "questionnaire-html.mjs", "open-file.mjs"]) copyFileSync(join(binDir, f), join(root, ".ai", "bin", f));
    const cli = (args, input) => spawnSync(process.execPath, [join(root, ".ai", "bin", "annotate-html.mjs"), ...args], { cwd: root, encoding: "utf8", input });
    let r = cli(["render"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /已生成批注页：local\/annotate\/README\.html（15 段）/);
    const exp = exportFor(read(join(root, "local", "annotate", "README.html")), "notes", [[4, "", "加一条"]]);
    r = cli(["import", "--stdin"], JSON.stringify(exp));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^结论：要改。/);
    r = cli(["nope"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /用法：/);
  });
});
