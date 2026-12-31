// questionnaire-html.mjs：把"AI 写给你、要你回答"的 md 原样显示成网页，在每个"我的答案："处放输入框（不预填推荐，留空 = 按推荐），再把答案写回 md。QH-1 起。
// 夹具是虚构的（记账小工具），按原来提示词的写法写：标题、说明段落、每题一条推荐加理由、有一题没有推荐、末尾一张带"推荐"和"我的答案"两列的汇总表。
// 不真的打开浏览器：打开用注入的假 openFile；页面脚本放进 vm，用 DOM 替身跑；CLI 只测不带 --open 的情况。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  applyAnswers, browserDownloadDirs, defaultDownloads, downloadDirs, esc, findAnswerFile, findSection, isEmptyAnswer, jsonForScript, mdLite, pageLogic, parseArgs, parseDocument,
  projectKey, recAnswer, renderHtml, runImport, runRender, splitRow, tidyDownloads, validateAnswers,
} from "../../../.ai/bin/questionnaire-html.mjs";
import { windowsDownloadsDir } from "../../../.ai/bin/open-file.mjs";
import { makeFixtureDir, removeFixtureDir } from "./helpers/fixture-root.mjs";

const binDir = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", ".ai", "bin");
const dir = makeFixtureDir("questionnaire-html");
after(() => removeFixtureDir(dir));

const NOW = "2026-12-22T10:00:00.000Z";

// 原来提示词写出来的样子：不是固定格式，每题写法略有不同
const SAMPLE = `# 问卷：记账小工具

开发档位：标准（出处：docs/tier.md）。下面的问题按这一档问到位，每题我都给了推荐答案和理由；同意就把"我的答案："写成"同意"，不同意就写你的想法。

## 一、核心用户路径

### 1. 记一笔账，最少要填哪几项？

我想先弄清"最快能记下一笔"需要什么。填得越多越准，但越容易懒得记。

推荐答案：只必填金额和分类，日期默认今天，备注选填。
理由：记账最怕麻烦，两项就能记完，漏了的日期和备注以后还能补。

我的答案：

### 2. 同一笔账手抖点了两次提交，怎么办？

用户会看到两条一模一样的记录；你不一定能发现，因为金额对得上、只是多了一笔。

**推荐**：两条相同的记录（金额、分类相同、时间相差不到 1 分钟）只保留一条，并提示"刚才那笔已经记过了"。
**理由**：误点比"真的连记两笔一样的"常见得多。

我的答案：

### 3. 记错的账能改吗？改完要不要留痕？

这题我没有把握替你定：它取决于你是只自己用，还是以后要和家人共用。

我的答案：

## 二、四个小故事

### 故事一：别人拿到你的手机

他能看到你所有的账。你发现不了；补救只能靠手机锁屏。

- 用户会看到：全部账目
- 你能不能发现：不能

\`\`\`
我的答案：这一行在代码块里，不是答案位置
\`\`\`

## 三、不可逆的操作

### 4. 删除一笔账之后能找回吗？

- 推荐：删除后放进"回收站"保留 30 天，到期再彻底删除。理由：删错是最常见的后悔。
- 我的答案：

### 5. 推荐理由那一行不能被当成推荐

推荐理由：这一行以"推荐理由"开头，不算推荐行。

我的答案：

## 四、要你定的地方（汇总）

| 编号 | 要你定的事 | 推荐 | 我的答案 |
|---|---|---|---|
| 1 | 每月预算超了要不要提醒 | 超 80% 时提醒一次。理由：不打扰 | |
| 2 | 默认货币 | 人民币 | 美元 |
| 3 | 数据导出格式 | CSV | |
| 4 | 要不要云同步 | | |
`;

function write(name, text) {
  const file = join(dir, name);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
  return file;
}
const read = (file) => readFileSync(file, "utf8");

function pageData(html) {
  const m = /<script type="application\/json" id="q-data">([\s\S]*?)<\/script>/.exec(html);
  return JSON.parse(m[1]);
}
function pageScript(html) {
  const all = [...html.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)];
  assert.equal(all.length, 1);
  return all[0][1];
}
// 页面上看得到的字（含输入框里的字），去掉所有空白和 markdown 记号，用来核对"原文每一行都在、顺序不变"
const squeeze = (s) => s.replace(/\*\*|`/g, "").replace(/\s+/g, "");
function visibleText(html) {
  // 从 <main> 到页尾的提醒（顶栏和完成后的结果区不算正文）
  const start = html.indexOf("<main");
  const warn = html.indexOf('<div id="warn"', start);
  const body = html.slice(start, warn >= 0 ? warn : html.indexOf("</main>"));
  return squeeze(body.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
}
function sourcePieces(md) {
  const pieces = [];
  let fence = false;
  for (const raw of md.split("\n")) {
    const l = raw.replace(/\r$/, "");
    if (/^\s*(```|~~~)/.test(l)) { fence = !fence; continue; }
    if (l.trim() === "" || (!fence && (/^\s*-{3,}\s*$/.test(l) || /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l)))) continue;
    if (fence) { pieces.push(l); continue; }
    if (l.trim().startsWith("|")) { for (const c of splitRow(l).cells) if (c.trim() !== "") pieces.push(c.replace(/\\\|/g, "|")); continue; }
    // 答案位置那一行：页面统一显示"我的想法："（旧文档写的"我的答案："也一样显示成新词）
    pieces.push(l.replace(/^\s*(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/, "").replace(/^((?:\*\*)?)我的答案((?:\*\*)?\s*[:：])/, "$1我的想法$2"));
  }
  return pieces.map(squeeze).filter((p) => p !== "");
}
function assertInOrder(md, html) {
  const text = visibleText(html);
  let pos = 0;
  for (const p of sourcePieces(md)) {
    const at = text.indexOf(p, pos);
    assert.ok(at >= 0, "页面里按顺序找不到原文这一行：" + p);
    pos = at + p.length;
  }
}
// 页面上每个输入框的初始内容（按答案位置顺序）
const boxValues = (html) => [...html.matchAll(/<textarea id="a-\d+" data-slot="(\d+)"[^>]*>([\s\S]*?)<\/textarea>/g)].map((m) => m[2].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
// 模拟页面：初始值照搬，再改几处，导出答案 JSON
function answersFor(md, edit = () => {}, opts = {}) {
  const model = pageLogic(pageData(renderHtml(md, opts)));
  const values = Object.fromEntries(model.slots.map((s) => [s.id, s.value]));
  edit(values, model);
  return model.buildExport(values, NOW);
}

describe("解析和预填", () => {
  const doc = parseDocument(SAMPLE, { source: "questionnaire.md" });
  const byN = (n) => doc.slots[n - 1];

  test("QH-1 答案位置：每个“我的答案：”行和“我的答案”列的每个单元格，代码块里的不算，按文档顺序编号", () => {
    assert.equal(doc.slots.length, 9);
    assert.deepEqual(doc.slots.map((s) => s.kind), ["line", "line", "line", "line", "line", "cell", "cell", "cell", "cell"]);
    assert.deepEqual(doc.slots.map((s) => s.id), ["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    assert.equal(doc.slots.some((s) => doc.ln[s.line].includes("代码块里")), false);
    assert.equal(doc.title, "问卷：记账小工具");
    assert.equal(parseDocument("# 没有答案位置\n\n一段话。\n").slots.length, 0);
  });

  test("QH-2 不预填：value 只有已有答案；推荐（冒号后到“理由”前的字）单独记在 rec 里；都没有就是没有推荐", () => {
    assert.deepEqual(doc.slots.map((x) => x.value), ["", "", "", "", "", "", "美元", "", ""]);
    assert.equal(byN(1).rec, "只必填金额和分类，日期默认今天，备注选填");
    assert.equal(byN(1).origin, "rec");
    assert.equal(byN(2).rec, "两条相同的记录（金额、分类相同、时间相差不到 1 分钟）只保留一条，并提示\"刚才那笔已经记过了\""); // **推荐**： 加粗写法
    assert.equal(byN(3).rec, "");
    assert.equal(byN(3).origin, "none");
    assert.equal(byN(4).rec, "删除后放进\"回收站\"保留 30 天，到期再彻底删除"); // 列表项里的“- 推荐：…理由：…”
    assert.equal(byN(5).rec, ""); // “推荐理由：”不是推荐行
    assert.equal(byN(6).rec, "超 80% 时提醒一次"); // 表格：取同一行“推荐”列，到“理由”前
    assert.equal(byN(7).rec, "人民币");
    assert.equal(byN(7).value, "美元"); // 已有答案照常显示
    assert.equal(byN(7).origin, "existing");
    assert.equal(byN(8).rec, "CSV");
    assert.equal(byN(9).rec, "");
    assert.equal(byN(9).origin, "none");
    assert.equal(byN(6).label, "1 每月预算超了要不要提醒");
    assert.equal(byN(3).label, "3. 记错的账能改吗？改完要不要留痕？");
  });

  test("QH-3 已有答案照常显示；上一题的推荐不会漏到下一题；无冒号、加粗、推荐答案几种写法", () => {
    const md = [
      "推荐：A", "", "我的答案：同意", "", "没有推荐的一题。", "", "我的答案：", "",
      "**推荐** 先观望", "", "我的答案：", "", "推荐答案 保守方案。理由：省钱", "", "我的答案：", "",
      "推荐了很多方案，没有冒号", "", "我的答案：", "",
    ].join("\n");
    const d = parseDocument(md);
    assert.deepEqual(d.slots.map((s) => [s.value, s.rec, s.origin]), [["同意", "A", "existing"], ["", "", "none"], ["", "先观望", "rec"], ["", "保守方案", "rec"], ["", "", "none"]]);
  });

  test("QH-4 多行答案（“> ”续行）算同一个答案位置，不会被当成引用单独显示", () => {
    const md = "### 1. 题\n\n推荐：A\n\n我的答案：第一行\n> 第二行\n> \n> 第四行\n\n后面的段落。\n";
    const d = parseDocument(md);
    assert.equal(d.slots.length, 1);
    assert.equal(d.slots[0].existing, "第一行\n第二行\n\n第四行");
    assert.ok(d.skip.has(5) && d.skip.has(6) && d.skip.has(7));
    const html = renderHtml(md);
    assert.equal(html.includes("<blockquote>"), false);
    assert.deepEqual(boxValues(html), ["第一行\n第二行\n\n第四行"]);
  });

  test("QH-5 isEmptyAnswer 与 splitRow", () => {
    for (const s of ["", "  ", "___", "—", "（待填）", "(空)"]) assert.equal(isEmptyAnswer(s), true, s);
    for (const s of ["同意", "A", "不要", "0"]) assert.equal(isEmptyAnswer(s), false, s);
    assert.deepEqual(splitRow("| a \\| b | c |").cells, [" a \\| b ", " c "]);
    assert.equal(esc("<a href=\"x\">&'"), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
    assert.equal(jsonForScript({ a: "</script><!--" }).includes("<"), false);
  });
});

describe("渲染：原文原样、按顺序，没有选项按钮", () => {
  const html = renderHtml(SAMPLE, { source: "questionnaire.md" });

  test("QH-6 原文每一个非空行的文字都在页面里，顺序不变", () => {
    assertInOrder(SAMPLE, html);
  });

  test("QH-7 没有单选按钮、选项按钮、全部按推荐、已确认标签；按钮只有再下载、完成", () => {
    assert.equal(/type="radio"|type=radio/.test(html), false);
    for (const word of ["全部按推荐", "看下一题", "已确认", "还没确认", "恢复推荐"]) assert.equal(html.includes(word), false, word);
    assert.deepEqual([...html.matchAll(/<button[^>]*id="([^"]+)"/g)].map((m) => m[1]), ["btn-done", "btn-again"]);
    assert.equal((html.match(/<input/g) ?? []).length, 0);
  });

  test("QH-8 每个答案位置一个常显的输入框（9 个，初始都是空的，只有已有答案）；表格单元格里也是；表头和标题原样", () => {
    assert.equal((html.match(/data-slot="/g) ?? []).length, 9);
    assert.equal((html.match(/<td class="cell">/g) ?? []).length, 4);
    assert.equal(/<textarea[^>]*\bhidden\b/.test(html.replace(/<textarea id="result-json"[^>]*>/, "")), false);
    assert.ok(html.includes("<th>我的答案</th>") && html.includes("<th>推荐</th>"));
    assert.ok(html.includes("<h1>问卷：记账小工具</h1>") && html.includes("<h2>四、要你定的地方（汇总）</h2>"));
    assert.deepEqual(boxValues(html), ["", "", "", "", "", "", "美元", "", ""]); // 不预填推荐，只有已有的答案
  });

  test("QH-9 推荐照原文显示、不加底色；“留空 = 同意推荐方案”整页只写一次，在第一个输入框正下方；没有推荐的写“这题没有推荐，需要你来定”；页面上看不到“答案”两个字", () => {
    const hint = (n) => new RegExp('<div class="rec-hint none" id="h-' + n + '">([^<]*)</div>').exec(html)[1];
    assert.equal(hint(3), "这题没有推荐，需要你来定");
    assert.equal(hint(5), "这题没有推荐，需要你来定");
    assert.equal((html.match(/class="rec-hint none"/g) ?? []).length, 3); // 第 3、5、9 处
    assert.equal((html.match(/class="rec-hint"/g) ?? []).length, 0); // 有推荐的题下面不再写提示
    assert.equal((html.match(/留空 = 同意/g) ?? []).length, 1); // 整页只写一次
    assert.equal((html.match(/id="rule"/g) ?? []).length, 1);
    // 就在第一个输入框正下方，不在顶栏
    assert.match(html, /<textarea id="a-1" data-slot="1"[^>]*>[^<]*<\/textarea><div class="rule" id="rule"><strong>留空 = 同意推荐方案<\/strong>/);
    assert.equal(/id="bar"[\s\S]*?<\/div><\/div>\n/.exec(html)[0].includes("rule"), false);
    assert.match(html, /<textarea id="a-1" data-slot="1"[^>]*aria-describedby="rule"/);
    assert.match(html, /<textarea id="a-2" data-slot="2"[^>]*aria-describedby="rule"/); // 别的框也指向这一条
    assert.equal(/<textarea id="a-1"[^>]*placeholder=/.test(html), false); // 有推荐的框不放占位字
    assert.ok(html.includes('placeholder="在这里写你的想法"'));
    // 推荐文字在看得见的页面里只出现一次（脚本里的数据不算），是普通段落，不加底色
    const visible = html.replace(/<script[\s\S]*?<\/script>/g, "");
    assert.equal(visible.split("只必填金额和分类，日期默认今天，备注选填").length - 1, 1);
    assert.match(visible, /<p>[^<]*只必填金额和分类，日期默认今天，备注选填/);
    assert.equal(/rec-line|浅蓝/.test(html), false);
    // 页面自己写的字里没有“答案”（夹具是旧写法的 md，原文照样显示，所以只看页面加上去的部分）
    const own = visible.replace(/<main>[\s\S]*<\/main>/, (m) => (m.match(/<label[\s\S]*?<\/label>|<div class="rec-hint[^>]*>[^<]*<\/div>|<div class="rule"[\s\S]*?<\/div>|<div class="howto">[\s\S]*?<\/div>|aria-label="[^"]*"|placeholder="[^"]*"/g) ?? []).join("\n"));
    assert.equal(own.includes("答案"), false, own);
    // 页面脚本里会显示出来的字（字符串）也没有“答案”
    const pageJs = /<script>\n([\s\S]*?)<\/script>/.exec(html)[1];
    assert.deepEqual((pageJs.match(/"(?:[^"\\\n]|\\.)*"/g) ?? []).filter((l) => l.includes("答案")), []);
    // 没有推荐的题：提示紧挨在输入框上方，并用 aria-describedby 关联；有推荐的格子里只有输入框
    assert.match(html, /<\/label><div class="rec-hint none" id="h-3">[\s\S]*?<\/div><textarea id="a-3" data-slot="3"[^>]*aria-describedby="h-3 rule"/);
    assert.match(html, /<td class="cell"><textarea id="a-6"/);
    assert.ok(html.includes('<strong>我的想法：</strong>'));
    assert.ok(html.includes('aria-label="我的想法（1 每月预算超了要不要提醒）"'));
    assert.match(html, /id="progress-text"[^>]*>还有 3 处没有推荐、需要你来定</); // 第 3、5、9 处
    assert.ok(html.includes('id="btn-done" class="primary">完成</button>'));
  });

  test("QH-9b 推荐里的尖括号、引号在原文段落里被转义", () => {
    const h = renderHtml("推荐：<b>\"x\"</b>\n\n我的想法：\n");
    assert.equal(/<b>/.test(h), false);
    assert.ok(h.includes('<p>推荐：&lt;b&gt;&quot;x&quot;&lt;/b&gt;</p>'));
  });

  test("QH-9c 新写法“我的想法：”“推荐方案：”和表头“我的想法”“推荐方案”都认；留空写回成“按推荐（…）”，行首保持原样", () => {
    const md = "# 问卷\n\n### 1. 先做哪一块\n\n推荐方案：先做记一笔账。\n\n我的想法：\n\n| 事项 | 推荐方案 | 我的想法 |\n|---|---|---|\n| 货币 | 人民币 |  |\n";
    const d = parseDocument(md, { source: "q.md" });
    assert.equal(d.slots.length, 2);
    assert.equal(d.slots[0].rec, "先做记一笔账");
    assert.equal(d.slots[1].rec, "人民币");
    const r = applyAnswers(md, answersFor(md, () => {}, { source: "q.md" }), { source: "q.md" });
    assert.ok(r.text.includes("我的想法：按推荐（先做记一笔账）"));
    assert.match(r.text, /\| 货币 \| 人民币 \| 按推荐（人民币） \|/);
  });

  test("QH-10 自包含、转义：不引用外部资源，md 里的标签和脚本只当文字，CSP 在", () => {
    const evil = "# 标题 <b>x</b>\n\n推荐：<img src=x onerror=alert(1)>\n\n[点我](javascript:alert(1)) <script>alert(2)</script>\n\n我的答案：</textarea><script>alert(3)</script>\n";
    const h = renderHtml(evil);
    assert.equal(/<script>alert|<img|<b>x|<\/textarea><script/.test(h), false);
    assert.ok(h.includes("&lt;script&gt;alert(2)&lt;/script&gt;"));
    assert.equal(/<a [^>]*href="(?!#)/.test(h), false); // 页内锚点（跳到正文、目录）可以有，别的链接一个都没有
    assert.ok(h.includes("default-src 'none'"));
    assert.equal(/(?:src|href)="(?:https?:)?\/\//.test(h), false);
    assert.equal(/<link |@import|url\(/.test(h), false);
    assert.equal((h.match(/<script/g) ?? []).length, 2); // 一个数据块、一个页面脚本
  });

  test("QH-11 只读部分：列表、引用、代码块、行内代码、加粗、表格都在；没有答案列的表格是普通表格", () => {
    const md = "## 说明\n\n- 一\n  - 二\n1. 三\n\n> 引用 **粗**\n\n```\n代码 <x>\n我的答案：假的\n```\n\n行内 `code`。\n\n| 甲 | 乙 |\n|---|---|\n| a | b \\| c |\n\n我的答案：\n";
    const h = renderHtml(md);
    assert.ok(h.includes("<ul><li>一<ul><li>二</li></ul></li></ul>"));
    assert.ok(h.includes("<ol><li>三</li></ol>"));
    assert.ok(h.includes("<blockquote>引用 <strong>粗</strong></blockquote>"));
    assert.ok(h.includes("<pre><code>代码 &lt;x&gt;\n我的答案：假的</code></pre>"));
    assert.ok(h.includes("<code>code</code>"));
    assert.ok(h.includes("<td>b | c</td>"));
    assert.equal((h.match(/data-slot="/g) ?? []).length, 1);
    assertInOrder(md, h);
    assert.equal(mdLite(["# 一", "", "段落"]), "<h1>一</h1>\n<p>段落</p>");
  });

  test("QH-12 列表里的“- 我的答案：”也是答案位置：列表在它前后断开，其余照常", () => {
    const md = "- 推荐：甲\n- 我的答案：\n- 后面一条\n";
    const h = renderHtml(md);
    assert.equal((h.match(/data-slot="/g) ?? []).length, 1);
    assert.deepEqual(boxValues(h), [""]);
    assert.ok(h.includes("<ul><li>推荐：甲</li></ul>") && h.includes("<ul><li>后面一条</li></ul>"));
    assertInOrder(md, h);
  });

  test("QH-13 --section 只显示那一章；找不到章节报错；章节外的答案位置不出现", () => {
    const plan = "# 计划草案\n\n## 6. 外部服务\n\n我的答案：这是别的章节\n\n## 7. 技术选型问卷\n\n### 1. 选哪个\n\n推荐：甲。理由：简单\n\n我的答案：\n\n## 8. 其他\n\n- 不显示\n";
    const h = renderHtml(plan, { source: "plan-draft.md", section: "技术选型问卷" });
    assert.deepEqual(boxValues(h), [""]);
    assert.ok(h.includes("<h2>7. 技术选型问卷</h2>") && h.includes("<h3>1. 选哪个</h3>"));
    assert.equal(h.includes("不显示") || h.includes("外部服务") || h.includes("别的章节"), false);
    assert.ok(h.includes("这里只显示《计划草案》里的“7. 技术选型问卷”这一章。"));
    assert.throws(() => renderHtml(plan, { source: "plan-draft.md", section: "没有这章" }), /没有标题含“没有这章”的章节/);
    assert.deepEqual(findSection(plan.split("\n"), plan.split("\n").map(() => false), "技术选型").heading, "7. 技术选型问卷");
  });

  test("QH-14 页面标题：--title 优先，否则用一级标题；标题不影响问卷标识", () => {
    assert.ok(renderHtml(SAMPLE, { title: "自拟标题" }).includes("<title>自拟标题（填写页）</title>"));
    assert.ok(renderHtml(SAMPLE).includes("<title>问卷：记账小工具（填写页）</title>"));
    assert.equal(pageData(renderHtml(SAMPLE, { title: "甲" })).id, pageData(renderHtml(SAMPLE, { title: "乙" })).id);
  });
});

describe("页面逻辑", () => {
  const model = pageLogic(pageData(renderHtml(SAMPLE)));
  const init = () => Object.fromEntries(model.slots.map((s) => [s.id, s.value]));

  test("QH-15 只数没有推荐又空着的；有推荐的留空不算没填；导出带每处的编号、指纹和答案", () => {
    const v = init();
    assert.equal(model.remaining(v), 3); // 第 3、5、9 处
    assert.deepEqual(model.needAnswer(v).map((s) => s.id), ["3", "5", "9"]);
    assert.equal(model.describe(model.byId["3"]), "第 3 处（3. 记错的账能改吗？改完要不要留痕？）");
    v["1"] = ""; // 有推荐的留空：不算没填
    assert.equal(model.remaining(v), 3);
    v["3"] = "能改，改完留痕";
    v["5"] = "（待填）";
    assert.equal(model.remaining(v), 2); // 第 3 处填了；第 5 处仍是占位、第 9 处空
    const exp = model.buildExport(v, NOW);
    assert.equal(exp.schema, "questionnaire-answers/2");
    assert.equal(exp.answers.length, 9);
    assert.equal(exp.answers[2].answer, "能改，改完留痕");
    assert.equal(exp.answers[0].answer, ""); // 留空原样导出，写回时才变成“按推荐（…）”
    assert.equal(exp.answers[0].fp.length, 8);
    assert.equal(exp.empty, 7); // 除了第 3 处和已有答案的第 7 处，其余都是空（第 5 处的“（待填）”也算空）
    assert.equal(model.fileName(NOW), "questionnaire-answers-" + exp.questionnaireId + "-20261222-100000.json");
    assert.equal(validateAnswers(exp), null);
  });
});

// DOM 替身
class El {
  constructor(attrs = {}) {
    this.attrs = { ...attrs };
    this.textContent = "";
    this.className = "";
    this.hidden = false;
    this.value = "";
    this.style = {};
    this.handlers = {};
  }
  getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  removeAttribute(n) { delete this.attrs[n]; }
  focus() { this.focused = (this.focused ?? 0) + 1; }
  getBoundingClientRect() { return { top: this.top ?? 99999 }; }
  addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
  click() { this.clicked = (this.clicked ?? 0) + 1; }
  select() { this.selected = true; }
}

function boot(html, { clipboard = "ok", execCopy = true, blobFails = false } = {}) {
  const data = pageData(html);
  const ids = {};
  for (const id of ["bar", "progress-text", "btn-done", "btn-again", "warn", "result", "result-msg", "result-json"]) ids[id] = new El();
  ids.warn.hidden = true;
  ids.result.hidden = true;
  ids["q-data"] = new El();
  ids["q-data"].textContent = JSON.stringify(data);
  const boxes = data.slots.map((s, k) => {
    const ta = new El({ "data-slot": s.id });
    ta.tagName = "TEXTAREA";
    ta.value = boxValues(html)[k];
    ids["h-" + s.id] = new El();
    ids["a-" + s.id] = ta;
    return ta;
  });
  const downloads = [];
  const doc = new El();
  doc.body = new El();
  doc.body.appendChild = () => {};
  doc.body.removeChild = () => {};
  doc.getElementById = (id) => ids[id] ?? null;
  doc.querySelectorAll = (sel) => ({ "textarea[data-slot]": boxes }[sel] ?? []);
  doc.createElement = () => { const a = new El(); a.click = () => downloads.push({ name: a.download, href: a.href }); return a; };
  doc.execCommand = () => execCopy;
  const written = [];
  const win = {
    Blob: class { constructor(parts, opts) { if (blobFails) throw new Error("no blob"); this.text = parts.join(""); this.type = opts.type; } },
    URL: { createObjectURL: (b) => { written.push(b); return "blob:fake"; }, revokeObjectURL() {} },
    navigator: clipboard === "none" ? {} : { clipboard: { writeText: async (t) => { if (clipboard === "fail") throw new Error("denied"); win.copied = t; } } },
    Date,
    setTimeout: () => 0,
  };
  const ctl = vm.runInNewContext(pageScript(html), { document: doc, window: win, console });
  // 像浏览器那样先后触发事件：每个都派给文档上登记的处理函数
  const fire = (type, target) => (doc.handlers[type] ?? []).forEach((fn) => fn({ target, type }));
  const type = (box, text) => { box.value = text; fire("input", box); };
  const touch = (box) => { for (const t of ["mousedown", "focusin", "mouseup", "click", "change", "blur", "focusout"]) fire(t, box); };
  return { ids, boxes, doc, win, downloads, written, fire, type, touch, data, ctl };
}

describe("页面脚本（vm + DOM 替身）", () => {
  const html = renderHtml(SAMPLE);

  test("QH-16 启动后进度是还有 3 处没有推荐；输入框内容不被页面脚本改动；答完变成“都答完了”", () => {
    const b = boot(html);
    assert.equal(b.ids["progress-text"].textContent, "还有 3 处没有推荐、需要你来定");
    assert.deepEqual(b.boxes.map((x) => x.value), boxValues(html));
    b.type(b.boxes[0], "我改过"); // 有推荐的题，写不写都不影响进度
    b.type(b.boxes[0], "");
    assert.equal(b.ids["progress-text"].textContent, "还有 3 处没有推荐、需要你来定");
    b.type(b.boxes[2], "能改");
    assert.equal(b.ids["progress-text"].textContent, "还有 2 处没有推荐、需要你来定");
    b.type(b.boxes[4], "不用");
    b.type(b.boxes[8], "暂时不要");
    assert.equal(b.ids["progress-text"].textContent, "需要你来定的都写好了，可以点“完成”");
    assert.equal(b.ids.bar.className, "bar ready");
    b.type(b.boxes[2], "");
    assert.equal(b.ids["progress-text"].textContent, "还有 1 处没有推荐、需要你来定");
    assert.equal(b.ids.bar.className, "bar");
  });

  test("QH-17 事件顺序回归：边输入边点来点去，已经写的任何一处都不会被重置", () => {
    // 老版本的坏处：文档上的 click 处理函数先把单选按钮按旧状态同步回去，再等 change，于是点一下就弹回原样、文字也丢。
    const b = boot(html);
    const typed = new Map();
    const say = (k, text) => { b.touch(b.boxes[k]); b.type(b.boxes[k], text); typed.set(k, text); };
    say(2, "能改");
    b.touch(b.boxes[0]);
    b.touch(b.boxes[8]);
    say(8, "先不要");
    say(0, "我自己的想法");
    b.touch(b.ids["btn-done"]);
    b.touch(b.boxes[2]);
    b.touch(b.doc);
    say(4, "不用");
    b.touch(b.boxes[8]);
    b.fire("click", b.doc);
    b.fire("focusin", b.ids.bar);
    b.fire("change", b.boxes[2]);
    for (const [k, text] of typed) assert.equal(b.boxes[k].value, text, "第 " + (k + 1) + " 处被改了");
    assert.equal(b.boxes[1].value, boxValues(html)[1]);
    assert.equal(b.boxes[6].value, "美元");
    assert.deepEqual(Object.keys(b.doc.handlers), ["input"], "文档上只该听输入框内容变化这一种事件");
    assert.equal(Object.keys(b.ids["btn-done"].handlers).join(), "click");
    b.boxes.forEach((x) => assert.equal(Object.keys(x.handlers).length, 0));
  });

  test("QH-18 点“完成”：有没填的先提醒一次，再点才导出；导出带的是输入框当前的字", async () => {
    const b = boot(html);
    b.type(b.boxes[2], "能改，改完留痕");
    b.type(b.boxes[0], "只填金额");
    assert.equal(b.downloads.length, 0);
    b.ids["btn-done"].handlers.click[0]();
    assert.equal(b.ids.warn.hidden, false);
    assert.match(b.ids.warn.textContent, /这几题没有推荐，需要你来定：第 5 处（.*）；第 9 处（.*）。/);
    assert.equal(b.downloads.length, 0);
    assert.equal(b.ids.result.hidden, true);
    b.type(b.boxes[3], "改成永久删除"); // 提醒之后还能继续改
    b.ids["btn-done"].handlers.click[0]();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(b.downloads.length, 1);
    assert.match(b.downloads[0].name, /^questionnaire-answers-.*-20\d{6}-\d{6}\.json$/);
    assert.equal(b.ids.warn.hidden, true);
    assert.equal(b.ids.result.hidden, false);
    const exp = JSON.parse(b.written[0].text); // 下载下来的文件内容
    assert.equal(exp.answers[0].answer, "只填金额");
    assert.equal(exp.answers[2].answer, "能改，改完留痕");
    assert.equal(exp.answers[3].answer, "改成永久删除");
    assert.equal(exp.answers[8].answer, "");
    assert.equal(exp.answers[1].answer, ""); // 有推荐的留空，原样导出
    assert.equal(exp.empty, 5); // 第 2、5、6、8、9 处
    assert.equal(b.ids["result-json"].value, b.written[0].text);
    // 下载成功：只说下载了、回去说"好了"、AI 会自己找到；不提剪贴板，也不动剪贴板
    assert.equal(b.ids["result-msg"].textContent, "已下载 " + b.downloads[0].name + "。请回到对话，告诉 AI“好了”，它会自己找到这份文件。");
    assert.equal(b.win.copied, undefined);
    b.ids["btn-again"].handlers.click[0]();
    assert.equal(b.downloads.length, 2);
  });

  test("QH-19 全部填好时不提醒，直接导出；下载失败才用剪贴板，剪贴板也不行时有说法", async () => {
    const all = (b) => b.boxes.forEach((x, k) => { if (x.value === "") b.type(x, "答" + k); });
    let b = boot(html);
    all(b);
    b.ids["btn-done"].handlers.click[0]();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(b.ids.warn.hidden, true);
    assert.equal(b.downloads.length, 1);
    assert.equal(b.win.copied, undefined);
    b = boot(html, { blobFails: true });
    all(b);
    b.ids["btn-done"].handlers.click[0]();
    await new Promise((r) => setTimeout(r, 10));
    assert.match(b.ids["result-msg"].textContent, /^没能自动下载，内容已经复制到剪贴板：回到对话粘贴发给 AI。/);
    assert.equal(b.ids["result-json"].value, b.win.copied);
    assert.equal(b.ids.result.hidden, false);
    for (const clip of ["fail", "none"]) {
      b = boot(html, { blobFails: true, clipboard: clip, execCopy: false });
      all(b);
      b.ids["btn-done"].handlers.click[0]();
      await new Promise((r) => setTimeout(r, 10));
      assert.match(b.ids["result-msg"].textContent, /^没能自动下载。请点下面的“再下载一次”，或把下面框里的内容全选复制，发给 AI。$/, clip);
      assert.equal(b.ids["result-json"].value.includes('"questionnaire-answers/2"'), true);
    }
  });

  test("QH-19b 只答了没有推荐的题、其余留空：不提醒，直接导出（留空 = 按推荐）", async () => {
    const b = boot(html);
    for (const k of [2, 4, 8]) b.type(b.boxes[k], "答" + k);
    b.ids["btn-done"].handlers.click[0]();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(b.ids.warn.hidden, true);
    assert.equal(b.downloads.length, 1);
    const exp = JSON.parse(b.written[0].text);
    assert.equal(exp.answers[0].answer, "");
  });
});

describe("页面样式：只有 Ant Design 一种，没有 --theme", () => {
  const strip = (h) => h.replace(/<style>[\s\S]*?<\/style>/, "<style></style>");
  const sha = (t) => createHash("sha256").update(t).digest("hex").slice(0, 24);

  test("QH-38 不再有主题选项：页面没有 data-theme；命令行不认识 --theme，退出 2", () => {
    const h = renderHtml(SAMPLE, { source: "questionnaire.md" });
    assert.ok(h.includes('<html lang="zh-CN"><head>'));
    assert.equal(h.includes("data-theme"), false);
    assert.match(parseArgs(["render", "--theme", "b"]).error, /不认识的参数：--theme/);
    assert.match(parseArgs(["import", "--theme", "a"]).error, /不认识的参数：--theme/);
    assertInOrder(SAMPLE, h);
  });

  test("QH-38b 定稿的样式没被动：页面里的 DOM 和脚本、整段 CSS，和定稿之前的 Ant Design 版逐字相同（按哈希核对）", () => {
    const h = renderHtml(SAMPLE, { source: "questionnaire.md" });
    assert.equal(sha(strip(h)), "b7ef3e19b618c1d0e682f237"); // 加了末尾补充框、导出带项目标记（2026-12-23）后的页面
    assert.equal(sha(/<style>([\s\S]*?)<\/style>/.exec(h)[1]), "7df98023e1c292f699bf85cd");
    assert.equal(mdLite(["# 一", "", "- 甲", "", "我的答案：x"]), "<h1>一</h1>\n<ul><li>甲</li></ul>\n" + mdLite(["我的答案：x"]).replace(/^$/, ""));
    assert.equal(mdLite(["# 一", "", "段落", "", "## 二", "", "- 项"]), "<h1>一</h1>\n<p>段落</p>\n<h2>二</h2>\n<ul><li>项</li></ul>");
  });

  test("QH-39 自包含：CSS 和 HTML 里没有外部地址、外部字体、外部图片；CSP 不变；有粘性定位、焦点样式、窄屏和打印规则", () => {
    const h = renderHtml(SAMPLE, { source: "questionnaire.md" });
    // 只有页内锚点（href="#…"）；没有 http、协议相对地址、url()、@import、字体、图片、外链
    assert.equal(/https?:|\/\/[a-z]|url\(|@import|@font-face|<link |<img|src=|href="(?!#)/i.test(h.replace(/<script>[\s\S]*?<\/script>/, "")), false);
    assert.equal(/https?:|url\(|@import/.test(pageScript(h)), false);
    assert.ok(h.includes("default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"));
    const css = /<style>([\s\S]*?)<\/style>/.exec(h)[1];
    for (const need of ["position:sticky", ":focus-visible", "@media (max-width", "@media print", "[hidden]", "prefers-color-scheme:dark", "prefers-reduced-motion:reduce"]) assert.ok(css.includes(need), "缺 " + need);
    assert.equal((css.match(/\{/g) ?? []).length, (css.match(/\}/g) ?? []).length);
    assert.equal((h.match(/<style>/g) ?? []).length, 1);
  });

  test("QH-50 对比度：从样式里读出亮色、暗色两套颜色，小字配对 ≥ 4.5:1，图形 ≥ 3:1（只检查写成 #RRGGBB 的颜色）", () => {
    const css = /<style>([\s\S]*?)<\/style>/.exec(renderHtml(SAMPLE))[1];
    const vars = (text) => Object.fromEntries([...text.matchAll(/--([\w-]+):(#[0-9A-Fa-f]{6})\b/g)].map((m) => [m[1], m[2]]));
    const light = vars(/:root\{([^]*?)color-scheme:light;\s*\}/.exec(css)[1]);
    const darkBlock = /@media screen and \(prefers-color-scheme:dark\)\{\s*:root\{([^]*?)color-scheme:dark;/.exec(css)[1];
    const dark = { ...light, ...vars(darkBlock) };
    const lum = (hex) => {
      const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (x, y) => { const p = lum(x), q = lum(y); return (Math.max(p, q) + 0.05) / (Math.min(p, q) + 0.05); };
    const text = [["link", "bg"], ["link", "fill"], ["warn-text", "warn-bg"]];
    const nonText = [["ok", "ok-bg"]]; // 完成后的绿色对勾圆点（输入框边框沿用 Ant Design 的 #D9D9D9，不在检查范围）
    const got = (v, f, g) => (v[f] && v[g] ? ratio(v[f], v[g]) : 0);
    for (const [name, v] of [["亮色", light], ["暗色", dark]]) {
      for (const [f, g] of text) assert.ok(got(v, f, g) >= 4.5, name + " " + f + " 在 " + g + " 上只有 " + got(v, f, g).toFixed(2));
      for (const [f, g] of nonText) assert.ok(got(v, f, g) >= 3, name + " " + f + " 在 " + g + " 上只有 " + got(v, f, g).toFixed(2));
    }
    for (const k of ["btn", "btn-hover", "btn-active"]) assert.ok(ratio("#FFFFFF", light[k]) >= 4.5, "亮色 白字在 " + k + " 上只有 " + ratio("#FFFFFF", light[k]).toFixed(2)); // 完成按钮的白字
  });
});

describe("写回", () => {
  const id = parseDocument(SAMPLE, { source: "questionnaire.md" }).id;

  test("QH-20 往返：渲染 → 页面答案 → 写回；留空的有推荐题写成“按推荐（…）”，没有推荐的留空不动，别的字节不动", () => {
    const exp = answersFor(SAMPLE, (v) => { v["3"] = "能改，改完留痕"; v["9"] = "暂时不要"; }, { source: "questionnaire.md" });
    const r = applyAnswers(SAMPLE, exp, { source: "questionnaire.md" });
    assert.deepEqual(r.changed, ["1", "2", "3", "4", "6", "8", "9"]);
    assert.deepEqual(r.recommended, ["1", "2", "4", "6", "8"]);
    assert.deepEqual(r.same, ["7"]);
    assert.deepEqual(r.empty, ["5"]);
    const out = r.text.split("\n");
    const src = SAMPLE.split("\n");
    assert.equal(out.length, src.length);
    const diff = out.map((l, i) => [i, l]).filter(([i, l]) => l !== src[i]).map(([, l]) => l);
    assert.deepEqual(diff, [
      "我的答案：按推荐（只必填金额和分类，日期默认今天，备注选填）",
      "我的答案：按推荐（两条相同的记录（金额、分类相同、时间相差不到 1 分钟）只保留一条，并提示\"刚才那笔已经记过了\"）",
      "我的答案：能改，改完留痕",
      "- 我的答案：按推荐（删除后放进\"回收站\"保留 30 天，到期再彻底删除）",
      "| 1 | 每月预算超了要不要提醒 | 超 80% 时提醒一次。理由：不打扰 | 按推荐（超 80% 时提醒一次） |",
      "| 3 | 数据导出格式 | CSV | 按推荐（CSV） |",
      "| 4 | 要不要云同步 | | 暂时不要 |",
    ]);
    assert.equal(recAnswer("甲"), "按推荐（甲）");
    // 代码块里的假答案、没有推荐又没填的第 5 处、已有的“美元”都没动
    assert.ok(r.text.includes("我的答案：这一行在代码块里，不是答案位置"));
    assert.ok(r.text.includes("| 2 | 默认货币 | 人民币 | 美元 |"));
    // 同一份答案再写一次：不变
    const again = applyAnswers(r.text, exp, { source: "questionnaire.md" });
    assert.equal(again.text, r.text);
    assert.equal(again.changed.length, 0);
    assert.equal(parseDocument(r.text, { source: "questionnaire.md" }).id, id); // 答案不进指纹
    // 写回后再渲染：“按推荐（…）”是已有答案，照常显示在输入框里
    assert.equal(boxValues(renderHtml(r.text, { source: "questionnaire.md" }))[0], "按推荐（只必填金额和分类，日期默认今天，备注选填）");
  });

  test("QH-20b 已有的答案原样往返；清空自己写过的答案、而这题有推荐，就按推荐；没有推荐就不动", () => {
    const filled = SAMPLE.replace("我的答案：\n\n### 2.", "我的答案：只填金额\n\n### 2.").replace("| 4 | 要不要云同步 | | |", "| 4 | 要不要云同步 | | 先不要 |");
    const same = applyAnswers(filled, answersFor(filled, () => {}, { source: "questionnaire.md" }), { source: "questionnaire.md" });
    assert.deepEqual(same.same, ["1", "7", "9"]);
    assert.equal(same.recommended.length > 0, true); // 其余有推荐的留空题写成按推荐
    assert.ok(same.text.includes("我的答案：只填金额\n") && same.text.includes("| 4 | 要不要云同步 | | 先不要 |"));
    const cleared = applyAnswers(filled, answersFor(filled, (v) => { v["1"] = ""; v["9"] = ""; }, { source: "questionnaire.md" }), { source: "questionnaire.md" });
    assert.ok(cleared.text.includes("我的答案：按推荐（只必填金额和分类，日期默认今天，备注选填）"));
    assert.ok(cleared.text.includes("| 4 | 要不要云同步 | | 先不要 |")); // 没有推荐的清空不动
    assert.deepEqual(cleared.empty, ["3", "5", "9"]);
  });

  test("QH-21 每个输入框的字写回它自己的位置：多行答案用“> ”续行，表格单元格里的竖线和换行转义", () => {
    const exp = answersFor(SAMPLE, (v) => { v["3"] = "第一行\n第二行\n\n第四行"; v["8"] = "a|b\nc"; v["1"] = "改"; }, { source: "questionnaire.md" });
    const r = applyAnswers(SAMPLE, exp, { source: "questionnaire.md" });
    assert.ok(r.text.includes("我的答案：第一行\n> 第二行\n>\n> 第四行\n"));
    assert.ok(r.text.includes("| 3 | 数据导出格式 | CSV | a\\|b<br>c |"));
    assert.ok(r.text.includes("\n我的答案：改\n"));
    const back = parseDocument(r.text, { source: "questionnaire.md" });
    assert.equal(back.slots[2].existing, "第一行\n第二行\n\n第四行");
    assert.equal(back.slots[7].existing, "a|b\nc");
    // 再改一次多行答案：旧的续行被替换，不残留
    const exp2 = answersFor(r.text, (v) => { v["3"] = "只剩一行"; }, { source: "questionnaire.md" });
    const r2 = applyAnswers(r.text, exp2, { source: "questionnaire.md" });
    assert.ok(r2.text.includes("我的答案：只剩一行\n\n"));
    assert.equal(r2.text.includes("第二行"), false);
  });

  test("QH-22 CRLF 和 BOM 保持；加粗的“**我的答案：**”写回后仍可读", () => {
    const crlf = "\ufeff" + SAMPLE.replace(/\n/g, "\r\n");
    const exp = answersFor(crlf, (v) => { v["3"] = "能改"; }, { source: "questionnaire.md" });
    const r = applyAnswers(crlf, exp, { source: "questionnaire.md" });
    assert.ok(r.text.startsWith("\ufeff# "));
    assert.equal(r.text.includes("\n") && /(^|[^\r])\n/.test(r.text.slice(1)), false);
    assert.ok(r.text.includes("我的答案：能改\r\n"));
    const bold = "推荐：甲\n\n**我的答案：**\n";
    const b = applyAnswers(bold, answersFor(bold, () => {}), {});
    assert.equal(b.text, "推荐：甲\n\n**我的答案：** 按推荐（甲）\n");
    assert.equal(parseDocument(b.text).slots[0].existing, "按推荐（甲）");
  });

  test("QH-23 没有推荐又没回答的位置保持原样；占位答案不写；答案和已有的一样不算改动", () => {
    const exp = answersFor(SAMPLE, (v) => { v["5"] = "___"; }, { source: "questionnaire.md" });
    const r = applyAnswers(SAMPLE, exp, { source: "questionnaire.md" });
    assert.deepEqual(r.empty, ["3", "5", "9"]);
    assert.deepEqual(r.changed, ["1", "2", "4", "6", "8"]);
    const lines = r.text.split("\n");
    const src = SAMPLE.split("\n");
    for (const [i, l] of src.entries()) if (/^我的答案：$/.test(l) && !lines[i].startsWith("我的答案：按推荐")) assert.equal(lines[i], l);
    assert.ok(r.text.includes("### 3. 记错的账能改吗？改完要不要留痕？\n\n这题我没有把握替你定：它取决于你是只自己用，还是以后要和家人共用。\n\n我的答案：\n"));
    assert.ok(r.text.includes("推荐理由：这一行以\"推荐理由\"开头，不算推荐行。\n\n我的答案：\n"));
    assert.ok(r.text.includes("| 4 | 要不要云同步 | | |"));
  });

  test("QH-24 文档改过就拒绝，并说清楚是哪一处", () => {
    const exp = answersFor(SAMPLE, () => {}, { source: "questionnaire.md" });
    const edits = {
      "改了一个标题": SAMPLE.replace("### 3. 记错的账能改吗？改完要不要留痕？", "### 3. 记错的账能改吗？"),
      "改了推荐": SAMPLE.replace("只必填金额和分类", "只必填金额"),
      "删了一题": SAMPLE.replace("### 3. 记错的账能改吗？改完要不要留痕？\n\n这题我没有把握替你定：它取决于你是只自己用，还是以后要和家人共用。\n\n我的答案：\n\n", ""),
      "多了一题": SAMPLE.replace("## 二、四个小故事", "### 3.5 新题\n\n我的答案：\n\n## 二、四个小故事"),
      "表格里改了一格": SAMPLE.replace("| 3 | 数据导出格式 | CSV |", "| 3 | 数据导出格式 | JSON |"),
    };
    for (const [name, md] of Object.entries(edits)) {
      assert.throws(() => applyAnswers(md, exp, { source: "questionnaire.md" }), /问卷标识不符/, name);
    }
    assert.throws(() => applyAnswers(edits["改了一个标题"], exp, { source: "questionnaire.md" }), /第 3 处“我的想法”上面的内容（在“3\. 记错的账能改吗？”之后）在填写之后被改过/);
    assert.throws(() => applyAnswers(edits["多了一题"], exp, { source: "questionnaire.md" }), /填写内容有 9 处“我的想法”，现在的 md 有 10 处/);
    // 只改了答案不算改过文档
    assert.doesNotThrow(() => applyAnswers(SAMPLE.replace("| 2 | 默认货币 | 人民币 | 美元 |", "| 2 | 默认货币 | 人民币 | 欧元 |"), exp, { source: "questionnaire.md" }));
    // 别的文件名、别的章节
    assert.throws(() => applyAnswers(SAMPLE, exp, { source: "其他.md" }), /填写内容来自 questionnaire\.md，当前要的是 其他\.md/);
    // 结构不对
    for (const bad of [null, [], { ...exp, schema: "questionnaire-answers/1" }, { ...exp, answers: "x" }, { ...exp, answers: [{ id: "1", answer: "x" }] }, { ...exp, answers: [exp.answers[0], exp.answers[0]] }]) {
      assert.throws(() => applyAnswers(SAMPLE, bad, { source: "questionnaire.md" }), undefined, JSON.stringify(bad)?.slice(0, 60));
    }
    assert.match(validateAnswers({ ...exp, schema: "questionnaire-answers/1" }), /旧版页面/);
  });

  test("QH-25 --section 写回：章节外的内容逐字节不变，章节外的“我的答案：”不动", () => {
    const plan = "# 计划草案\n\n## 6. 外部服务\n\n- 甲\n\n我的答案：这是别的章节，别动\n\n## 7. 技术选型问卷\n\n### 1. 选哪个\n\n推荐：甲。理由：简单\n\n我的答案：\n\n### 2. 再选\n\n我的答案：\n\n## 8. 其他\n\n```\n我的答案：\n```\n";
    const opts = { source: "plan-draft.md", section: "技术选型问卷" };
    const exp = answersFor(plan, (v) => { v["2"] = "乙"; }, opts);
    assert.equal(exp.section, "技术选型问卷");
    const r = applyAnswers(plan, exp, opts);
    assert.equal(r.text, plan.replace("我的答案：\n\n### 2.", "我的答案：按推荐（甲）\n\n### 2.").replace("### 2. 再选\n\n我的答案：\n", "### 2. 再选\n\n我的答案：乙\n"));
    // 不带 --section 的答案拿来写整份文档：拒绝；反过来也一样
    assert.throws(() => applyAnswers(plan, exp, { source: "plan-draft.md" }), /问卷标识不符.*填写内容来自 plan-draft\.md「技术选型问卷」，当前要的是 plan-draft\.md/);
    assert.throws(() => applyAnswers(plan, answersFor(plan, () => {}, { source: "plan-draft.md" }), opts), /问卷标识不符/);
  });
});

describe("import 取答案", () => {
  const SRC = { source: "questionnaire.md" };
  const id = parseDocument(SAMPLE, SRC).id;
  const answers = (edit) => answersFor(SAMPLE, edit, SRC);
  const setup = (name) => {
    const root = join(dir, name);
    const md = write(name + "/docs/questionnaire.md", SAMPLE);
    mkdirSync(join(root, "Downloads"), { recursive: true });
    return { root, md, dl: join(root, "Downloads") };
  };
  const put = (file, obj, mtime) => {
    writeFileSync(file, typeof obj === "string" ? obj : JSON.stringify(obj));
    if (mtime) utimesSync(file, mtime, mtime);
  };

  test("QH-26 下载目录里取最新的匹配文件；写回、备份；再来一次没有变化", () => {
    const { root, md, dl } = setup("imp-newest");
    put(join(dl, "questionnaire-answers-" + id + "-20261222-090000.json"), answers((v) => { v["3"] = "旧答案"; }), 1000);
    put(join(dl, "questionnaire-answers-" + id + "-20261222-100000.json"), answers((v) => { v["3"] = "新答案"; }), 2000);
    put(join(dl, "questionnaire-answers-" + id + "-20261222-110000 (1).json"), "{坏的", 3000);
    put(join(dl, "other.json"), answers(() => {}), 4000); // 文件名不匹配，不认
    put(join(dl, "questionnaire-answers-ffffffffffff-x.json"), { ...answers(() => {}), questionnaireId: "ffffffffffff" }, 5000); // 别的问卷
    const r = runImport(md, { root, downloads: dl });
    assert.equal(r.code, 0, r.message);
    assert.match(r.message, /已写回 docs\/questionnaire\.md：改了 6 处（其中 5 处留空，已写成“按推荐（…）”），2 处没有推荐也没写、保持原样/);
    assert.match(r.message, /没有推荐也没写的有 2 处（第 5、9 处），需要你来定/);
    assert.match(r.message, /填写内容取自 questionnaire-answers-.*100000\.json/);
    const text = read(md);
    assert.ok(text.includes("我的答案：新答案"));
    assert.equal(text.includes("旧答案"), false);
    assert.equal(read(join(root, "local", "questionnaire.md.bak")), SAMPLE);
    // 写回后，这份问卷的填写文件（两个能用的、一个坏的，文件名都带这份问卷的标识）都收进 local/questionnaire-answers/；别的文件不动
    assert.match(r.message, /下载目录里这份问卷的 3 个填写文件已收进 local\/questionnaire-answers\/。/);
    assert.deepEqual(readdirSync(dl).sort(), ["other.json", "questionnaire-answers-ffffffffffff-x.json"]);
    assert.equal(readdirSync(join(root, "local", "questionnaire-answers")).length, 3);
    // 再来一次：下载目录里已经没有这份问卷的文件，用收好的那份写回，没有变化
    const kept = join(root, "local", "questionnaire-answers", "questionnaire-answers-" + id + "-20261222-100000.json");
    const again = runImport(md, { root, from: kept });
    assert.equal(again.code, 0);
    assert.match(again.message, /没有改动/);
    assert.equal(read(md), text);
    assert.equal(existsSync(kept), true); // --from 给的文件不挪
  });

  test("QH-27 找不到文件：报 1，说怎么办，md 和备份都不动", () => {
    const { root, md, dl } = setup("imp-none");
    let r = runImport(md, { root, downloads: dl });
    assert.equal(r.code, 1);
    assert.match(r.message, /没有 questionnaire-answers-\*\.json/);
    assert.match(r.message, /粘贴/);
    assert.equal(existsSync(join(root, "local", "questionnaire.md.bak")), false);
    r = runImport(md, { root, downloads: join(root, "不存在") });
    assert.equal(r.code, 1);
    assert.match(r.message, /下载目录读不到/);
    assert.equal(read(md), SAMPLE);
  });

  test("QH-28 标识不符：下载目录里只有别的问卷或坏文件时如实说；--from 给了别的问卷的答案也拒绝", () => {
    const { root, md, dl } = setup("imp-wrong");
    put(join(dl, "questionnaire-answers-a.json"), { ...answers(() => {}), questionnaireId: "111111111111" });
    put(join(dl, "questionnaire-answers-b.json"), "不是 JSON");
    const r = runImport(md, { root, downloads: dl });
    assert.equal(r.code, 1);
    assert.match(r.message, /2 个 questionnaire-answers-\*\.json，但没有一个能用（内容损坏 1 个，问卷标识不符 1 个/);
    assert.equal(read(md), SAMPLE);
    const direct = runImport(md, { root, from: join(dl, "questionnaire-answers-a.json") });
    assert.equal(direct.code, 1);
    assert.match(direct.message, /问卷标识（111111111111）和当前问卷（.*）不一致/);
    assert.equal(read(md), SAMPLE);
  });

  test("QH-29 文档在填写之后被改过：拒绝写回，说清楚哪一处，md 不动", () => {
    const { root, md } = setup("imp-changed");
    const exp = answers((v) => { v["3"] = "能改"; });
    writeFileSync(md, SAMPLE.replace("### 4. 删除一笔账之后能找回吗？", "### 4. 删除一笔账之后还能找回吗？"));
    const before = read(md);
    const r = runImport(md, { root, useStdin: true, stdin: () => JSON.stringify(exp) });
    assert.equal(r.code, 1);
    assert.match(r.message, /不一致/);
    assert.match(r.message, /第 4 处“我的想法”上面的内容/);
    assert.equal(read(md), before);
    assert.equal(existsSync(join(root, "local", "questionnaire.md.bak")), false);
  });

  test("QH-30 --from 和 --stdin；JSON 损坏、结构不对、旧版答案报 3 且不动 md", () => {
    const { root, md, dl } = setup("imp-from");
    const good = join(dl, "x.json");
    put(good, answers((v) => { v["3"] = "能改"; }));
    const bad = join(dl, "bad.json");
    put(bad, '{"schema": "questionnaire-answers/2", "questionnaireId": "' + id + '", "answers": [');
    let r = runImport(md, { root, from: bad });
    assert.equal(r.code, 3);
    assert.match(r.message, /不是合法的 JSON/);
    assert.match(r.message, /粘贴/);
    r = runImport(md, { root, useStdin: true, stdin: () => "{}" });
    assert.equal(r.code, 3);
    assert.match(r.message, /结构不对/);
    r = runImport(md, { root, useStdin: true, stdin: () => JSON.stringify({ ...answers(() => {}), schema: "questionnaire-answers/1" }) });
    assert.equal(r.code, 3);
    assert.match(r.message, /旧版页面/);
    r = runImport(md, { root, from: join(dl, "没有.json") });
    assert.equal(r.code, 1);
    assert.equal(read(md), SAMPLE);
    r = runImport(md, { root, useStdin: true, stdin: () => JSON.stringify(answers(() => {})) });
    assert.equal(r.code, 0, r.message);
    assert.match(r.message, /填写内容取自 标准输入/);
    assert.ok(read(md).includes("我的答案：按推荐（只必填金额和分类，日期默认今天，备注选填）"));
    writeFileSync(md, SAMPLE);
    r = runImport(md, { root, from: good });
    assert.equal(r.code, 0, r.message);
    assert.ok(read(md).includes("我的答案：能改"));
    assert.equal(runImport(md, { root, useStdin: true, stdin: () => "x".repeat(3 * 1024 * 1024) }).code, 3);
  });

  test("QH-31 写回后核对不过就不写（md 不动）", () => {
    const { root, md } = setup("imp-verify");
    // 答案里的 <br> 写进表格单元格后读回来会变成换行，对不上，必须拒绝而不是悄悄改样子
    const exp = answers((v) => { v["8"] = "a<br>b"; });
    const r = runImport(md, { root, useStdin: true, stdin: () => JSON.stringify(exp) });
    assert.equal(r.code, 3);
    assert.match(r.message, /读回来对不上/);
    assert.equal(read(md), SAMPLE);
  });

  test("QH-32 默认下载目录：Windows 取 USERPROFILE，其余取家目录；findAnswerFile 同标识取最新", () => {
    assert.equal(defaultDownloads({ platform: "win32", env: { USERPROFILE: "C:\\Users\\某人" }, home: "/h" }), join("C:\\Users\\某人", "Downloads"));
    assert.equal(defaultDownloads({ platform: "darwin", env: { USERPROFILE: "x" }, home: "/Users/a" }), join("/Users/a", "Downloads"));
    assert.equal(defaultDownloads({ platform: "linux", env: {}, home: "/home/a" }), join("/home/a", "Downloads"));
    const { root, md, dl } = setup("imp-env");
    mkdirSync(join(root, "home", "Downloads"), { recursive: true });
    put(join(root, "home", "Downloads", "questionnaire-answers-1.json"), answers(() => {}));
    const r = runImport(md, { root, platform: "linux", env: {}, home: join(root, "home") });
    assert.equal(r.code, 0, r.message);
    put(join(dl, "questionnaire-answers-a.json"), { ...answers(() => {}), createdAt: "a" }, 1000);
    put(join(dl, "questionnaire-answers-b.json"), { ...answers(() => {}), createdAt: "b" }, 3000);
    put(join(dl, "questionnaire-answers-c.json"), { ...answers(() => {}), createdAt: "c" }, 2000);
    const f = findAnswerFile(dl, id);
    assert.equal(f.ok, true);
    assert.equal(f.json.createdAt, "b");
    assert.equal(f.matched, 3);
  });
});

describe("render 与命令行", () => {
  test("QH-33 runRender：默认输出到 local/，--open 用注入的 openFile；打不开返回 3 但页面在；没有答案位置报 1", () => {
    const root = join(dir, "render-open");
    const md = write("render-open/docs/questionnaire.md", SAMPLE);
    const calls = [];
    let r = runRender(md, { root, open: true, openFileFn: (file, o) => { calls.push([file, o.root]); return { code: 0, message: "已打开：questionnaire.html" }; } });
    assert.equal(r.code, 0, r.message);
    assert.match(r.message, /已生成填写页：local\/questionnaire\.html（9 处“我的想法”，其中表格里 4 处）问卷标识：[0-9a-f]{12}/);
    assert.equal(calls.length, 1);
    assert.ok(calls[0][0].endsWith("questionnaire.html"));
    assert.equal(existsSync(join(root, "local", "questionnaire.html")), true);
    assert.equal(read(join(root, "local", "questionnaire.html")), renderHtml(SAMPLE, { source: "questionnaire.md", sourceLabel: "docs/questionnaire.md", project: projectKey(root) }));
    r = runRender(md, { root, open: true, openFileFn: () => ({ code: 3, message: "没有图形界面，打不开" }) });
    assert.equal(r.code, 3);
    assert.ok(r.file.endsWith("questionnaire.html"));
    assert.equal(runRender(join(dir, "不存在.md"), { root }).code, 1);
    const none = write("render-open/docs/none.md", "# 没有\n\n只有说明。\n");
    r = runRender(none, { root });
    assert.equal(r.code, 1);
    assert.match(r.message, /没找到“我的想法：”/);
    r = runRender(md, { root, section: "没有这章" });
    assert.equal(r.code, 1);
    assert.match(r.message, /没有标题含“没有这章”的章节/);
  });

  test("QH-34 parseArgs", () => {
    assert.deepEqual(parseArgs(["render", "a.md", "--out", "o.html", "--open"]), { sub: "render", positional: ["a.md"], open: true, useStdin: false, out: "o.html" });
    assert.equal(parseArgs(["import", "--stdin"]).useStdin, true);
    assert.equal(parseArgs(["import", "--from", "a.json"]).from, "a.json");
    assert.equal(parseArgs(["render", "--section", "技术选型", "--title", "t"]).section, "技术选型");
    for (const bad of [[], ["x"], ["render", "--bogus"], ["render", "--out"], ["render", "--from", "a"], ["import", "--open"], ["import", "--from", "a", "--stdin"], ["render", "a", "b"], ["import", "--title", "t"], ["render", "--theme", "b"], ["render", "--theme"], ["import", "--theme", "a"]]) {
      assert.ok(parseArgs(bad).error, JSON.stringify(bad));
    }
  });

  // 真实命令行：把脚本复制进一个临时项目的 .ai/bin/，在那里运行（根目录由脚本位置决定）
  function project(name) {
    const root = join(dir, name);
    mkdirSync(join(root, ".ai", "bin"), { recursive: true });
    for (const f of ["questionnaire-html.mjs", "open-file.mjs"]) copyFileSync(join(binDir, f), join(root, ".ai", "bin", f));
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "questionnaire.md"), SAMPLE);
    mkdirSync(join(root, "Downloads"), { recursive: true });
    return root;
  }
  const cli = (root, args, input) => spawnSync(process.execPath, [join(root, ".ai", "bin", "questionnaire-html.mjs"), ...args], { cwd: root, encoding: "utf8", input });

  test("QH-35 命令行全流程：render → 页面答案 JSON → import（--stdin 和下载目录）→ 再 render 再 import 无变化", () => {
    const root = project("cli-flow");
    let r = cli(root, ["render"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /已生成填写页：local\/questionnaire\.html/);
    const html = read(join(root, "local", "questionnaire.html"));
    assertInOrder(SAMPLE, html);
    const model = pageLogic(pageData(html));
    const values = Object.fromEntries(model.slots.map((s) => [s.id, s.value]));
    values["3"] = "能改，改完留痕";
    const exp = model.buildExport(values, NOW);
    r = cli(root, ["import", "--stdin"], JSON.stringify(exp));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /已写回 docs\/questionnaire\.md：改了 6 处/);
    const md1 = read(join(root, "docs", "questionnaire.md"));
    assert.ok(md1.includes("我的答案：能改，改完留痕"));
    assert.equal(read(join(root, "local", "questionnaire.md.bak")), SAMPLE);
    // 写回后再 render：已有答案进输入框，指纹不变，所以刚才的答案文件还能用
    assert.equal(cli(root, ["render"]).status, 0);
    const html2 = read(join(root, "local", "questionnaire.html"));
    assert.equal(pageData(html2).id, pageData(html).id);
    assert.equal(boxValues(html2)[2], "能改，改完留痕");
    // 下载目录自动找
    writeFileSync(join(root, "docs", "questionnaire.md"), SAMPLE);
    writeFileSync(join(root, "Downloads", "questionnaire-answers-" + exp.questionnaireId + "-x.json"), JSON.stringify(exp));
    r = cli(root, ["import", "--downloads", "Downloads"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(join(root, "docs", "questionnaire.md")), md1);
    r = cli(root, ["import", "--stdin"], JSON.stringify(exp));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /没有改动/);
    r = cli(root, ["import", "--downloads", "Downloads", "--from", "没有.json"]);
    assert.equal(r.status, 1);
  });

  test("QH-36 命令行：用法错误退出 2；import 找不到文件退出 1；文档改过退出 1", () => {
    const root = project("cli-usage");
    assert.equal(cli(root, []).status, 2);
    assert.equal(cli(root, ["render", "--bogus"]).status, 2);
    const th = cli(root, ["render", "--theme", "b"]);
    assert.equal(th.status, 2);
    assert.match(th.stderr, /不认识的参数：--theme/);
    assert.equal(th.stderr.includes("--theme a|b"), false);
    let r = cli(root, ["import", "--downloads", "Downloads"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /粘贴/);
    assert.equal(cli(root, ["render", "docs/没有.md"]).status, 1);
    const exp = answersFor(SAMPLE, () => {}, { source: "questionnaire.md" });
    writeFileSync(join(root, "docs", "questionnaire.md"), SAMPLE.replace("默认货币", "默认币种"));
    r = cli(root, ["import", "--stdin"], JSON.stringify(exp));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /文档在填写之后被改过|上面的内容/);
  });

  test("QH-37 脚本页眉写了用法和退出码；只用标准库；不含 eval；页面里没有单选按钮或旧的卡片逻辑", () => {
    const text = read(join(binDir, "questionnaire-html.mjs"));
    assert.match(text.split("\n").slice(0, 20).join("\n"), /退出码/);
    assert.match(text, /node \.ai\/bin\/questionnaire-html\.mjs render/);
    for (const m of text.matchAll(/^import .* from "([^"]+)";$/gm)) assert.match(m[1], /^(node:|\.\/open-file\.mjs$)/, m[1]);
    assert.equal(/\beval\(|new Function\(|child_process/.test(text), false);
    assert.equal(/type=\\?"radio|allRecommended|data-act|querySelectorAll\("\[data-id\]"\)/.test(text), false);
    assert.equal(/--theme|THEME|data-theme|pageBootA|renderBodyA/.test(text), false); // 样式只有一种，没有主题开关
  });
});

describe("末尾的补充框（补充想法）", () => {
  const MD = "# 问卷\n\n### 1. 先做哪一块\n\n推荐方案：先做记一笔账。\n\n我的想法：\n";
  const exportOf = (md, extra, opts = {}) => {
    const model = pageLogic(pageData(renderHtml(md, opts)));
    return model.buildExport(Object.fromEntries(model.slots.map((s) => [s.id, s.value])), NOW, extra);
  };

  test("QH-60 每个页面最下面都有补充框：在原文之后、提示之前；不算答案位置，不影响进度和问卷标识", () => {
    const h = renderHtml(MD);
    assert.match(h, /<div class="slot extra"><label for="a-extra"><strong>还有想补充的吗？<\/strong><\/label><div class="extra-hint" id="h-extra">[^<]*补充想法[^<]*<\/div><textarea id="a-extra" rows="4" aria-describedby="h-extra" placeholder="想到什么写什么"><\/textarea><\/div>\n<div id="warn"/);
    assert.equal((h.match(/data-slot="/g) ?? []).length, 1);
    assert.equal(h.indexOf('id="a-extra"') > h.indexOf('id="a-1"'), true);
    assert.equal(parseDocument(MD).id, parseDocument(MD + "\n## 补充想法\n\n再加一个导出功能\n").id);
    assert.equal(/<textarea id="a-extra"[^>]*data-slot/.test(h), false);
  });

  test("QH-61 导出带 extra；写回时在文末新建“## 补充想法”，同一份再写一次不变；标识不变", () => {
    const exp = exportOf(MD, "  再加一个导出功能\n# 不是标题  ");
    assert.equal(exp.extra, "再加一个导出功能\n# 不是标题");
    const r = applyAnswers(MD, exp);
    assert.equal(r.extraChanged, true);
    assert.equal(r.text, MD.replace("我的想法：\n", "我的想法：按推荐（先做记一笔账）\n") + "\n## 补充想法\n\n再加一个导出功能\n\\# 不是标题\n");
    const d = parseDocument(r.text);
    assert.equal(d.id, parseDocument(MD).id);
    assert.equal(d.extra.existing, "再加一个导出功能\n# 不是标题");
    // 下次打开：补充框里带着上次写的，那一节不在正文里重复显示
    const h = renderHtml(r.text);
    assert.match(h, /<textarea id="a-extra"[^>]*>再加一个导出功能\n# 不是标题<\/textarea>/);
    assert.equal(/<h2>补充想法<\/h2>/.test(h), false);
    // 同一份再写一次：不变
    const again = applyAnswers(r.text, exportOf(r.text, "再加一个导出功能\n# 不是标题"));
    assert.equal(again.text, r.text);
    assert.equal(again.extraChanged, false);
    // 改了补充：替换那一节，不新增第二节
    const changed = applyAnswers(r.text, exportOf(r.text, "改成先做统计"));
    assert.equal(changed.text.split("## 补充想法").length - 1, 1);
    assert.ok(changed.text.endsWith("## 补充想法\n\n改成先做统计\n"));
  });

  test("QH-62 补充框留空：md 里的补充想法不动；没有补充想法也不新建；旧页面导出的 JSON 没有 extra 也照常写回", () => {
    const withExtra = MD + "\n## 补充想法\n\n原来写的\n";
    assert.equal(applyAnswers(withExtra, exportOf(withExtra, "")).text.endsWith("## 补充想法\n\n原来写的\n"), true);
    assert.equal(applyAnswers(MD, exportOf(MD, "")).text.includes("补充想法"), false);
    const old = exportOf(MD, "");
    delete old.extra;
    assert.equal(applyAnswers(MD, old).extraChanged, false);
    assert.match(validateAnswers({ ...old, extra: 3 }), /extra/);
  });

  test("QH-63 CRLF、文件末尾没有换行、--section 在中间的章节：补充想法写在对的位置，行尾一致", () => {
    const crlf = MD.replace(/\n/g, "\r\n");
    const r1 = applyAnswers(crlf, exportOf(crlf, "甲\n乙"));
    assert.ok(r1.text.endsWith("\r\n\r\n## 补充想法\r\n\r\n甲\r\n乙\r\n"));
    assert.equal(/[^\r]\n/.test(r1.text), false);
    const noNl = MD.replace(/\n$/, "");
    const r2 = applyAnswers(noNl, exportOf(noNl, "甲"));
    assert.ok(r2.text.endsWith("我的想法：按推荐（先做记一笔账）\n\n## 补充想法\n\n甲"));
    const sec = "# 方案\n\n## 技术选型问卷\n\n### 1. 数据库\n\n推荐方案：SQLite。\n\n我的想法：\n\n## 附录\n\n别动这里\n";
    const opts = { section: "技术选型问卷" };
    const r3 = applyAnswers(sec, exportOf(sec, "以后可能换", opts), opts);
    assert.equal(r3.text, "# 方案\n\n## 技术选型问卷\n\n### 1. 数据库\n\n推荐方案：SQLite。\n\n我的想法：按推荐（SQLite）\n\n### 补充想法\n\n以后可能换\n\n## 附录\n\n别动这里\n");
    assert.equal(parseDocument(r3.text, opts).extra.existing, "以后可能换");
  });

  test("QH-64 页面脚本：点“完成”导出的文件里带着补充框的字", async () => {
    const h = renderHtml(MD);
    const b = boot(h);
    b.ids["a-extra"] = { value: "  想加夜间模式 " };
    b.ids["btn-done"].handlers.click[0]();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(JSON.parse(b.written[0].text).extra, "想加夜间模式");
  });

  test("QH-65 import 命令：只改了补充想法也写回，并说明写进了哪一节", () => {
    const d = join(dir, "extra-cli");
    mkdirSync(join(d, "docs"), { recursive: true });
    const md = join(d, "docs", "questionnaire.md");
    writeFileSync(md, MD.replace("我的想法：\n", "我的想法：同意\n"));
    const exp = exportOf(readFileSync(md, "utf8"), "再想想配色", { source: "questionnaire.md" });
    const f = join(d, "a.json");
    writeFileSync(f, JSON.stringify(exp));
    const r = runImport("docs/questionnaire.md", { root: d, cwd: d, from: f });
    assert.equal(r.code, 0, r.message);
    assert.match(r.message, /补充想法写进了末尾的“补充想法”一节/);
    assert.ok(readFileSync(md, "utf8").endsWith("## 补充想法\n\n再想想配色\n"));
  });
});

describe("写回后收拾下载目录", () => {
  test("QH-70 同一项目、同一文档的旧版本（问卷标识不同）也收走；别的项目、别的文档、旧页面没有项目标记的不动；同名不覆盖", () => {
    const root = join(dir, "tidy");
    const dl = join(dir, "tidy-dl");
    mkdirSync(join(root, "docs"), { recursive: true });
    mkdirSync(dl, { recursive: true });
    const md = join(root, "docs", "questionnaire.md");
    writeFileSync(md, SAMPLE);
    const cur = parseDocument(SAMPLE, { source: "questionnaire.md" }).id;
    const key = projectKey(root);
    const j = (o) => JSON.stringify({ schema: "questionnaire-answers/2", questionnaireId: "aaaaaaaaaaaa", source: "questionnaire.md", section: "", answers: [], ...o });
    writeFileSync(join(dl, "questionnaire-answers-aaaaaaaaaaaa-1.json"), j({ project: key })); // 本项目这份文档改过之前的旧版本：收
    writeFileSync(join(dl, "questionnaire-answers-bbbbbbbbbbbb-1.json"), j({ project: "0123456789ab" })); // 别的项目：不动
    writeFileSync(join(dl, "questionnaire-answers-cccccccccccc-1.json"), j({ project: key, source: "plan-draft.md", section: "技术选型问卷" })); // 本项目别的文档：不动
    writeFileSync(join(dl, "questionnaire-answers-dddddddddddd-1.json"), j({})); // 旧页面下载的，没有项目标记：不动
    writeFileSync(join(dl, "questionnaire-answers-" + cur + "-1.json"), "{}"); // 文件名带当前标识：收
    mkdirSync(join(root, "local", "questionnaire-answers"), { recursive: true });
    writeFileSync(join(root, "local", "questionnaire-answers", "questionnaire-answers-" + cur + "-1.json"), "已有同名"); // 同名不覆盖
    const t = tidyDownloads(dl, { id: cur, project: key, source: "questionnaire.md", section: "", root });
    assert.equal(t.moved, 2);
    assert.deepEqual(readdirSync(dl).sort(), ["questionnaire-answers-bbbbbbbbbbbb-1.json", "questionnaire-answers-cccccccccccc-1.json", "questionnaire-answers-dddddddddddd-1.json"]);
    assert.deepEqual(readdirSync(join(root, "local", "questionnaire-answers")).sort(), ["questionnaire-answers-" + cur + "-1-2.json", "questionnaire-answers-" + cur + "-1.json", "questionnaire-answers-aaaaaaaaaaaa-1.json"].sort());
    assert.equal(read(join(root, "local", "questionnaire-answers", "questionnaire-answers-" + cur + "-1.json")), "已有同名");
    // 下载目录读不到：什么都不做
    assert.deepEqual(tidyDownloads(join(dir, "没有这个目录"), { id: cur, project: key, source: "questionnaire.md", section: "", root }).moved, 0);
  });

  test("QH-71 页面导出带项目标记（只是哈希，不含路径）；runRender 写进页面", () => {
    const root = join(dir, "tidy-render");
    const key = projectKey(root);
    assert.match(key, /^[0-9a-f]{12}$/);
    assert.equal(key.includes("tidy"), false);
    const model = pageLogic(pageData(renderHtml(SAMPLE, { project: key })));
    assert.equal(model.buildExport({}, NOW, "").project, key);
    assert.equal(pageLogic(pageData(renderHtml(SAMPLE))).buildExport({}, NOW, "").project, "");
  });
});

describe("下载位置：系统“下载”文件夹被挪到别的盘、浏览器自己设了下载位置", () => {
  const GUID = "{374DE290-123F-4565-9164-39C4925E467B}";
  const reg = (stdout, status = 0) => () => ({ status, stdout });

  test("QH-80 windowsDownloadsDir：读注册表那一项，展开 %USERPROFILE%；GBK 输出也能解；查不到返回空", () => {
    const calls = [];
    const spawn = (cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stdout: Buffer.from("\r\nHKEY_CURRENT_USER\\...\r\n    " + GUID + "    REG_EXPAND_SZ    %USERPROFILE%\\Downloads\r\n\r\n") }; };
    assert.equal(windowsDownloadsDir({ env: { UserProfile: "C:\\Users\\某人" }, spawn }), "C:\\Users\\某人\\Downloads");
    assert.equal(calls[0][0], "reg");
    assert.deepEqual(calls[0].slice(1, 2), ["query"]);
    assert.ok(calls[0].includes(GUID));
    const gbk = Buffer.concat([Buffer.from("    " + GUID + "    REG_SZ    D:\\"), Buffer.from([0xcf, 0xc2, 0xd4, 0xd8]), Buffer.from("\r\n")]);
    assert.equal(windowsDownloadsDir({ env: {}, spawn: reg(gbk) }), "D:\\下载");
    assert.equal(windowsDownloadsDir({ env: {}, spawn: reg(Buffer.from(""), 1) }), "");
    assert.equal(windowsDownloadsDir({ env: {}, spawn: () => { throw new Error("没有 reg"); } }), "");
  });

  test("QH-81 browserDownloadDirs：只取 Chrome、Edge（Default 和 Profile N）、Firefox 的下载位置；读不到、坏的跳过", () => {
    const base = join(dir, "browsers");
    const put = (rel, text) => { mkdirSync(join(base, rel, ".."), { recursive: true }); writeFileSync(join(base, rel), text); };
    put("local/Google/Chrome/User Data/Default/Preferences", JSON.stringify({ download: { default_directory: "E:\\浏览器下载" }, other: { secret: "x" } }));
    put("local/Google/Chrome/User Data/System Profile/Preferences", JSON.stringify({ download: { default_directory: "X:\\不该读" } }));
    put("local/Microsoft/Edge/User Data/Profile 1/Preferences", JSON.stringify({ download: { default_directory: "F:\\Edge" } }));
    put("local/Microsoft/Edge/User Data/Default/Preferences", "{坏的");
    put("roaming/Mozilla/Firefox/Profiles/abc.default/prefs.js", 'user_pref("browser.download.dir", "G:\\\\火狐");\n');
    const got = browserDownloadDirs({ env: { LOCALAPPDATA: join(base, "local"), APPDATA: join(base, "roaming") } });
    assert.deepEqual(got.sort(), ["E:\\浏览器下载", "F:\\Edge", "G:\\火狐"].sort());
    assert.deepEqual(browserDownloadDirs({ env: {} }), []);
  });

  test("QH-82 downloadDirs：Windows 依次是注册表位置、USERPROFILE\\Downloads、浏览器位置，去重不分大小写；别的系统只有 ~/Downloads", () => {
    const env = { USERPROFILE: "C:\\Users\\a" };
    assert.deepEqual(downloadDirs({ platform: "win32", env, home: "/h", regDownloads: () => "D:\\Downloads" }), ["D:\\Downloads", join("C:\\Users\\a", "Downloads")]);
    assert.deepEqual(downloadDirs({ platform: "win32", env, home: "/h", regDownloads: () => "c:\\users\\A\\downloads" }), ["c:\\users\\A\\downloads"]);
    assert.deepEqual(downloadDirs({ platform: "linux", env: {}, home: "/home/a", regDownloads: () => { throw new Error("不该调"); } }), [join("/home/a", "Downloads")]);
  });

  test("QH-83 runImport：文件在另一个下载位置也能找到并写回、收进 local/；都找不到时列出找过的位置，并说先问使用者文件存在哪", () => {
    const root = join(dir, "multi-dl");
    mkdirSync(join(root, "docs"), { recursive: true });
    const md = join(root, "docs", "questionnaire.md");
    writeFileSync(md, SAMPLE);
    const other = join(dir, "multi-dl-D", "Downloads");
    const profile = join(dir, "multi-dl-C");
    mkdirSync(other, { recursive: true });
    mkdirSync(join(profile, "Downloads"), { recursive: true });
    const exp = answersFor(SAMPLE, () => {}, { source: "questionnaire.md" });
    const opts = { root, platform: "win32", env: { USERPROFILE: profile }, regDownloads: () => other };
    let r = runImport(md, opts);
    assert.equal(r.code, 1);
    assert.match(r.message, /找过的下载位置（.*multi-dl-D.*、.*multi-dl-C.*）里都没有/);
    assert.match(r.message, /先问使用者浏览器把文件存在哪个文件夹/);
    writeFileSync(join(other, "questionnaire-answers-" + exp.questionnaireId + "-20261223-100000.json"), JSON.stringify(exp));
    r = runImport(md, opts);
    assert.equal(r.code, 0, r.message);
    assert.match(r.message, /填写内容取自 questionnaire-answers-/);
    assert.deepEqual(readdirSync(other), []);
    assert.equal(readdirSync(join(root, "local", "questionnaire-answers")).length, 1);
  });
});

// 本项目建得早，prompts/ 下没有头脑风暴提示词（main 维护类别也不收 prompts/），没有它时跳过这一条。
const explorePrompt = join(binDir, "..", "..", "prompts", "P-B1-explore.md");
describe("头脑风暴的短填写页：P-B1-explore 第 9 条", { skip: existsSync(explorePrompt) ? false : "项目里没有 prompts/P-B1-explore.md" }, () => {
  test("QH-84 照第 9 条写的短页（几个画面、一题有推荐、一题关于感受不写推荐）能做成填写页：没推荐的题提示要你来定，留空写回时保持原样并列出来", () => {
    const prompt = readFileSync(explorePrompt, "utf8");
    assert.ok(prompt.includes("docs/explore/pick-<N>.md"));
    assert.ok(prompt.includes("关于我自己的感受、给谁用、钱、公开不公开的题不写推荐"));
    const md = [
      "# 挑一个最近的",
      "",
      "1. 约个点，各在各家一起背。",
      "2. 谁先到谁点亮，后到的接着来。",
      "3. 几个人一起攒一个数。",
      "",
      "### 1. 哪个最近？不对的地方直接改",
      "",
      "推荐：2（你说过总凑不齐人）",
      "",
      "我的想法：",
      "",
      "### 2. 要是没人接，你心里会怎么想？",
      "",
      "我的想法：",
      "",
    ].join("\n");
    const doc = parseDocument(md, { source: "pick-1.md" });
    assert.equal(doc.slots.length, 2);
    assert.deepEqual(doc.slots.map((s) => s.rec), ["2（你说过总凑不齐人）", ""]);
    const html = renderHtml(md, { source: "pick-1.md" });
    assertInOrder(md, html);
    assert.match(html, /这题没有推荐，需要你来定/);
    const r = applyAnswers(md, answersFor(md, () => {}, { source: "pick-1.md" }), { source: "pick-1.md" });
    assert.deepEqual(r.recommended, ["1"]);
    assert.deepEqual(r.empty, ["2"]);
    assert.ok(r.text.includes("我的想法：按推荐（2（你说过总凑不齐人））"));
  });
});
