// 已送审的 PR 落后于 integration 时，要不要为"追赶"合基线（2.17）。只用 Git，不调 GitHub。
// 用法：node .ai/bin/overlap.mjs <PR 头的完整 40 位提交号> [<基线引用>，缺省 origin/integration]
// 在 PR 头与基线的共同祖先 mb 之后，PR 改的文件与基线改的文件相比：
//   no-sync-needed                               退出码 0：没有交集，基线也没改受保护的共享文件（别的板块的开关、自有迁移、共享入口不算）。
//   sync-needed overlap <数量> <前 5 个路径>      退出码 3：两边改了同一些文件。
//   sync-needed contract <数量> <前 5 个路径>     退出码 3：基线改了受保护的共享文件（类型、依赖、地基契约、守卫等）。
// 出错（头不是完整提交号、读不到基线、没有共同祖先、读不到受保护清单）：一行说明写到标准错误，退出码 1。
// 出错是查询故障，不是"要同步"：调用方（automerge.sh、手册第 7 节）停下报告，不当作一次同步。
// 受保护清单取自基线引用上的 .github/protected-paths.txt，不取 PR 头，所以 PR 删掉清单里的行也躲不过去。
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { MIGRATIONS_DIR } from "../../.github/scripts/change-classes.mjs";
import { sharedEntry } from "../../.github/scripts/path-pattern.mjs";

const FLAG_DIR = "e2e/acceptance/delivered/";
const PROTECTED_LIST = ".github/protected-paths.txt";

// 纯函数。prFiles、integrationFiles 是路径数组；protectedRules 是受保护路径的正则数组（RegExp，或能 new RegExp 的字符串）。
// 返回 { result: "overlap" | "contract", paths }（paths 去重、排序）或 { result: "none" }。
export function decideSync({ prFiles, integrationFiles, protectedRules }) {
  if (![prFiles, integrationFiles, protectedRules].every(Array.isArray)) {
    throw new TypeError("decideSync needs prFiles, integrationFiles and protectedRules arrays.");
  }
  const mine = new Set(prFiles);
  const theirs = [...new Set(integrationFiles)];
  const overlap = theirs.filter((path) => mine.has(path)).sort();
  if (overlap.length > 0) return { result: "overlap", paths: overlap };
  const rules = protectedRules.map((rule) => (rule instanceof RegExp ? rule : new RegExp(rule)));
  // 别的板块自己拥有的东西不算契约：交付开关、自有迁移、共享入口（只有与本 PR 文件重叠时才相关，上面已覆盖）。
  const contract = theirs.filter((path) =>
    rules.some((rule) => rule.test(path)) &&
    !path.startsWith(FLAG_DIR) && !path.startsWith(MIGRATIONS_DIR) && !sharedEntry.test(path)).sort();
  return contract.length > 0 ? { result: "contract", paths: contract } : { result: "none" };
}

const printable = (path) => path.replace(/[\u0000-\u001f\u007f]/g, "?");

export function formatLine({ result, paths = [] }) {
  if (result === "none") return "no-sync-needed";
  return "sync-needed " + result + " " + paths.length + " " + paths.slice(0, 5).map(printable).join(" ");
}

function git(args, failure) {
  try {
    return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    throw new Error(failure);
  }
}

const changedFiles = (from, to) =>
  git(["diff", "--name-only", "--no-renames", "-z", from, to, "--"], "Could not list the changes from " + from.slice(0, 12) + " to " + to.slice(0, 12) + ".")
    .split("\0").filter(Boolean);

function resolveCommit(ref, what) {
  return git(["rev-parse", "--verify", "--quiet", ref + "^{commit}"], "Cannot find " + what + " " + ref + ".").trim();
}

function parseRules(text) {
  const rules = text.split(/\r?\n/).filter(Boolean).map((line) => new RegExp(line));
  if (rules.length === 0) throw new Error(PROTECTED_LIST + " on the base has no rules.");
  return rules;
}

// 读 Git 状态、返回 { code, line }；不打印，便于测试。
export function check(args) {
  const [head, base = "origin/integration", ...extra] = args;
  if (!head || extra.length > 0) {
    throw new Error("Usage: node .ai/bin/overlap.mjs <full 40-character PR head commit> [<base ref, default origin/integration>]");
  }
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error("The PR head must be a full 40-character lowercase commit id.");
  if (base.startsWith("-")) throw new Error("The base ref must not start with a dash.");
  const headSha = resolveCommit(head, "the PR head commit");
  const baseSha = resolveCommit(base, "the base ref");
  const mergeBase = git(["merge-base", headSha, baseSha], "No common ancestor between the PR head and " + base + ".").trim();
  const protectedRules = parseRules(git(["show", baseSha + ":" + PROTECTED_LIST], "Cannot read " + PROTECTED_LIST + " on " + base + "."));
  const verdict = decideSync({
    prFiles: changedFiles(mergeBase, headSha),
    integrationFiles: changedFiles(mergeBase, baseSha),
    protectedRules,
  });
  return { code: verdict.result === "none" ? 0 : 3, line: formatLine(verdict) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { code, line } = check(process.argv.slice(2));
    console.log(line);
    process.exitCode = code;
  } catch (error) {
    console.error(String(error.message).replace(/[\n\r]+/g, " "));
    process.exitCode = 1;
  }
}
