// 板块可写路径（docs/modules.json 的 writablePaths）的匹配规则：只有 `*` 与 `**` 是通配，
// 其余字符（含 [ ] ( ) { } ? ! + @）一律按字面比较。守卫与发布链凡要按路径匹配，都调用这里的函数。
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// 共享入口：只能按完整文件名精确归属某个板块，不走通配。
export const sharedEntry = /^(?:src\/app\/(?:maintain\/)?page\.tsx|src\/features\/[^/]+\/jobs\.ts)$/;

// 一段里的 `*` 匹配零个或多个字符；以 `.` 开头的名字只被以字面 `.` 开头的模式段匹配。
function matchSegment(name, pattern) {
  if (!pattern.includes("*")) return name === pattern;
  if (name === "" || (name.startsWith(".") && !pattern.startsWith("."))) return false;
  const parts = pattern.split("*");
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (name.length < first.length + last.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  const end = name.length - last.length;
  let at = first.length;
  for (const middle of parts.slice(1, -1)) {
    const found = name.indexOf(middle, at);
    if (found < 0 || found + middle.length > end) return false;
    at = found + middle.length;
  }
  return true;
}

export function matchesPathPattern(path, pattern) {
  if (!pattern.includes("*")) return path === pattern;
  const names = path.split("/");
  if (names.includes("")) return false;
  const parts = pattern.split("/");
  const memo = new Map();
  const walk = (i, j) => {
    const key = i * (parts.length + 1) + j;
    if (memo.has(key)) return memo.get(key);
    let result = false;
    if (j === parts.length) {
      result = i === names.length;
    } else if (parts[j] === "**") {
      // 整段 `**` 吃掉零个或多个完整的段，不吃以 `.` 开头的段；作为最后一段时至少吃一段。
      const lastPart = j === parts.length - 1;
      for (let k = i; k <= names.length && !result; k++) {
        if (k > i && names[k - 1].startsWith(".")) break;
        result = lastPart ? k === names.length && k > i : walk(k, j + 1);
      }
    } else {
      result = i < names.length && matchSegment(names[i], parts[j]) && walk(i + 1, j + 1);
    }
    memo.set(key, result);
    return result;
  };
  return walk(0, 0);
}

export function checkPathPattern(pattern) {
  if (typeof pattern !== "string") return "必须是字符串";
  if (pattern.includes("\\")) return "不能含反斜线";
  for (const segment of pattern.split("/")) {
    if (segment === "") return "不能有空段（开头、结尾或连续的 /）";
    if (segment === "." || segment === "..") return "不能含 . 或 .. 段";
    if (segment.includes("**") && segment !== "**") return "** 必须独占一段，不能与其他字符相邻";
  }
  return null;
}

// 命令行：node .github/scripts/path-pattern.mjs owners <modules.json> <路径>...
// 每行输出 `路径<TAB>业主1,业主2`，没有业主写 `-`；任一路径没有业主，或有多于一个非 foundation 业主时退出码 1。
// 共享入口只按完整文件名精确相等计算业主，并排除 foundation（与守卫一致）。
async function owners(file, paths) {
  const { verifyModules } = await import("../../.ai/bin/batch-state.mjs");
  const modules = verifyModules(JSON.parse(readFileSync(file, "utf8")).modules);
  let failed = false;
  for (const path of paths) {
    const ids = (sharedEntry.test(path)
      ? modules.filter(({ id, writablePaths }) => id !== "foundation" && writablePaths.includes(path))
      : modules.filter(({ writablePaths }) => writablePaths.some((pattern) => matchesPathPattern(path, pattern)))
    ).map(({ id }) => id);
    if (ids.length === 0 || ids.filter((id) => id !== "foundation").length > 1) failed = true;
    console.log(path + "\t" + (ids.length ? ids.join(",") : "-"));
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, file, ...paths] = process.argv.slice(2);
  if (command !== "owners" || !file || paths.length === 0) {
    console.error("用法：node .github/scripts/path-pattern.mjs owners <modules.json> <路径>...");
    process.exitCode = 2;
  } else {
    try {
      process.exitCode = await owners(file, paths);
    } catch (error) {
      console.error(String(error.message).replace(/[\n\r]/g, " "));
      process.exitCode = 2;
    }
  }
}
