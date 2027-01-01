// 密钥粘贴文件：要使用者填 API key、密码、令牌时，不叫他自己去开 .env.local，给他一个只要粘贴就行的文本文件。只用 Node 标准库和 git。
//   node .ai/bin/secret-paste.mjs new <名字>[=<一句说明和直达网址>] …   建好（或补全）local/secrets-paste.txt 并打开
//   node .ai/bin/secret-paste.mjs import                              把填了的值写进 .env.local，填完的从粘贴文件里去掉
//   new 加 --no-open 只建不打开。名字只能是大写字母、数字、下划线（如 TEST_API_KEY）。
// 粘贴文件已经在时，new 不动里面已有的内容，只补上还没有的名字。.env.local 里已经有值的名字，说明里会写"留空就不改"。
// 多行的私钥、证书：从 -----BEGIN 那一行粘到 -----END 那一行，import 整段认下，写成一行（双引号里 \n 表示换行，dotenv.mjs 读回来是原样）；没粘到 END 的不写。
// import：先用 git 确认 .env.local 和粘贴文件都不会被提交（确认不了就什么都不写）；同名的行就地替换、重复的删掉，其余行原样保留；
//   写完把 .env.local 锁成只有你能读（file-perm.mjs）；全部填完就删掉粘贴文件，还有空着的只留空着的那几项。
// 输出里只有名字和个数，永远不打印值；看不懂的行只报行号。AI 不要自己打开、读取或复述粘贴文件和 .env.local 的内容。
// 退出码：0 成功；1 没写（一个值都没填、确认不了不会被提交、值里同时有引号等）；2 用法错误；3 打不开文件（会给出完整路径）。
// 导入本文件没有副作用；为测试导出 PASTE_FILE、run()，可注入 open（打开文件）、lock（锁权限）、isIgnored（是否被 Git 忽略）。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lockFile } from "./file-perm.mjs";
import { openFile } from "./open-file.mjs";

export const PASTE_FILE = "local/secrets-paste.txt";
const ENV_FILE = ".env.local";
const NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

const HEADER = [
  "# 把每个值粘在等号后面（不用加引号），粘完按 Ctrl+S 保存，关掉这个文件，回对话说\"好了\"。",
  "# 这个文件只在你电脑上，不会提交；写进 .env.local 之后会自动删掉。AI 不会打开它，对话里也不会出现你填的值。",
  "# 暂时不知道去哪拿的，先空着就行。",
];

const USAGE = "用法：node .ai/bin/secret-paste.mjs new <名字>[=<说明>] … [--no-open] | import";

function splitLines(text) {
  const crlf = text.includes("\r\n");
  const body = text.replace(/^\uFEFF/, "");
  const lines = body.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return { lines, eol: crlf ? "\r\n" : "\n" };
}

const readText = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);

// 只看名字和"有没有值"，不把值交出去。
function envHasValue(root) {
  const text = readText(join(root, ENV_FILE));
  const has = new Set();
  if (text === null) return has;
  for (const line of splitLines(text).lines) {
    const m = LINE_RE.exec(line);
    if (m && unquote(m[2]).trim() !== "") has.add(m[1]);
  }
  return has;
}

function unquote(raw) {
  const v = raw.trim();
  if (v.length >= 2 && ((v[0] === "\"" && v.at(-1) === "\"") || (v[0] === "'" && v.at(-1) === "'"))) return v.slice(1, -1);
  return v;
}

// 多行的私钥、证书（-----BEGIN … 到 -----END …）：写成一行，双引号里用 \n 表示换行（dotenv 和 Next.js 读回来就是原来的多行）。
// 里面有双引号、反斜杠、$、反引号的不写（不是正常的私钥，多半粘错了）。
function pemValue(lines) {
  const value = lines.map((line) => line.trim()).join("\n");
  return /["\\$`]/.test(value) ? null : '"' + value + '"';
}
const PEM_BEGIN = /^-----BEGIN [A-Z0-9 ]+-----/;
const PEM_END = /-----END [A-Z0-9 ]+-----\s*$/;

// .env.local 里一行的值是不是开了引号没在这一行关上（dotenv 的多行值）：替换或删掉它时，后面接着的行一起去掉。
function opensQuote(raw) {
  const v = raw.trim();
  return v.length > 0 && "\"'`".includes(v[0]) && !v.slice(1).includes(v[0]);
}

// 写进 .env.local 的样子：普通字符原样；有空格、#、引号、$、反斜杠的加单引号；同时有单引号的不写（多半是粘错了）。
function envValue(value) {
  if (/^[^\s'"#$\\`]*$/.test(value)) return value;
  if (!value.includes("'")) return "'" + value + "'";
  return null;
}

function defaultIsIgnored(root, rel) {
  // 不加 --no-index：已被 Git 跟踪的文件算"不忽略"，这正是要挡住的情况。
  const r = spawnSync("git", ["check-ignore", "-q", "--", rel], { cwd: root, windowsHide: true });
  if (r.error || r.status === 128) return null;
  return r.status === 0;
}

function runNew(args, { root, open, lock }) {
  const noOpen = args.includes("--no-open");
  const items = [];
  for (const a of args.filter((x) => x !== "--no-open")) {
    const i = a.indexOf("=");
    const name = (i < 0 ? a : a.slice(0, i)).trim();
    const hint = i < 0 ? "" : a.slice(i + 1).replace(/[\r\n]+/g, " ").trim();
    if (!NAME_RE.test(name)) return { code: 2, message: "名字只能是大写字母、数字、下划线，并以字母开头：" + name + "\n" + USAGE };
    if (!items.some((x) => x.name === name)) items.push({ name, hint });
  }
  if (!items.length) return { code: 2, message: "至少给一个名字\n" + USAGE };
  const file = join(root, PASTE_FILE);
  const existing = readText(file);
  const { lines, eol } = existing === null ? { lines: [...HEADER], eol: "\n" } : splitLines(existing);
  const present = new Set(lines.map((l) => LINE_RE.exec(l)?.[1]).filter(Boolean));
  const inEnv = envHasValue(root);
  const added = [];
  for (const { name, hint } of items) {
    if (present.has(name)) continue;
    const note = [hint, inEnv.has(name) ? ".env.local 里已经有了，留空就不改" : ""].filter(Boolean).join("；");
    lines.push("", "# " + (note || name), name + "=");
    added.push(name);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.join(eol) + eol, "utf8");
  const locked = lock(file);
  const parts = [];
  parts.push(added.length ? `粘贴文件 ${PASTE_FILE} 要填 ${added.length} 个：${added.join("、")}。` : `粘贴文件 ${PASTE_FILE} 里已经有这些名字，没加新的。`);
  if (!locked.ok) parts.push("没能把粘贴文件设成只有你能读：" + locked.message + "。");
  if (noOpen) return { code: 0, message: parts.join("") };
  const o = open(file);
  if (o.code !== 0) return { code: 3, file: o.file ?? file, message: parts.join("") + "没能自动打开：" + o.message };
  parts.push("已打开。使用者填完保存、说\"好了\"之后，运行 node .ai/bin/secret-paste.mjs import。");
  return { code: 0, message: parts.join("") };
}

function runImport({ root, lock, isIgnored }) {
  const file = join(root, PASTE_FILE);
  const text = readText(file);
  if (text === null) return { code: 1, message: `没有粘贴文件 ${PASTE_FILE}：先运行 new。` };
  for (const rel of [ENV_FILE, PASTE_FILE]) {
    const ignored = isIgnored(root, rel);
    if (ignored !== true) {
      return { code: 1, message: ignored === null
        ? "确认不了 " + rel + " 会不会被提交（这里不是 git 仓库，或 git 不可用），什么都没写。"
        : rel + " 没被 .gitignore 忽略，写进去可能被提交：先把它加进 .gitignore，什么都没写。" };
    }
  }
  const { lines } = splitLines(text);
  const filled = new Map();
  const empty = [];
  const bad = [];
  const unsafe = [];
  const brokenPem = []; // 有 -----BEGIN 没有 -----END：没粘完整，不写
  const nextLine = [];
  let pem = null; // 正在收的多行私钥、证书：{ name, lines, ended }；ended 为真时已到 END，看下一行是不是证书链的下一段
  const finishPem = () => {
    const out = pemValue(pem.lines);
    if (out === null) unsafe.push(pem.name);
    else filled.set(pem.name, out);
    pem = null;
  };
  const take = (name, raw) => {
    const v = unquote(raw);
    if (PEM_BEGIN.test(v) && v.includes("-----END ")) {
      // 整段在一行里、用字面的 \n 分行（服务账号 JSON 里抄出来的那种）：拆开再按多行写
      const out = pemValue(v.split("\\n").map((part) => part.trim()).filter(Boolean));
      if (out === null) unsafe.push(name);
      else filled.set(name, out);
      return;
    }
    if (PEM_BEGIN.test(v)) {
      pem = { name, lines: [v], ended: false };
      return;
    }
    const out = envValue(unquote(raw));
    if (out === null) unsafe.push(name);
    else filled.set(name, out);
  };
  let lastEmpty = null; // 上一行是空着的"名字="：值粘到了下一行时，当作它的值
  lines.forEach((line, n) => {
    // 私钥还没到 END 就碰上一行"名字=值"（不是一行合法的 base64）：这一份没粘完整，那一行照常处理。
    const entry = LINE_RE.exec(line);
    if (pem?.ended) {
      // 到了 END：下一段非空行又是 BEGIN（证书链）就接着收，否则这一份收完，这一行照常处理
      if (line.trim() === "") return;
      if (PEM_BEGIN.test(line.trim())) {
        pem.lines.push(line.trim());
        pem.ended = PEM_END.test(line.trim());
        return;
      }
      finishPem();
    }
    if (pem && entry && NAME_RE.test(entry[1]) && !(/^[A-Za-z0-9+/]+={0,2}$/.test(line.trim()) && line.trim().length % 4 === 0)) {
      brokenPem.push(pem.name);
      pem = null;
    }
    if (pem) {
      if (line.trim() === "") {
        // 老式加密私钥、PGP 的头（Proc-Type:、DEK-Info: 这类）后面那一个空行要留着
        if (/^[A-Za-z][A-Za-z-]*:/.test(pem.lines.at(-1))) pem.lines.push("");
        return;
      }
      pem.lines.push(line.trim());
      if (PEM_END.test(line.trim())) pem.ended = true;
      return;
    }
    if (line.trim() === "" || line.trimStart().startsWith("#")) { lastEmpty = null; return; }
    const m = LINE_RE.exec(line);
    if (!m || !NAME_RE.test(m[1])) {
      if (lastEmpty && (!/\s/.test(line.trim()) || PEM_BEGIN.test(line.trim()))) { take(lastEmpty, line); nextLine.push(lastEmpty); }
      else bad.push(n + 1);
      lastEmpty = null;
      return;
    }
    lastEmpty = null;
    if (unquote(m[2]) === "") { empty.push(m[1]); lastEmpty = m[1]; return; }
    take(m[1], m[2]);
  });
  if (pem?.ended) finishPem();
  else if (pem) brokenPem.push(pem.name);
  const stillEmpty = [...new Set(empty)].filter((name) => !filled.has(name) && !unsafe.includes(name) && !brokenPem.includes(name));
  if (!filled.size) {
    const why = bad.length ? `；第 ${bad.join("、")} 行看不懂（应该是 名字=值）` : "";
    const u = unsafe.length ? `；${unsafe.join("、")} 的值里同时有单引号和别的特殊字符，没写（多半是多粘了东西）` : "";
    const p = brokenPem.length ? `；${brokenPem.join("、")} 的私钥或证书没粘完整（有 BEGIN 那一行，没有 END 那一行），没写` : "";
    return { code: 1, message: "粘贴文件里还没有能写进去的值：是不是还没保存？" + why + u + p };
  }
  // 合并进 .env.local：同名的第一行就地替换，后面重复的删掉，其余原样。
  const envPath = join(root, ENV_FILE);
  const envText = readText(envPath);
  const env = envText === null ? { lines: [], eol: "\n" } : splitLines(envText);
  const done = new Set();
  const outLines = [];
  // 被替换的旧值是跨行的（开了引号，后面某一行以同一个引号收尾）：连那几行一起换掉。找不到收尾的那一行，就只换这一行（dotenv 也只当它是一行）。
  const closingLine = (from, quote) => {
    const close = new RegExp("\\" + quote + "\\s*(#.*)?$");
    for (let j = from + 1; j < env.lines.length; j += 1) {
      if (LINE_RE.test(env.lines[j]) && NAME_RE.test(LINE_RE.exec(env.lines[j])[1])) return -1;
      if (close.test(env.lines[j])) return j;
    }
    return -1;
  };
  let skipUntil = -1;
  for (const [i, line] of env.lines.entries()) {
    if (i <= skipUntil) continue;
    const m = LINE_RE.exec(line);
    if (m && filled.has(m[1])) {
      if (opensQuote(m[2])) skipUntil = closingLine(i, m[2].trim()[0]);
      if (done.has(m[1])) continue;
      outLines.push(m[1] + "=" + filled.get(m[1]));
      done.add(m[1]);
    } else outLines.push(line);
  }
  for (const [name, value] of filled) if (!done.has(name)) outLines.push(name + "=" + value);
  writeFileSync(envPath, outLines.join(env.eol) + env.eol, "utf8");
  const locked = lock(envPath);
  // 粘贴文件：全部填完就删；还有空着的，只留下空着的、值有问题的（清空让他重粘）和看不懂的行，各带上面那几行说明。
  const left = [];
  let notes = [];
  lines.forEach((line, n) => {
    if (HEADER.includes(line)) return;
    if (line.trim() === "" || line.trimStart().startsWith("#")) { if (line.trim() !== "") notes.push(line); return; }
    const name = LINE_RE.exec(line)?.[1];
    if (bad.includes(n + 1)) left.push("", ...notes, line);
    else if (brokenPem.includes(name)) left.push("", ...notes, "# 上次粘的私钥或证书不完整（要从 -----BEGIN 那一行一直粘到 -----END 那一行），请重新粘", name + "=");
    else if (unsafe.includes(name)) left.push("", ...notes, "# 上次粘的值有问题（同时有单引号和别的特殊字符），请重新粘", name + "=");
    else if (stillEmpty.includes(name)) left.push("", ...notes, name + "=");
    notes = [];
  });
  const msg = [`已写进 .env.local：${[...filled.keys()].join("、")}（${filled.size} 个）。`];
  if (!locked.ok) msg.push("没能把 .env.local 设成只有你能读：" + locked.message + "。");
  if (nextLine.length) msg.push(`${nextLine.join("、")} 的值粘到了下一行，已当作它的值。`);
  if (left.length) {
    writeFileSync(file, [...HEADER, ...left].join("\n") + "\n", "utf8");
    if (stillEmpty.length) msg.push(`还空着：${stillEmpty.join("、")}。`);
    if (unsafe.length) msg.push(`${unsafe.join("、")} 的值里同时有单引号和别的特殊字符，没写（多半是多粘了东西），已清空等重粘。`);
    if (brokenPem.length) msg.push(`${brokenPem.join("、")} 的私钥或证书没粘完整（有 BEGIN 没有 END），没写，已清空等重粘。`);
    if (bad.length) msg.push(`粘贴文件第 ${bad.join("、")} 行看不懂（应该是 名字=值），留在文件里了。`);
    msg.push("粘贴文件只留下这几项，填好后再运行一次 import。");
  } else {
    unlinkSync(file);
    msg.push("粘贴文件已删。");
  }
  return { code: 0, message: msg.join("") };
}

// 返回 { code, message, file? }。
export function run(argv, { root, open, lock, isIgnored = defaultIsIgnored } = {}) {
  const doOpen = open ?? ((f) => openFile(f, { root }));
  const doLock = lock ?? ((f) => lockFile(f));
  const [sub, ...rest] = argv;
  if (sub === "new") return runNew(rest, { root, open: doOpen, lock: doLock });
  if (sub === "import" && rest.length === 0) return runImport({ root, lock: doLock, isIgnored });
  return { code: 2, message: USAGE };
}

function main() {
  const root = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
  const r = run(process.argv.slice(2), { root });
  (r.code === 0 ? console.log : console.error)(r.message);
  if (r.code === 3 && r.file) console.log("请自己打开，完整路径：" + r.file);
  process.exit(r.code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
