// 可信副本导出（M6B 批量审查修复，合并前校验与审查脚本都从它取代码）：把 main 的一个固定提交上的 .ai/bin 与 .github/scripts（不含 test/、node_modules）导出到
// <git 公共目录>/review-trusted/<提交号>/，任务工作树里的同名文件一个字节也不参与。
// 用法：node trusted-export.mjs <40 位小写十六进制的 main 提交号>     成功时在标准输出打印副本目录，失败退出 1。
//       node trusted-export.mjs --verify <40 位提交号>               只读核对 <公共目录>/review-trusted/<提交号> 是不是该提交的完整导出，是 0、不是 1（merge-pr.sh 用它决定能不能复用继承来的 TRUSTED_DIR）。
// 导出规则：
//   - 只用 git ls-tree -r -z <提交号> 与 git show <提交号>:<路径> 取内容（提交号由调用方刷新 origin/main 后固定下来，不用会前进的名字）；
//   - 先写进同一父目录下独一无二的 .tmp-* 目录（多个进程同时导出互不踩），写完 .complete 再用一次改名整体放到位；
//     别的进程先放好了就核对它、合格就用它，不合格就换成自己的；
//   - .complete 是 JSON：{ mainSha, files: [{ path, blob }] }；复用前逐项核对：提交号相同、清单与 git ls-tree 完全一致、
//     目录里没有清单之外的文件、每个文件内容的 git 对象号（sha1 或 sha256 视仓库而定）等于清单里那个——只有"存在"不算数；
//   - 导出根目录、子目录、.complete 与每个文件都用 lstat 核对，只认普通文件与普通目录：符号链接、Windows 目录联接（junction）、别的特殊文件一律不通过，
//     内容完全一致的链接也不行（Node 按真实路径解析相对导入，链接会让依赖落到副本之外）。
// 本文件只导入 node: 模块（它要在不信任任何仓库代码的时候运行：调用方用 git show 把它取到工作树之外再运行）。
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const COPY_DIRS = Object.freeze([".ai/bin", ".github/scripts"]);
const SHA40 = /^[0-9a-f]{40}$/;
const SKIPPED = (path) => path.startsWith(".github/scripts/test/") || path.split("/").includes("node_modules");

// 内容的 git 对象号：blob <字节数>\0<内容> 的哈希，算法由仓库给的对象号长度定（40 位 sha1，64 位 sha256）。
export function gitBlobId(bytes, like) {
  const algorithm = like.length === 64 ? "sha256" : "sha1";
  return createHash(algorithm).update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest("hex");
}

// git ls-tree -r -z 的输出 → [{ path, blob }]（只要普通文件，不要符号链接与子模块；不含 test/ 与 node_modules），按路径排序。
export function parseListing(listing) {
  const files = [];
  for (const entry of String(listing).split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const [mode, type, blob] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    if (type !== "blob" || (mode !== "100644" && mode !== "100755") || SKIPPED(path)) continue;
    files.push({ path, blob });
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// 副本里只许有普通文件与普通目录。一律用 lstat（不跟随链接）：stat/readFile 会跟随符号链接，指向内容相同文件的链接就能通过逐字节核对，
// 而 Node 默认按模块的真实路径解析相对导入，链接指向的那个文件的相对导入会落到副本之外。Windows 的目录联接（junction）在 lstat 里同样报 isSymbolicLink()。
// 不是普通文件/目录（链接、联接、管道、设备……）、读不出，一律抛错，由 verifyCopy 变成 false。
function plainEntry(path, kind) {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !(kind === "directory" ? info.isDirectory() : info.isFile())) {
    throw new Error("not a plain " + kind + ": " + path);
  }
}

function readPlainFile(path) {
  plainEntry(path, "file");
  return readFileSync(path);
}

function listFilesIn(directory, prefix = "") {
  const out = [];
  for (const name of readdirSync(directory)) {
    const full = join(directory, name);
    if (lstatSync(full).isDirectory()) out.push(...listFilesIn(full, prefix + name + "/"));
    else {
      plainEntry(full, "file");
      out.push(prefix + name);
    }
  }
  return out;
}

// lstat 版的"存在"：悬空的符号链接也算存在（existsSync 跟随链接，悬空链接会被当成"不在"，随后的改名落在链接上）。
const lexists = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

// 目录是不是这个提交的完整、未被改动过的导出：返回 true 或 false，不抛错。
// 导出根目录、每一级子目录、.complete 清单和每个入口文件都用 lstat 核对，只认普通文件与普通目录；链接、联接即使指向内容完全一致的文件也不通过。
export function verifyCopy(directory, mainSha, expected) {
  try {
    plainEntry(directory, "directory");
    const mark = JSON.parse(readPlainFile(join(directory, ".complete")).toString("utf8"));
    if (mark?.mainSha !== mainSha || !Array.isArray(mark.files) || mark.files.length !== expected.length) return false;
    for (let i = 0; i < expected.length; i += 1) {
      if (mark.files[i]?.path !== expected[i].path || mark.files[i]?.blob !== expected[i].blob) return false;
    }
    const present = listFilesIn(directory).filter((path) => path !== ".complete").sort();
    if (present.length !== expected.length || present.some((path, i) => path !== expected[i].path)) return false;
    return expected.every(({ path, blob }) => gitBlobId(readPlainFile(join(directory, ...path.split("/"))), blob) === blob);
  } catch {
    return false;
  }
}

// git(args) → 字符串（出错时抛）；base 是放各个提交号目录的父目录（绝对路径）。返回 <base>/<mainSha>，保证它此刻是完整合格的导出。
export function ensureTrustedCopy({ git, base, mainSha, randomHex = (length) => randomBytes(length).toString("hex") }) {
  if (typeof mainSha !== "string" || !SHA40.test(mainSha)) throw new Error("main 提交号不合规");
  const final = join(base, mainSha);
  const expected = parseListing(git(["ls-tree", "-r", "-z", mainSha, "--", ...COPY_DIRS]));
  if (expected.length === 0) throw new Error("提交 " + mainSha + " 上没有 " + COPY_DIRS.join("、"));
  if (lexists(final) && verifyCopy(final, mainSha, expected)) return final;
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const staging = join(base, `.tmp-${mainSha.slice(0, 12)}-${randomHex(8)}`);
  try {
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    for (const { path } of expected) {
      const target = join(staging, ...path.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, git(["show", `${mainSha}:${path}`]));
    }
    // 写完立刻按同一套标准核对自己的导出（git show 与 ls-tree 对不上就在这里发现），再写 .complete 与改名。
    writeFileSync(join(staging, ".complete"), JSON.stringify({ mainSha, files: expected }) + "\n");
    if (!verifyCopy(staging, mainSha, expected)) throw new Error("导出的内容与 git 对象号对不上");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        renameSync(staging, final);
        return final;
      } catch (error) {
        // 别的进程先放好了：合格就用它；不合格（半截、被改过）就挪开再放自己的。
        if (lexists(final) && verifyCopy(final, mainSha, expected)) return final;
        if (attempt === 1 || !lexists(final)) throw error;
        const stale = join(base, `.stale-${mainSha.slice(0, 12)}-${randomHex(8)}`);
        renameSync(final, stale);
        rmSync(stale, { recursive: true, force: true });
      }
    }
    throw new Error("放不下可信副本");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// 命令行：公共目录取 git rev-parse --git-common-dir（相对路径按当前目录解析）；返回退出码。
//   <40 位提交号>                    导出（或复用并核对过的）<公共目录>/review-trusted/<提交号>，打印目录。
//   --verify <40 位提交号>           只读核对：<公共目录>/review-trusted/<提交号> 是不是该提交的完整、未被改动过的导出（提交号、清单、没有多余文件、
//                                    每个文件的内容哈希）；是退出 0，不是（或读不出）退出 1；从不写任何东西。入口脚本用它判断继承来的 TRUSTED_DIR 能不能用
//                                    （目录只由提交号推出，不接受调用方给的路径）。
export function main(argv, { print = console.log, error = console.error } = {}) {
  const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 ** 2, timeout: 60000, stdio: ["ignore", "pipe", "pipe"] });
  if (argv[0] === "--verify") {
    const [, verifySha, ...extra] = argv;
    if (extra.length > 0 || !SHA40.test(String(verifySha))) {
      error("usage: trusted-export.mjs --verify <40 位 main 提交号>");
      return 1;
    }
    try {
      const directory = join(resolve(git(["rev-parse", "--git-common-dir"]).trim()), "review-trusted", verifySha);
      const expected = parseListing(git(["ls-tree", "-r", "-z", verifySha, "--", ...COPY_DIRS]));
      if (expected.length === 0 || !verifyCopy(directory, verifySha, expected)) {
        error("trusted-export: " + directory + " 不是提交 " + verifySha + " 的完整导出");
        return 1;
      }
      return 0;
    } catch (failure) {
      error("trusted-export: " + String(failure?.message ?? failure).split("\n")[0]);
      return 1;
    }
  }
  const [mainSha, ...rest] = argv;
  if (rest.length > 0 || !SHA40.test(String(mainSha))) {
    error("usage: trusted-export.mjs <40 位 main 提交号>");
    return 1;
  }
  try {
    const common = resolve(git(["rev-parse", "--git-common-dir"]).trim());
    print(ensureTrustedCopy({ git, base: join(common, "review-trusted"), mainSha }));
    return 0;
  } catch (failure) {
    error("trusted-export: " + String(failure?.message ?? failure).split("\n")[0]);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
