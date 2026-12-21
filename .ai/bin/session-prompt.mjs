// 会话提示词生成（M6B 7.2）：为人另开的 AI 会话按类型填好提示词，交接时给新会话。
//   node .ai/bin/session-prompt.mjs module-fix <板块ID>
//   node .ai/bin/session-prompt.mjs foundation-fix
//   node .ai/bin/session-prompt.mjs reviewer --pr <编号> --author-family <openai|anthropic|google|other>
// 模板在 .ai/prompts/session-*.md（当前检出的副本里读），里面只有 {{名字}} 一种占位。生成的提示词只写板块、可写路径（origin/main 上
// docs/modules.json 的快照）、禁止清单、先读什么、怎么审查、合并和汇报、主副本里的状态目录；不写分支号、提交号、基线和档位，
// 接手的会话开工时用 claim.mjs 认领、现查。每个会话只写自己的 <状态目录>/sessions/<认领编号>.md，所以并行的会话不互相覆盖。
// 写到 <主副本>/local/state/prompts/<类型>-<板块ID 或 pr-编号>-<UTC 时间>.md，先打印这个绝对路径一行，再打印全文。
// 退出码：0 生成了；2 不生成（用法错、板块不存在或是 foundation、认领与合并入口不在、模板不合格、拿不到板块表）；1 写文件失败。
// 导入本文件没有副作用；外部调用（git、文件、时钟）都经可注入的 io。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { verifyModules } from "./batch-state.mjs";
import { FAMILIES } from "../../.github/scripts/review-record.mjs";

export const TYPES = Object.freeze(["module-fix", "foundation-fix", "reviewer"]);
export const TEMPLATE_FILES = Object.freeze({
  "module-fix": "session-module-fix.md",
  "foundation-fix": "session-foundation-fix.md",
  reviewer: "session-reviewer.md",
});
const USAGE = [
  "node .ai/bin/session-prompt.mjs module-fix <板块ID>",
  "node .ai/bin/session-prompt.mjs foundation-fix",
  "node .ai/bin/session-prompt.mjs reviewer --pr <编号> --author-family <" + FAMILIES.join("|") + ">",
].join("\n  ");
const MISSING_ENTRY = "A 卷 2.6 的认领与合并入口还没有，先不生成会话提示词（模板里写死了 claim.mjs、merge-pr.sh 的命令）。";
const PLACEHOLDER = /\{\{([A-Za-z][A-Za-z0-9]*)\}\}/g;
const MODULE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const PR_NUMBER = /^[1-9][0-9]{0,6}$/;
// 模板里不得出现的东西：没填的占位、7 到 40 位的十六进制串（像提交号）、fix/<名>-<数字>（像预先占好的分支名）。
const HEX_RUN = /\b[0-9a-f]{7,40}\b/;
const BRANCH_LIKE = /fix\/[a-z0-9-]+-[0-9]+/;
// 可写路径只会被原样写进提示词的反引号里：带反引号、占位记号的一律不收。
const PATH_UNSAFE = /[`\u0000-\u001f\u007f]|\{\{|\}\}/;

class Refuse extends Error {}
const refuse = (message) => new Refuse(message);

function defaultIo(cwd) {
  return {
    git: (args, dir = cwd) => execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }),
    exists: (path) => existsSync(path),
    read: (path) => readFileSync(path, "utf8"),
    mkdir: (path) => mkdirSync(path, { recursive: true }),
    // flag "wx"：文件已存在就抛 EEXIST，调用方换一个名字再试，不覆盖别人的提示词。
    create: (path, text) => writeFileSync(path, text, { encoding: "utf8", flag: "wx" }),
    now: () => new Date(),
  };
}

const slash = (path) => String(path).replaceAll("\\", "/").replace(/\/+$/, "");
const clip = (text) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);

// ───────── 参数 ─────────

export function parseArgs(argv) {
  const [type, ...rest] = argv;
  if (!TYPES.includes(type)) return { error: "第一个参数要是 " + TYPES.join("、") + " 之一" };
  if (type === "foundation-fix") return rest.length === 0 ? { type } : { error: "foundation-fix 不带参数" };
  if (type === "module-fix") {
    if (rest.length !== 1 || rest[0].startsWith("-")) return { error: "module-fix 要一个板块ID" };
    return { type, module: rest[0] };
  }
  const options = new Map();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if ((flag !== "--pr" && flag !== "--author-family") || value === undefined || value.startsWith("-") || options.has(flag)) {
      return { error: "reviewer 只接受 --pr <编号> 和 --author-family <家族>，各一次" };
    }
    options.set(flag, value);
  }
  if (!options.has("--pr") || !options.has("--author-family")) return { error: "reviewer 要 --pr 和 --author-family" };
  const pr = options.get("--pr");
  const family = options.get("--author-family");
  if (!PR_NUMBER.test(pr)) return { error: "--pr 要正整数" };
  if (!FAMILIES.includes(family)) return { error: "--author-family 要是 " + FAMILIES.join("、") + " 之一" };
  return { type, pr, authorFamily: family };
}

// ───────── 主副本与状态目录 ─────────

// 本地执行副本在主副本的 local/run/（M7B-D05）：工作树根以 /local/run 结尾就去掉这一段；否则取 git worktree list 的第一条（主副本）。
export function mainCheckout(io, root) {
  const top = slash(root);
  if (/\/local\/run$/.test(top)) return top.slice(0, -"/local/run".length);
  const first = io.git(["worktree", "list", "--porcelain"], root).split(/\r?\n/).find((line) => line.startsWith("worktree "));
  if (!first) throw refuse("读不出主副本的位置（git worktree list）");
  return slash(first.slice("worktree ".length).trim());
}

// ───────── 板块与可写路径 ─────────

function writablePathsOf(io, root, moduleId) {
  if (!MODULE_ID.test(moduleId) || moduleId === "foundation") {
    throw refuse(moduleId === "foundation" ? "foundation 用 foundation-fix，不用 module-fix" : "板块ID 写法不对：" + clip(moduleId));
  }
  try {
    io.git(["fetch", "origin", "--prune"], root);
  } catch (error) {
    throw refuse("git fetch origin 失败，读不到 origin/main 上的板块表：" + clip(error?.message));
  }
  let modules;
  try {
    modules = verifyModules(JSON.parse(io.git(["show", "origin/main:docs/modules.json"], root)).modules);
  } catch (error) {
    throw refuse("origin/main 上的 docs/modules.json 读不出或不合格：" + clip(error?.message));
  }
  const found = modules.find((module) => module.id === moduleId);
  if (!found) throw refuse("origin/main 的 docs/modules.json 里没有板块 " + moduleId);
  const paths = [...found.writablePaths, "docs/decisions/" + moduleId + ".md"];
  const bad = paths.find((path) => PATH_UNSAFE.test(path));
  if (bad !== undefined) throw refuse("板块 " + moduleId + " 有一条可写路径含不能写进提示词的字符：" + clip(bad));
  return [...new Set(paths)].map((path) => "  - `" + path + "`").join("\n");
}

// ───────── 填模板 ─────────

const fill = (template, values) => template.replace(PLACEHOLDER, (whole, name) => (Object.hasOwn(values, name) ? values[name] : whole));

// 模板本身的检查：用中性的占位值填一遍，再找没填的占位、像提交号的串、像分支名的串。
// 真实的值（板块ID、路径、状态目录）不参加这两项检查：它们另有各自的校验，路径里带十六进制是正常的。
export function checkTemplate(template, names) {
  const neutral = Object.fromEntries(names.map((name) => [name, "x"]));
  const text = fill(template, neutral);
  if (text.includes("{{") || text.includes("}}")) return "模板里有没填的占位或多余的花括号";
  const hex = HEX_RUN.exec(text);
  if (hex) return "模板里有像提交号的串：" + hex[0];
  const branch = BRANCH_LIKE.exec(text);
  if (branch) return "模板里有像预先占好的分支名的串：" + branch[0];
  return null;
}

export function buildPrompt(template, values) {
  const problem = checkTemplate(template, Object.keys(values));
  if (problem) throw refuse(problem);
  const text = fill(template, values);
  if (text.includes("{{")) throw refuse("填完后输出里仍有 {{（值里带占位记号）");
  return text;
}

const stamp = (date) => date.toISOString().replace(/\.\d+Z$/, "Z");
const compact = (date) => stamp(date).replace(/[-:]/g, "");

function writeUnique(io, dir, base, text) {
  io.mkdir(dir);
  for (let n = 1; n <= 99; n += 1) {
    const path = dir + "/" + base + (n === 1 ? "" : "-" + n) + ".md";
    try {
      io.create(path, text);
      return path;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  throw new Error("同一秒内的提示词文件太多：" + base);
}

// ───────── 入口 ─────────

export function main(argv = process.argv.slice(2), { io = null, out = (text) => process.stdout.write(text), err = (text) => process.stderr.write(text), cwd = process.cwd() } = {}) {
  io ??= defaultIo(cwd);
  const parsed = parseArgs(argv);
  if (parsed.error) {
    err("session-prompt: " + parsed.error + "\n用法：\n  " + USAGE + "\n");
    return 2;
  }
  let root;
  let text;
  let file;
  try {
    root = slash(io.git(["rev-parse", "--show-toplevel"], cwd).trim());
    if (!io.exists(root + "/.ai/bin/claim.mjs") || !io.exists(root + "/.ai/bin/merge-pr.sh")) throw refuse(MISSING_ENTRY);
    const stateDir = mainCheckout(io, root) + "/local/state";
    const now = io.now();
    const values = { generatedAt: stamp(now), stateDir };
    let name;
    if (parsed.type === "module-fix") {
      values.module = parsed.module;
      values.writablePaths = writablePathsOf(io, root, parsed.module);
      name = "module-fix-" + parsed.module;
    } else if (parsed.type === "foundation-fix") {
      name = "foundation-fix";
    } else {
      values.pr = parsed.pr;
      values.authorFamily = parsed.authorFamily;
      name = "reviewer-pr-" + parsed.pr;
    }
    const templatePath = root + "/.ai/prompts/" + TEMPLATE_FILES[parsed.type];
    let template;
    try {
      template = io.read(templatePath);
    } catch {
      throw refuse("读不到模板 .ai/prompts/" + TEMPLATE_FILES[parsed.type]);
    }
    text = buildPrompt(template, values);
    try {
      file = writeUnique(io, stateDir + "/prompts", name + "-" + compact(now), text);
    } catch (error) {
      err("session-prompt: 写不了提示词文件：" + clip(error?.message) + "\n");
      return 1;
    }
  } catch (error) {
    err("session-prompt: " + (error instanceof Refuse ? error.message : clip(error?.message ?? error)) + "\n");
    return 2;
  }
  out(file + "\n" + text);
  return 0;
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) process.exitCode = main();
