// 瘦身：计划定下本项目不走模板的 D～G 流程（小工具、脚本、数据整理这类）之后，删掉用不上的模板文件。只用 Node 标准库和 git。
//   node .ai/bin/slim.mjs                  只列出要删什么，不动文件
//   node .ai/bin/slim.mjs --apply          删除，并在本地提交（不推送）
//   --keep <路径>                           计划里还要用的模板文件或目录（目录以 / 结尾），可以给多次
// 删的是三组：工作流和检查脚本（.github/）、批次开发和接入配置（.ai/ 和配置用的文档）、模板说明（手册、START.md、prompts/ 等）。
// 留下：回复规范、项目文档（需求、档位、评审、变更单、实测记录）、README.md 和六个工具（打开文件、填写页、批注页、隐私扫描、密钥粘贴、权限核对）；
// 项目自己写的文件（计划、问卷、代码等）一律不碰。
// 只删 git 里已提交、而且没有未提交改动的文件，删掉的都能从 git 找回；有改动的跳过并列出来。
// 没有 docs/plan.md（计划还没定稿）时不删。local/commit-auth.txt 写着"不允许"时只删除并暂存，不提交。
// 退出码：0 成功（预览或已删）；1 不能删（不是项目的 git 根目录、计划没定稿、git 命令失败）；2 用法错误。
// 本脚本自己也在删除之列：只用一次。导入本文件没有副作用；为测试导出 KEEP、GROUPS、classify()、plan()、run()。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// 模板自带、瘦身后还要用的文件。
export const KEEP = [
  "README.md", ".gitignore", ".gitattributes",
  "docs/changes.md", "docs/field-notes.md", "docs/reply-style.md", "docs/requirements.md", "docs/review-risks.md", "docs/tier.md",
  ".ai/bin/open-file.mjs", ".ai/bin/questionnaire-html.mjs", ".ai/bin/annotate-html.mjs", ".ai/bin/privacy_scan.py",
  ".ai/bin/secret-paste.mjs", ".ai/bin/file-perm.mjs",
];

// 要删的三组：目录（以 / 结尾）或单个文件。不在 KEEP、也不在这三组里的，都当项目自己的文件。
export const GROUPS = [
  { name: "工作流和检查脚本", paths: [".github/"] },
  { name: "批次开发和接入配置", paths: [
    ".ai/", ".claude/skills/cloud-progress/",
    "docs/intake-checklist.sample.json", "docs/intake-checklist.sample.md",
    "docs/intake-checklist.schema.json", "docs/intake-checklist.schema.md",
    "docs/ops/authorizations.md", "docs/fix-entry.md", "docs/waivers.md", "docs/review-scope.md",
  ] },
  { name: "模板说明", paths: [
    "START.md", "docs/workflow-manual.md", "docs/template-inventory.md",
    "prompts/", "docs/explain/", "docs/design-references/",
  ] },
];

const COMMIT_MESSAGE = (n) => `瘦身：删掉用不上的模板文件（${n} 个）`;
const LIST_MAX = 5;

const matches = (file, p) => (p.endsWith("/") ? file.startsWith(p) : file === p);

// 返回组的下标；-1 表示留下（KEEP、--keep 或项目自己的文件）。
export function classify(file, keep = []) {
  if (KEEP.includes(file) || keep.some((p) => matches(file, p))) return -1;
  return GROUPS.findIndex((g) => g.paths.some((p) => matches(file, p)));
}

// 只管本项目：清掉从外层传进来的 GIT_DIR 这类变量，免得操作到别的仓库。
function cleanEnv(env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY)$/i.test(key)) delete out[key];
  }
  return out;
}

function makeGit(root, env) {
  return (args, input) => {
    const r = spawnSync("git", args, { cwd: root, input, env: cleanEnv(env), maxBuffer: 64 * 1024 ** 2 });
    if (r.error) return { ok: false, out: "", err: String(r.error.message) };
    return { ok: r.status === 0, out: r.stdout.toString("utf8"), err: r.stderr.toString("utf8").trim() };
  };
}

const firstLine = (s) => String(s).split("\n")[0].trim();
const samePath = (a, b, platform) => {
  const norm = (p) => { let x = resolve(p); try { x = realpathSync(x); } catch {} return platform === "win32" ? x.toLowerCase() : x; };
  return norm(a) === norm(b);
};

// 算出要删的文件。返回 { error } 或 { groups: [{ name, files }], skipped, total }。
export function plan({ root, keep = [], git, platform = process.platform }) {
  const top = git(["rev-parse", "--show-toplevel"]);
  if (!top.ok) return { error: "这里不是 git 仓库：先按 START.md 把模板提交一次，再瘦身。" };
  if (!samePath(top.out.trim(), root, platform)) return { error: "请在项目的 git 根目录里运行（现在的 git 根是 " + top.out.trim() + "）。" };
  if (!existsSync(join(root, "docs", "plan.md"))) {
    return { error: "计划还没定稿（没有 docs/plan.md）：等计划定下、确定不走模板的 D～G 流程之后再瘦身。" };
  }
  if (!git(["rev-parse", "--verify", "-q", "HEAD"]).ok) return { error: "仓库里还没有提交：先提交一次，再瘦身。" };
  const ls = git(["ls-files", "-z"]);
  const diff = git(["diff", "--name-only", "-z", "HEAD"]);
  if (!ls.ok || !diff.ok) return { error: "读 git 文件列表失败：" + firstLine(ls.err || diff.err) };
  const changed = new Set(diff.out.split("\0").filter(Boolean));
  const groups = GROUPS.map((g) => ({ name: g.name, files: [] }));
  const skipped = [];
  for (const file of ls.out.split("\0").filter(Boolean)) {
    const g = classify(file, keep);
    if (g < 0) continue;
    if (changed.has(file)) skipped.push(file);
    else groups[g].files.push(file);
  }
  return { groups, skipped, total: groups.reduce((n, g) => n + g.files.length, 0) };
}

export const USAGE = "用法：node .ai/bin/slim.mjs [--apply] [--keep <路径>]…（目录以 / 结尾）";

function parseArgs(argv) {
  const opts = { apply: false, keep: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--keep") {
      const v = argv[i + 1];
      if (!v || v.startsWith("--")) return { error: "--keep 后面要跟一个路径" };
      opts.keep.push(v.replaceAll("\\", "/").replace(/^\.\//, ""));
      i += 1;
    } else return { error: "不认识的参数：" + a };
  }
  return opts;
}

const commitAllowed = (root) => {
  const f = join(root, "local", "commit-auth.txt");
  return !(existsSync(f) && readFileSync(f, "utf8").includes("不允许"));
};

const listSome = (files) => files.slice(0, LIST_MAX).join("、") + (files.length > LIST_MAX ? ` 等 ${files.length} 个` : "");

// 返回 { code, message }。
export function run(argv, { root, env = process.env, platform = process.platform } = {}) {
  const opts = parseArgs(argv);
  if (opts.error) return { code: 2, message: opts.error + "\n" + USAGE };
  const git = makeGit(root, env);
  const p = plan({ root, keep: opts.keep, git, platform });
  if (p.error) return { code: 1, message: p.error };
  const lines = [];
  const parts = p.groups.filter((g) => g.files.length).map((g) => `${g.name} ${g.files.length} 个`).join("、");
  const skippedLine = p.skipped.length ? `有 ${p.skipped.length} 个模板文件有没提交的改动，没删：${listSome(p.skipped)}。` : "";
  if (p.total === 0) {
    return { code: 0, message: ["没有要删的模板文件（可能已经瘦身过）。", skippedLine].filter(Boolean).join("\n") };
  }
  if (!opts.apply) {
    lines.push(`预览：要删 ${p.total} 个用不上的模板文件（${parts}）。没动任何文件；加 --apply 执行。`);
    if (skippedLine) lines.push(skippedLine);
    return { code: 0, message: lines.join("\n") };
  }
  const files = p.groups.flatMap((g) => g.files);
  const input = Buffer.from(files.join("\0") + "\0", "utf8");
  const rm = git(["--literal-pathspecs", "rm", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], input);
  if (!rm.ok) return { code: 1, message: "删除失败，什么都没删：" + firstLine(rm.err) };
  lines.push(`已删 ${p.total} 个用不上的模板文件（${parts}）。`);
  if (!commitAllowed(root)) {
    lines.push("没有提交（local/commit-auth.txt 写着不允许）：删除已暂存。要找回某个文件：git checkout HEAD -- <路径>。");
  } else {
    const c = git(["--literal-pathspecs", "commit", "-q", "-m", COMMIT_MESSAGE(p.total), "--pathspec-from-file=-", "--pathspec-file-nul"], input);
    if (!c.ok) {
      lines.push("删除已暂存，但提交没成功：" + firstLine(c.err) + "。要找回某个文件：git checkout HEAD -- <路径>。");
    } else {
      const head = git(["rev-parse", "--short", "HEAD"]).out.trim();
      lines.push(`已在本地提交 ${head}，没推送。要找回某个文件：git checkout ${head}~1 -- <路径>。`);
    }
  }
  if (skippedLine) lines.push(skippedLine);
  lines.push("下一步（AI 做）：README.md 还是模板介绍的话，改写成本项目的简短说明；做完交给使用者之前，用 node .ai/bin/annotate-html.mjs render README.md --open 请使用者在批注页里看一次。");
  return { code: 0, message: lines.join("\n") };
}

function main() {
  const root = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
  const r = run(process.argv.slice(2), { root });
  (r.code === 0 ? console.log : console.error)(r.message);
  process.exit(r.code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
