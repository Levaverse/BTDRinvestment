// 锁定 spec 的静态核对（M4B 2.4a）：名称写死、页面级歧义角色、靠拆字符串取控件、引用了名称表里没有的键、在别的区块里找 main。
// 用法（在仓库根运行）：node .ai/bin/spec-lint.mjs
// 扫描 e2e/acceptance/*.spec.ts（不含 delivered/）和 e2e/support/**/*.ts；名称表读 e2e/support/labels.md，不存在时读 docs/plan.md。
// 输出每个发现一行 `<路径>:<行> <规则> <提示>`，末行 `SPEC-LINT files=<n> findings=<n>`。
// 退出码：0 没有发现；1 有发现；2 分词失败或读不到文件。只用 Node 标准库；不联网、不写文件。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tokenize } from "./acceptance-lib.mjs";
import { parseLabelTable } from "./gen-labels.mjs";

const PAGE_ROLES = new Set([
  "alert", "status", "log", "marquee", "timer", "region", "navigation", "main", "banner", "contentinfo",
  "complementary", "form", "search", "dialog", "alertdialog", "progressbar",
]);
const TEXT_LOCATORS = new Set(["getByLabel", "getByText", "getByPlaceholder", "getByTitle", "getByAltText"]);
const HINT = {
  "literal-name": '界面名称从 labels 取（附录 B.4"界面名称表"）',
  "page-wide-role": "页面级角色会同时命中框架注入的节点（如路由播报器）：先限定区域（page.locator(\"main\").getByRole(…)）或带 name",
  "split-label": "不要靠拆字符串取多个控件，用 groups",
  "unknown-label": "名称表里没有这个键",
  "nested-main": "页面只有一个 main，它是顶层地标：在别的区块里找 main，任何正常页面都过不了。先 page.locator(\"main\") 限定，再往里找",
};

// CSS 选择器里 main 出现在一个区块类元素之内（后代或子代），例如 "section main"、"article > main"、"[role=region] main"、"dialog main"。
// 只认区块类的祖先（section、article、aside、nav、header、footer、form、dialog、带 role 的元素）：#root、div 这种包装层里的 main
// 仍是页面唯一的顶层 main，兄弟组合（header + main）也不算；引号里的文字和括号里的内容先去掉再看。
const SECTIONING = /^(?:section|article|aside|nav|header|footer|form|dialog|main)(?![\w-])|^\[role[=~|^$*]/i;
export function selectorNestsMain(selector) {
  const plain = String(selector).replace(/"[^"]*"|'[^']*'/g, '""').replace(/\([^()]*\)/g, "()");
  return plain.split(",").some((part) => {
    const tokens = part.trim().split(/\s*([>+~])\s*|\s+/).filter((item) => item !== undefined && item !== "");
    for (let index = 0; index < tokens.length; index++) {
      if (!/^main(?![\w-])/.test(tokens[index]) || index === 0) continue;
      let k = index - 1;
      if (tokens[k] === "+" || tokens[k] === "~") continue;
      if (tokens[k] === ">") k -= 1;
      for (let a = k; a >= 0; a--) {
        if (["+", "~", ">"].includes(tokens[a])) continue;
        if (SECTIONING.test(tokens[a])) return true;
      }
    }
    return false;
  });
}

const isPunct = (t, v) => t && t.type === "punct" && t.value === v;
const isId = (t, v) => t && t.type === "id" && (v === undefined || t.value === v);
const isLiteral = (t) => t && (t.type === "str" || t.type === "regex" || (t.type === "tpl" && !t.hasExpr));

// 与 open（"(" 的下标）配对的 ")" 的下标；找不到返回 tokens.length。
function closeOf(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i].type !== "punct") continue;
    if ("([{".includes(tokens[i].value)) depth++;
    else if (")]}".includes(tokens[i].value)) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length;
}

// 括号内有没有有效的 name：name、:、其后是非空 str、不含表达式的 tpl、regex，或 labels[…] 表达式。
function hasValidName(tokens, open, close) {
  for (let i = open + 1; i < close; i++) {
    if (!isId(tokens[i], "name") || !isPunct(tokens[i + 1], ":")) continue;
    const v = tokens[i + 2];
    if (!v) continue;
    if (v.type === "str" && v.value !== "") return true;
    if (v.type === "tpl" && !v.hasExpr && v.value.replace(/`/g, "") !== "") return true;
    if (v.type === "regex") return true;
    if (isId(v, "labels") && isPunct(tokens[i + 3], "[")) return true;
  }
  return false;
}

function hasLiteralName(tokens, open, close) {
  for (let i = open + 1; i < close; i++) {
    if (isId(tokens[i], "name") && isPunct(tokens[i + 1], ":") && isLiteral(tokens[i + 2]) &&
      !(tokens[i + 2].type !== "regex" && tokens[i + 2].value.trim() === "")) return true;
  }
  return false;
}

// 链式调用里 main 前面那一段（下标 close 是它的 ")"）是不是区块：.locator("<区块选择器>") 或 .getByRole("<区块角色>")。
// frameLocator、页面对象、弹窗这类接收者不算（它们里面的 main 就是那一页的顶层 main）。
const SECTION_ROLES = new Set(["region", "article", "complementary", "navigation", "banner", "contentinfo", "form", "dialog", "alertdialog", "main"]);
function chainedInSection(tokens, close) {
  let depth = 0;
  let open = -1;
  for (let k = close; k >= 0; k--) {
    if (tokens[k].type !== "punct") continue;
    if (")]}".includes(tokens[k].value)) depth++;
    else if ("([{".includes(tokens[k].value)) {
      depth--;
      if (depth === 0) {
        open = k;
        break;
      }
    }
  }
  const method = tokens[open - 1];
  if (open < 2 || method?.type !== "id" || !isPunct(tokens[open - 2], ".")) return false;
  const first = tokens[open + 1];
  if (method.value === "getByRole") return first?.type === "str" && SECTION_ROLES.has(first.value);
  if (method.value === "locator" && first?.type === "str") {
    const last = first.value.trim().split(/\s*[\s>+~]\s*/).filter(Boolean).at(-1) ?? "";
    return SECTIONING.test(last);
  }
  return false;
}

// 发现数组：[{ path, line, rule, hint }]。isSpec 为真时是锁定 spec（查 literal-name 与 page-wide-role）。
export function lintSource(path, src, { labelKeys = new Set(), hasLabels = false, isSpec = false } = {}) {
  const tokens = tokenize(src);
  const findings = [];
  const add = (line, rule) => findings.push({ path, line, rule, hint: HINT[rule] });
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (isPunct(t, ".") && tokens[i + 1]?.type === "id" && isPunct(tokens[i + 2], "(")) {
      const name = tokens[i + 1].value;
      const open = i + 2;
      const close = closeOf(tokens, open);
      if (isSpec && hasLabels && name === "getByRole" && hasLiteralName(tokens, open, close)) add(tokens[i + 1].line, "literal-name");
      if (isSpec && hasLabels && TEXT_LOCATORS.has(name) && isLiteral(tokens[open + 1]) &&
        (isPunct(tokens[open + 2], ",") || isPunct(tokens[open + 2], ")"))) add(tokens[i + 1].line, "literal-name");
      if (isSpec && name === "getByRole" && isId(tokens[i - 1], "page") && tokens[open + 1]?.type === "str" &&
        PAGE_ROLES.has(tokens[open + 1].value) && !hasValidName(tokens, open, close)) add(tokens[i + 1].line, "page-wide-role");
      if (name === "split" && tokens[open + 1]?.type === "str" && /\s\/|\/\s/.test(tokens[open + 1].value)) add(tokens[i + 1].line, "split-label");
      // main 只能在页面顶层找：选择器里嵌套的 main，或者接在别的定位结果后面（".locator(…).getByRole("main")"）的 main
      if (isSpec && name === "locator" && (tokens[open + 1]?.type === "str" || (tokens[open + 1]?.type === "tpl" && !tokens[open + 1].hasExpr)) &&
        selectorNestsMain(tokens[open + 1].value.replace(/^`|`$/g, ""))) add(tokens[i + 1].line, "nested-main");
      const mainHere = (name === "getByRole" && tokens[open + 1]?.type === "str" && tokens[open + 1].value === "main") ||
        (name === "locator" && tokens[open + 1]?.type === "str" && /^main(?![\w-])/.test(tokens[open + 1].value.trim()));
      if (isSpec && mainHere && isPunct(tokens[i - 1], ")") && chainedInSection(tokens, i - 1)) add(tokens[i + 1].line, "nested-main");
    }
    if (hasLabels && isId(t, "labels") && isPunct(tokens[i + 1], "[") && tokens[i + 2]?.type === "str" && !labelKeys.has(tokens[i + 2].value)) {
      add(t.line, "unknown-label");
    }
  }
  return findings;
}

function walk(dir, out, skip = () => false) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (skip(name)) continue;
    if (statSync(full).isDirectory()) walk(full, out, skip);
    else out.push(full);
  }
}

export function run(root = process.cwd()) {
  const lines = [];
  let hasLabels = false;
  let labelKeys = new Set();
  const frozen = join(root, "e2e/support/labels.md");
  const plan = join(root, "docs/plan.md");
  const source = existsSync(frozen) ? frozen : existsSync(plan) ? plan : null;
  if (source) {
    try {
      const table = parseLabelTable(readFileSync(source, "utf8"));
      hasLabels = table.found && table.rows.length > 0;
      labelKeys = new Set(table.rows.map((r) => r.key));
    } catch {
      return { code: 2, lines: ["SPEC-LINT 读不到名称表"] };
    }
  }
  if (!hasLabels) lines.push("SPEC-LINT note: 计划没有界面名称表，名称来源不查");

  const specs = [];
  const acceptance = join(root, "e2e/acceptance");
  if (existsSync(acceptance)) {
    for (const name of readdirSync(acceptance).sort()) {
      if (name.endsWith(".spec.ts") && statSync(join(acceptance, name)).isFile()) specs.push("e2e/acceptance/" + name);
    }
  }
  const supports = [];
  walk(join(root, "e2e/support"), supports);
  const support = supports.map((p) => p.slice(root.length + 1).replace(/\\/g, "/")).filter((p) => p.endsWith(".ts"));

  let files = 0;
  let findings = 0;
  for (const rel of [...specs, ...support]) {
    let src;
    try {
      src = readFileSync(join(root, rel), "utf8");
    } catch {
      return { code: 2, lines: [...lines, "SPEC-LINT 读不到 " + rel] };
    }
    let found;
    try {
      found = lintSource(rel, src, { labelKeys, hasLabels, isSpec: specs.includes(rel) });
    } catch (e) {
      return { code: 2, lines: [...lines, "SPEC-LINT 分词失败 " + rel + "：" + String(e.message).slice(0, 120)] };
    }
    files += 1;
    for (const f of found) {
      lines.push(f.path + ":" + f.line + " " + f.rule + " " + f.hint);
      findings += 1;
    }
  }
  lines.push("SPEC-LINT files=" + files + " findings=" + findings);
  return { code: findings > 0 ? 1 : 0, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, lines } = run();
  process.stdout.write(lines.join("\n") + "\n");
  process.exitCode = code;
}
