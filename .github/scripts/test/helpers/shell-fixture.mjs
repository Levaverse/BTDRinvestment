// 脚本测试助手（M7B 8.1 建，3.4、8.2、3.5、3.7 的 pool 系列测试共用）：
// 用真实的 bash 跑 `.ai/bin/*.sh`，在 `<git 根>/local/test-fixtures/` 下建临时仓库，PATH 最前放假的 `gh`。
// 导出：templateRoot、gitRoot、fixtureDir、cleanup、bashPath、git、runScript、makeOrigin、cloneHome、fakeGh。
// 约定：
//   - 找不到 GNU bash 时 bashPath() 返回 null，调用方整组 skip 并打印原因（在 Windows 上请从 Git Bash 启动测试）。
//   - 环境变量 TEMPLATE_TEST_ROOT 指向被测的模板根（含 .ai/bin/，绝对路径）；TEMPLATE_TEST_FIXTURE_DIR 只能改夹具父目录，
//     且必须位于 <git 根>/local/ 之下；TEMPLATE_TEST_BASH 显式指定 bash。
//   - 测试里的 Git 命令一律带固定身份、关签名、autocrlf=false，本机配置不得影响夹具。
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GIT_SETTINGS = [
  "-c", "user.name=test",
  "-c", "user.email=test@example.invalid",
  "-c", "commit.gpgsign=false",
  "-c", "core.autocrlf=false",
];
// 从钩子里运行测试时这些变量会指向外层仓库，必须清掉，否则夹具仓库里的 git 会读错仓库。
const GIT_LEAKS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"];

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (GIT_LEAKS.includes(key.toUpperCase())) delete env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined || value === null) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// 被测模板的根：在模板自己的目录里是模板根，在项目和定型副本里是项目根。
export function templateRoot() {
  const given = process.env.TEMPLATE_TEST_ROOT;
  if (given) {
    if (!path.isAbsolute(given)) throw new Error("TEMPLATE_TEST_ROOT 必须是绝对路径：" + given);
    if (!existsSync(path.join(given, ".ai", "bin"))) throw new Error("TEMPLATE_TEST_ROOT 下没有 .ai/bin/：" + given);
    return path.resolve(given);
  }
  // helpers/ → test/ → scripts/ → .github/ → 根
  return path.resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
}

export function gitRoot(dir) {
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: cleanEnv(),
    });
    return path.resolve(out.trim());
  } catch (error) {
    throw new Error("找不到 " + dir + " 所在的 Git 根：" + String(error.stderr ?? error.message).trim());
  }
}

// 夹具父目录：TEMPLATE_TEST_FIXTURE_DIR 或 <git 根>/local/test-fixtures；必须严格位于 <git 根>/local/ 之下。
function fixtureParent() {
  const root = gitRoot(templateRoot());
  const localDir = path.join(root, "local");
  const parent = path.resolve(process.env.TEMPLATE_TEST_FIXTURE_DIR || path.join(localDir, "test-fixtures"));
  if (!inside(localDir, parent)) {
    throw new Error("夹具目录必须位于 " + localDir + " 之下，收到：" + parent);
  }
  mkdirSync(parent, { recursive: true });
  // 建好之后再按真实路径核对一次，挡住符号链接或联接点绕出 local/。
  if (!inside(realpathSync(localDir), realpathSync(parent))) {
    throw new Error("夹具目录经符号链接指向了 local/ 之外：" + parent);
  }
  return parent;
}

// fixtureDir 建过的目录：路径 → 父目录。cleanup 只删这张表里的。
const created = new Map();

export function fixtureDir(label) {
  if (typeof label !== "string" || !/^[A-Za-z0-9._-]+$/.test(label)) throw new Error("夹具标签只能是简单的英文名：" + label);
  const parent = fixtureParent();
  const dir = mkdtempSync(path.join(parent, "pool-" + label + "-"));
  created.set(path.resolve(dir), parent);
  return dir;
}

export function cleanup(dir) {
  const target = path.resolve(dir);
  const parent = created.get(target);
  if (parent === undefined) {
    if (!existsSync(target)) return;
    throw new Error("cleanup 只删 fixtureDir 建过的目录：" + target);
  }
  if (!inside(parent, target)) throw new Error("夹具目录已不在父目录之下，不删除：" + target);
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  created.delete(target);
}

let bashProbe;
// 返回可用的 GNU bash 命令；没有则返回 null（调用方 skip）。结果只探测一次。
export function bashPath() {
  if (bashProbe !== undefined) return bashProbe;
  const command = process.env.TEMPLATE_TEST_BASH ?? "bash";
  bashProbe = null;
  const version = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 30000 });
  if (version.error || version.status !== 0 || !/GNU bash/.test(version.stdout ?? "")) return bashProbe;
  if (process.platform === "win32") {
    // 系统自带的 WSL bash.exe 也自称 GNU bash，但看不懂 Windows 路径；只认 Git Bash（msys）或 Cygwin。
    const kind = spawnSync(command, ["-c", 'printf %s "$OSTYPE"'], { encoding: "utf8", timeout: 30000 });
    if (kind.error || kind.status !== 0 || !/^(msys|cygwin)/.test(kind.stdout ?? "")) return bashProbe;
  }
  bashProbe = command;
  return bashProbe;
}

// 运行 git；非 0 抛错并带标准错误。返回标准输出（不裁剪）。
export function git(cwd, ...args) {
  const result = spawnSync("git", [...GIT_SETTINGS, ...args], {
    cwd, encoding: "utf8", maxBuffer: 16 * 1024 ** 2, env: cleanEnv(),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error("git " + args.join(" ") + " 退出码 " + result.status + "：" + (result.stderr ?? "").trim());
  }
  return result.stdout;
}

// 用 bash 运行脚本；PATH 前面加 pathPrepend（字符串或数组）。返回 { code, stdout, stderr }。
export function runScript(script, args = [], { cwd, pathPrepend = [], env = {}, timeout = 120000 } = {}) {
  const bash = bashPath();
  if (!bash) throw new Error("没有 GNU bash，调用方应先 skip");
  const next = cleanEnv(env);
  const pathKey = Object.keys(next).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const prepend = Array.isArray(pathPrepend) ? pathPrepend : [pathPrepend];
  next[pathKey] = [...prepend, next[pathKey] ?? ""].filter((item) => item !== "").join(path.delimiter);
  const result = spawnSync(bash, [String(script).replaceAll("\\", "/"), ...args.map(String)], {
    cwd, env: next, encoding: "utf8", maxBuffer: 16 * 1024 ** 2, timeout,
  });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error("脚本被信号中断或超时（" + (result.signal ?? "?") + "）：" + script);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function write(root, rel, text) {
  const file = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
}

// 裸仓库 <dir>/origin.git（main，可选 integration）和用来推送的临时克隆 <dir>/seed。返回 { origin, seed }。
export function makeOrigin(dir, { integration = true } = {}) {
  const origin = path.join(dir, "origin.git");
  const seed = path.join(dir, "seed");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "--bare", "-b", "main", origin);
  git(dir, "init", "--quiet", "-b", "main", seed);
  git(seed, "remote", "add", "origin", origin);
  write(seed, ".gitignore", "/local/\nnode_modules/\n.next/\n.env.local\n");
  write(seed, "README.md", "# fixture\n");
  write(seed, "docs/README.md", "# docs\n");
  write(seed, "src/app/[region]/page.tsx", "export default function Page() { return null }\n");
  // 文件里是字面的反斜杠加 n，不是换行；注释是中文。
  write(seed, "src/esc.ts", 'const s = "a\\nb"; // 中文注释\n');
  // 夹具里只有上面几个文件；路径含 [region]，不能按路径规格逐个 add。
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "seed: main");
  git(seed, "push", "--quiet", "origin", "main");
  if (integration) {
    git(seed, "switch", "--quiet", "-c", "integration");
    write(seed, "README.md", "# fixture\n\nintegration change\n");
    git(seed, "commit", "--quiet", "-am", "seed: integration");
    git(seed, "push", "--quiet", "origin", "integration");
    git(seed, "switch", "--quiet", "main");
  }
  return { origin, seed };
}

// 克隆到 dir（调用方用含空格和中文的目录名，例如 `主 副本`），并关掉 autocrlf。返回 dir。
export function cloneHome(origin, dir) {
  const parent = path.dirname(dir);
  mkdirSync(parent, { recursive: true });
  git(parent, "clone", "--quiet", origin, dir);
  git(dir, "config", "core.autocrlf", "false");
  return dir;
}

const FAKE_GH_LINES = [
  "#!/usr/bin/env bash",
  "# 测试用的假 gh：记录每次调用；只回答 `pr list ... --head <分支> [--state open|closed|merged|all] [--limit <N>] ...`，其余一律退出 3。",
  "# 像真的 gh 一样按 --state 过滤（缺省 open）、按 --limit 截断（缺省 30 条）：先过滤再截断，行的顺序就是 setPr 写入的顺序，排在 --limit 之外的行不会输出。",
  'dir=$(cd "$(dirname "$0")/.." && pwd)',
  "printf '%s\\n' \"$*\" >> \"$dir/gh-calls.log\"",
  'if [[ "${1:-}" == pr && "${2:-}" == list ]]; then',
  "  head=''",
  "  state=open",
  "  limit=30",
  "  prev=''",
  '  for arg in "$@"; do',
  '    case "$prev" in',
  '      --head) head=$arg ;;',
  '      --state) state=$arg ;;',
  '      --limit) limit=$arg ;;',
  "    esac",
  '    prev=$arg',
  "  done",
  '  case "$state" in open|closed|merged|all) ;; *) exit 2 ;; esac',
  '  [[ "$limit" =~ ^[0-9]+$ ]] || exit 2',
  '  if [[ -n "$head" ]]; then',
  '    name=${head//\\//__}',
  '    if [[ -e "$dir/pr/$name.fail" ]]; then exit 1; fi',
  '    if [[ -f "$dir/pr/$name" ]]; then',
  "      count=0",
  '      while IFS= read -r line || [[ -n "$line" ]]; do',
  "        row_state=''",
  '        IFS=$\'\\t\' read -r _ row_state _ <<<"$line" || true',
  '        case "$state" in',
  '          open) [[ "$row_state" == OPEN ]] || continue ;;',
  '          closed) [[ "$row_state" == CLOSED ]] || continue ;;',
  '          merged) [[ "$row_state" == MERGED ]] || continue ;;',
  "        esac",
  '        if ((count >= limit)); then break; fi',
  '        printf \'%s\\n\' "$line"',
  "        count=$((count + 1))",
  '      done < "$dir/pr/$name"',
  "    fi",
  "    exit 0",
  "  fi",
  "fi",
  "exit 3",
  "",
];

// 在 <dir>/bin/gh 写一个假 gh。bin 放进 runScript 的 pathPrepend。
// setPr(branch, rows)：rows 的每一行是数组（编号、状态、isCrossRepository、headRefName、headRefOid，制表符连接）或现成的字符串；
// failPr(branch)：让该分支的 pr list 退出 1（setPr 会撤销它）；calls()：到目前为止的调用，每次一行。
// 假 gh 按调用里的 --state 过滤、按 --limit 截断：往 setPr 里写比 --limit 多的行，就能模拟"开放的 PR 被挤出返回范围"。
export function fakeGh(dir) {
  const bin = path.join(dir, "bin");
  const prDir = path.join(dir, "pr");
  const log = path.join(dir, "gh-calls.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(prDir, { recursive: true });
  writeFileSync(path.join(bin, "gh"), FAKE_GH_LINES.join("\n"), "utf8");
  chmodSync(path.join(bin, "gh"), 0o755);
  const fileFor = (branch) => {
    if (typeof branch !== "string" || !/^[A-Za-z0-9._/@+-]+$/.test(branch) || branch.split("/").includes("..")) {
      throw new Error("假 gh 只接受简单的分支名：" + branch);
    }
    return path.join(prDir, branch.replaceAll("/", "__"));
  };
  return {
    bin,
    setPr(branch, rows) {
      const file = fileFor(branch);
      rmSync(file + ".fail", { force: true });
      const lines = rows.map((row) => (Array.isArray(row) ? row.join("\t") : String(row)));
      writeFileSync(file, lines.map((line) => line + "\n").join(""), "utf8");
    },
    failPr(branch) {
      writeFileSync(fileFor(branch) + ".fail", "", "utf8");
    },
    calls() {
      return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "") : [];
    },
  };
}
