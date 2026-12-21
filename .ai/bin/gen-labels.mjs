// 用法：node .ai/bin/gen-labels.mjs [--plan docs/plan.md] [--frozen-file e2e/support/labels.md] [--out e2e/support/labels.ts] [--frozen | --check | --lint]
// 在仓库根目录运行。读计划里"界面名称表"一节（一行一个控件），E1 时冻结成 e2e/support/labels.md 并生成 e2e/support/labels.ts。
//   无开关：E1 用，解析计划、写出冻结副本与 labels.ts（冻结副本已存在且与计划不同则拒绝覆盖）
//   --frozen：E1 之后的名称勘误用，只读冻结副本、只重新生成 labels.ts
//   --lint：只校验计划里的名称表，不读不写输出文件（C3 自检）
//   --check：只在内存里比较，不写文件（pnpm acceptance、pnpm verify）
// 退出码：0 通过；1 发现问题；2 用法或环境错误（读不到文件、参数不对、路径不安全）。
// 只用 Node 标准库；不联网、不起子进程；只在当前目录下读写；写入目标经 safeWriteTarget，先在内存里渲染好，再在已验证的目录里排他创建随机名临时文件、写描述符、fsync、最后改名。
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { listHeadings, parseMarkdownTables, safeRelPath, safeWriteTarget } from "./acceptance-lib.mjs";

const USAGE =
  "Usage: gen-labels.mjs [--plan docs/plan.md] [--frozen-file e2e/support/labels.md] [--out e2e/support/labels.ts] [--frozen | --check | --lint]";
const TITLE = /界面名称表/;
const KEY = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*){1,4}$/;
const ROLE = /^[a-z]+$/;
const LANG_COL = /^名称（([a-z]{2}(?:-[A-Za-z]{2,4})?)）$/;
const MULTI = "一格只写一个控件：多个控件分行写，同组用同一个键前缀";

export const groupOf = (key) => key.slice(0, key.lastIndexOf("."));

// 一个名称格：反引号包住的去掉这一对（里面不再 trim）；— 或 - 表示该语言没有。→ { value } | { none: true } | { error }
function cellName(raw) {
  let v = raw;
  if (v.length >= 2 && v.startsWith("`") && v.endsWith("`")) v = v.slice(1, -1);
  if (v === "—" || v === "-") return { none: true };
  if (v === "") return { error: '名称为空：该语言没有就写"—"' };
  if (v !== v.trim()) return { error: "名称有首尾空白" };
  if (/\t/.test(v)) return { error: "名称含制表符" };
  if (/\s{2,}/.test(v)) return { error: "名称含连续两个空白" };
  if (/\s\/|\/\s/.test(v)) return { error: MULTI };
  return { value: v };
}

// → { found, headingLine, langs, rows: [{ key, role, names, position, line }], errors: [{ line, message }], sectionText }
export function parseLabelTable(planText) {
  const text = String(planText).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const result = { found: false, headingLine: 0, langs: [], rows: [], errors: [], sectionText: "" };
  const heads = listHeadings(text).filter((h) => TITLE.test(h.title));
  if (heads.length === 0) return result;
  result.found = true;
  result.headingLine = heads[0].line;
  const err = (line, message) => result.errors.push({ line, message });
  if (heads.length > 1) {
    err(heads[1].line, "名称表一节只能有一个");
    return result;
  }
  const lines = text.split("\n");
  const all = listHeadings(text);
  const idx = all.findIndex((h) => h.line === heads[0].line);
  const nextHead = all.slice(idx + 1).find((x) => x.level <= all[idx].level);
  const sectionEnd = nextHead ? nextHead.line - 1 : lines.length;
  const table = parseMarkdownTables(text).find((t) => t.headerLine > heads[0].line && t.headerLine <= sectionEnd);
  if (!table) {
    err(heads[0].line, "有名称表标题但没有表格");
    return result;
  }
  const last = table.rows.length ? table.rows[table.rows.length - 1].line : table.headerLine + 1;
  result.sectionText = lines.slice(heads[0].line - 1, last).join("\n");

  // 表头
  const col = { key: -1, role: -1, position: -1 };
  const langCols = [];
  const seen = new Set();
  table.header.forEach((name, i) => {
    const lang = LANG_COL.exec(name);
    if (name === "键" || name === "角色" || name === "位置") {
      const k = name === "键" ? "key" : name === "角色" ? "role" : "position";
      if (col[k] >= 0) err(table.headerLine, "列重复：" + name);
      else col[k] = i;
    } else if (lang) {
      if (seen.has(lang[1])) err(table.headerLine, "语言列重复：" + lang[1]);
      else {
        seen.add(lang[1]);
        langCols.push({ lang: lang[1], i });
      }
    } else {
      err(table.headerLine, "未知列：" + name);
    }
  });
  if (col.key < 0) err(table.headerLine, "缺列：键");
  if (col.role < 0) err(table.headerLine, "缺列：角色");
  if (langCols.length === 0) err(table.headerLine, "缺列：名称（<语言>）");
  if (result.errors.length) return result;
  result.langs = langCols.map((c) => c.lang);
  if (table.rows.length === 0) {
    err(table.headerLine, "名称表是空的");
    return result;
  }

  // 数据行
  const keys = new Map();
  const groups = new Map();
  for (const row of table.rows) {
    if (row.cells.length !== table.header.length) {
      err(row.line, `第 ${row.line} 行列数不对：表头 ${table.header.length} 列，这一行 ${row.cells.length} 列`);
      continue;
    }
    const key = row.cells[col.key];
    const role = row.cells[col.role];
    let ok = true;
    if (!KEY.test(key)) {
      err(row.line, `键不合规：${key}（小写英文点分，如 checkout.hkAddress.phone，2 到 5 段）`);
      ok = false;
    } else if (keys.has(key)) {
      err(row.line, `键重复：${key}（第 ${keys.get(key)} 行已有）`);
      ok = false;
    }
    if (!ROLE.test(role)) {
      err(row.line, `角色不合规：${role}（Playwright 的角色名，如 button、textbox；按文字找写 text）`);
      ok = false;
    }
    const names = {};
    for (const c of langCols) {
      const n = cellName(row.cells[c.i]);
      if (n.error) {
        err(row.line, `${key || "?"} 的 名称（${c.lang}）：${n.error}`);
        ok = false;
      } else if (!n.none) names[c.lang] = n.value;
    }
    if (ok && Object.keys(names).length === 0) {
      err(row.line, `${key} 至少一种语言要有名称`);
      ok = false;
    }
    if (!ok) continue;
    keys.set(key, row.line);
    // 同组同角色同名：任一语言相同即歧义
    const g = groupOf(key);
    const prior = groups.get(g) ?? [];
    for (const p of prior) {
      if (p.role === role && Object.keys(names).some((l) => p.names[l] !== undefined && p.names[l] === names[l])) {
        err(row.line, `${key} 与 ${p.key}：同组两个控件同角色同名，定位器会有歧义`);
        break;
      }
    }
    prior.push({ key, role, names });
    groups.set(g, prior);
    result.rows.push({ key, role, names, position: col.position >= 0 ? row.cells[col.position] : "", line: row.line });
  }
  return result;
}

// labels.ts 的内容：行按表格顺序，组按首次出现的顺序，语言按表头顺序，没有名称的语言不输出。
export function renderLabels(parsed) {
  const out = [];
  out.push("// 生成文件，不要手改。来源：e2e/support/labels.md（E1 时由计划的\"界面名称表\"一节冻结而来）；生成器：node .ai/bin/gen-labels.mjs");
  out.push("// 改名称：改 labels.md 里那一行，再运行 node .ai/bin/gen-labels.mjs --frozen，两个文件放在同一个提交里。");
  out.push("export const labels = {");
  const groups = new Map();
  for (const r of parsed.rows) {
    const names = parsed.langs.filter((l) => r.names[l] !== undefined).map((l) => `${JSON.stringify(l)}: ${JSON.stringify(r.names[l])}`);
    out.push(`  ${JSON.stringify(r.key)}: { role: ${JSON.stringify(r.role)}, name: { ${names.join(", ")} } },`);
    const g = groupOf(r.key);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(r.key);
  }
  out.push("} as const;");
  out.push("");
  out.push("export const groups = {");
  for (const [g, ks] of groups) out.push(`  ${JSON.stringify(g)}: [${ks.map((k) => JSON.stringify(k)).join(", ")}],`);
  out.push("} as const;");
  out.push("");
  out.push("export type LabelKey = keyof typeof labels;");
  return out.join("\n") + "\n";
}

// labels.md 的内容
export function renderFrozen(parsed) {
  return (
    '<!-- 冻结副本：来源 docs/plan.md 的"界面名称表"一节，E1 时由 node .ai/bin/gen-labels.mjs 生成。勘误改这个文件，再运行 node .ai/bin/gen-labels.mjs --frozen。 -->\n\n' +
    parsed.sectionText +
    "\n"
  );
}

// 两张表的内容是否相同（语言、键、角色、名称），返回不同的键的个数。
export function tableDiff(a, b) {
  const sig = (p) => new Map(p.rows.map((r) => [r.key, JSON.stringify([r.role, p.langs.map((l) => r.names[l] ?? null)])]));
  if (JSON.stringify(a.langs) !== JSON.stringify(b.langs)) {
    return new Set([...a.rows.map((r) => r.key), ...b.rows.map((r) => r.key)]).size || 1;
  }
  const sa = sig(a);
  const sb = sig(b);
  let n = 0;
  for (const k of new Set([...sa.keys(), ...sb.keys()])) if (sa.get(k) !== sb.get(k)) n++;
  return n;
}

function parseArgs(argv) {
  const o = { plan: "docs/plan.md", frozenFile: "e2e/support/labels.md", out: "e2e/support/labels.ts", mode: "default" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--plan" || a === "--frozen-file" || a === "--out") {
      const v = argv[++i];
      if (v === undefined) throw new Error("missing value for " + a);
      o[a === "--plan" ? "plan" : a === "--out" ? "out" : "frozenFile"] = v;
    } else if (a === "--frozen" || a === "--check" || a === "--lint") {
      if (o.mode !== "default") throw new Error("only one of --frozen, --check, --lint");
      o.mode = a.slice(2);
    } else {
      throw new Error("unknown argument: " + a);
    }
  }
  for (const k of ["plan", "frozenFile", "out"]) safeRelPath(o[k]);
  const norm = [o.plan, o.frozenFile, o.out].map((p) => posix.normalize(p));
  if (new Set(norm).size !== 3) throw new Error("--plan, --frozen-file and --out must be three different files");
  return o;
}

function readText(path) {
  return readFileSync(path, "utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

// 先把所有目标的临时文件写好，再逐个改名；任何一步出错，既有输出文件的字节不变。
// 临时文件：在已验证的目录里用随机名排他创建（O_CREAT|O_EXCL，能用时加 O_NOFOLLOW），写已打开的描述符，fsync 后再改名。
// 同名文件或符号链接/junction 已存在时创建失败（EEXIST），换随机名重试；重试用尽就报错，不会写入、也不会清理别人留下的同名文件。
const TEMP_TRIES = 8;
const randomSuffix = () => randomBytes(8).toString("hex");

function createTemp(abs, suffix) {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let last;
  for (let i = 0; i < TEMP_TRIES; i++) {
    const tmp = `${abs}.tmp-${suffix()}`;
    try {
      return { tmp, fd: openSync(tmp, flags, 0o644) };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      last = e;
    }
  }
  throw new Error("cannot create a temporary file next to " + abs + (last ? ": " + last.message : ""));
}

// suffix 只给测试注入固定后缀用；生产用 crypto.randomBytes。
export function writeAll(root, files, suffix = randomSuffix) {
  const temps = [];
  try {
    const targets = files.map((f) => ({ rel: f.rel, abs: safeWriteTarget(f.rel, root), content: f.content }));
    for (const t of targets) mkdirSync(dirname(t.abs), { recursive: true });
    for (const t of targets) {
      // 建目录之后再校验一次：目录若被换成指向仓库外的链接，这里拒绝
      safeWriteTarget(t.rel, root);
      const { tmp, fd } = createTemp(t.abs, suffix);
      temps.push({ tmp, abs: t.abs });
      try {
        const buf = Buffer.from(t.content, "utf8");
        for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off, buf.length - off);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    for (const t of temps) renameSync(t.tmp, t.abs);
  } catch (e) {
    for (const t of temps) rmSync(t.tmp, { force: true });
    throw e;
  }
}

function firstDiffLine(a, b) {
  const x = a.split("\n");
  const y = b.split("\n");
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return i + 1;
  return n;
}

// run(argv, root) → { code, lines }；不直接打印，便于测试。
export function run(argv, root = process.cwd()) {
  const lines = [];
  const say = (s) => lines.push(s);
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    say(e.message);
    say(USAGE);
    return { code: 2, lines };
  }
  const at = (rel) => `${root}/${rel}`;
  const report = (file, parsed) => {
    for (const e of parsed.errors) say(`${file}:${e.line} ${e.message}`);
    say(`LABELS errors=${parsed.errors.length}`);
    return { code: 1, lines };
  };
  let planText;
  try {
    planText = readText(at(o.plan));
  } catch {
    if (o.mode === "frozen") planText = null;
    else {
      say(`读不到计划：${o.plan}`);
      return { code: 2, lines };
    }
  }
  const noTable = () => say("LABELS none: 计划没有界面名称表，不生成");

  if (o.mode === "frozen") {
    let text;
    try {
      text = readText(at(o.frozenFile));
    } catch {
      say(`读不到冻结副本：${o.frozenFile}`);
      return { code: 2, lines };
    }
    const f = parseLabelTable(text);
    if (!f.found) {
      f.errors.push({ line: 1, message: '冻结副本里没有"界面名称表"一节' });
    }
    if (f.errors.length) return report(o.frozenFile, f);
    try {
      writeAll(root, [{ rel: o.out, content: renderLabels(f) }]);
    } catch (e) {
      say(`写不了 ${o.out}：${e.message}`);
      return { code: 2, lines };
    }
    say(`LABELS frozen written rows=${f.rows.length}`);
    return { code: 0, lines };
  }

  const plan = parseLabelTable(planText);

  if (o.mode === "lint") {
    if (!plan.found) {
      say("LABELS none: 计划没有界面名称表");
      return { code: 0, lines };
    }
    if (plan.errors.length) return report(o.plan, plan);
    say(`LABELS lint ok rows=${plan.rows.length}`);
    return { code: 0, lines };
  }

  const frozenExists = existsSync(at(o.frozenFile));
  const outExists = existsSync(at(o.out));

  if (o.mode === "check") {
    if (!plan.found) {
      if (!frozenExists && !outExists) {
        say("LABELS none: 计划没有界面名称表，e2e/support/ 下也没有生成件");
        return { code: 0, lines };
      }
      say("LABELS orphan: 计划没有界面名称表，但 e2e/support/ 下有生成件");
      return { code: 1, lines };
    }
    if (!frozenExists) {
      say(`LABELS missing: ${o.frozenFile} 不存在，先运行 node .ai/bin/gen-labels.mjs`);
      return { code: 1, lines };
    }
    let f;
    try {
      f = parseLabelTable(readText(at(o.frozenFile)));
    } catch {
      say(`读不到冻结副本：${o.frozenFile}`);
      return { code: 2, lines };
    }
    if (!f.found) f.errors.push({ line: 1, message: '冻结副本里没有"界面名称表"一节' });
    if (f.errors.length) return report(o.frozenFile, f);
    if (!outExists) {
      say(`LABELS missing: ${o.out} 不存在，先运行 node .ai/bin/gen-labels.mjs --frozen`);
      return { code: 1, lines };
    }
    let actual;
    try {
      actual = readFileSync(at(o.out), "utf8");
    } catch {
      say(`读不到：${o.out}`);
      return { code: 2, lines };
    }
    const expected = renderLabels(f);
    if (actual !== expected) {
      say(`LABELS drift line=${firstDiffLine(actual, expected)}: 改了冻结副本后要运行 node .ai/bin/gen-labels.mjs --frozen`);
      return { code: 1, lines };
    }
    const diff = plan.errors.length ? Math.max(1, tableDiff(plan, f)) : tableDiff(plan, f);
    if (diff > 0) say(`LABELS note: 计划里的名称表与冻结副本不同（${diff} 处）；勘误之后在 main 上把计划并回，不影响通过`);
    say(`LABELS ok rows=${f.rows.length}`);
    return { code: 0, lines };
  }

  // 无开关：E1
  if (!plan.found) {
    noTable();
    return { code: 0, lines };
  }
  if (plan.errors.length) return report(o.plan, plan);
  if (frozenExists) {
    let f = null;
    try {
      f = parseLabelTable(readText(at(o.frozenFile)));
    } catch {
      say(`读不到冻结副本：${o.frozenFile}`);
      return { code: 2, lines };
    }
    if (!f.found || f.errors.length || tableDiff(plan, f) > 0) {
      say("LABELS refuse: 冻结副本已存在且与计划不同；勘误请改冻结副本并运行 --frozen");
      return { code: 1, lines };
    }
  }
  try {
    writeAll(root, [
      { rel: o.frozenFile, content: renderFrozen(plan) },
      { rel: o.out, content: renderLabels(plan) },
    ]);
  } catch (e) {
    say(`写不了输出文件：${e.message}`);
    return { code: 2, lines };
  }
  say(`LABELS written rows=${plan.rows.length}`);
  return { code: 0, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, lines } = run(process.argv.slice(2));
  if (lines.length) process.stdout.write(lines.join("\n") + "\n");
  process.exit(code);
}
