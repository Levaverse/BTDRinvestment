// 测试夹具的根目录。临时 Git 仓库与文件一律建在仓库内的 local/test-fixtures/ 下，
// 不用 os.tmpdir()，也不在 template/ 内建目录（发布导出按文件系统遍历）。
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 环境变量 M5_FIXTURE_DIR 优先；否则取 `git rev-parse --show-toplevel` 下的 local/test-fixtures。
export function fixtureRoot() {
  if (process.env.M5_FIXTURE_DIR) return process.env.M5_FIXTURE_DIR;
  const here = dirname(fileURLToPath(import.meta.url));
  const top = execFileSync("git", ["-C", here, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  return join(top, "local", "test-fixtures");
}

// 每个测试在夹具根下建以测试名命名的子目录：先清掉同名旧目录，再建空目录并返回路径。
export function makeFixtureDir(name) {
  if (!/^[\w.-]+$/.test(name)) throw new Error("Use a plain fixture name: " + name);
  const dir = join(fixtureRoot(), name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function removeFixtureDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}
