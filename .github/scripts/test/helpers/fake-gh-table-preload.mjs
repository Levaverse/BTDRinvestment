// 用法：node --import <本文件的 file URL> <脚本>（或 NODE_OPTIONS=--import=<file URL>）。把子进程里 `gh api …` 的 execFileSync 调用换成按应答表回答，git 等其他命令照常执行。
// 与 fake-gh-preload.mjs（M5，路由表 FAKE_GH_ROUTES，只认 `gh api repos/<仓库>/…` 带 --method 的写法）分开：提交服务的 gh 调用是 `gh api repos/{owner}/{repo}/rules/branches/<分支>`
// （花括号原样交给 gh 自己展开），那个文件取 args[3]，对这种写法会出错；两个文件的日志格式也不同，所以另立。
// 为什么不在 PATH 里放一个假的 gh 可执行文件：Windows 上 execFileSync 起不了没有 .exe 的脚本。
// FAKE_GH_TABLE：JSON 文件，键是 `gh api` 之后第一个不以 - 开头的参数去掉 `repos/<owner>/<repo>/`（花括号占位或真实名字都行）的那一段（含查询串），
//   值是应答（原样 JSON.stringify 返回）；值是 { "__fail": "说明" } 时按 gh 失败（退出码 1）处理；表里没有的键同样失败。
// FAKE_GH_LOG：每次 gh 与 git 的 execFileSync 调用追加一行 JSON { file, args, cwd }。cwd 取 options.cwd，没有就取 `git -C <目录>` 的目录，再没有就是进程当前目录。
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, readFileSync } from "node:fs";

const real = childProcess.execFileSync;

childProcess.execFileSync = function execFileSync(file, args, options) {
  if (file !== "gh" && file !== "git") return real.apply(this, arguments);
  const list = Array.isArray(args) ? args : [];
  const cwd = options?.cwd ?? (file === "git" && list[0] === "-C" ? list[1] : process.cwd());
  if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ file, args: list, cwd: String(cwd) }) + "\n");
  if (file === "git") return real.apply(this, arguments);
  const fail = (message) => Object.assign(new Error(message), { status: 1, stderr: message });
  if (list[0] !== "api") throw fail("fake gh: unsupported command " + list.join(" "));
  const endpoint = list.slice(1).find((item) => !item.startsWith("-"));
  if (!endpoint) throw fail("fake gh: no endpoint");
  const key = endpoint.replace(/^repos\/[^/]+\/[^/]+\//, "");
  const table = JSON.parse(readFileSync(process.env.FAKE_GH_TABLE, "utf8"));
  if (!Object.hasOwn(table, key)) throw fail("fake gh: no answer for " + key);
  if (table[key] && typeof table[key] === "object" && Object.hasOwn(table[key], "__fail")) throw fail(String(table[key].__fail));
  return JSON.stringify(table[key]);
};

syncBuiltinESMExports();
