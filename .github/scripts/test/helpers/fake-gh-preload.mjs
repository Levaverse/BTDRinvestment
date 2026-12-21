// 用法：node --import <本文件的 file URL> <脚本>。把子进程里对 gh 的 execFileSync 调用换成按路由表应答，git 等其他命令照常执行。
// 为什么不在 PATH 里放一个假的 gh 可执行文件：Windows 上 execFileSync 起不了没有 .exe 的脚本。
// 路由表是环境变量 FAKE_GH_ROUTES 指向的 JSON 文件：键是 `gh api repos/<仓库>/` 之后的那一段（含查询串），值是应答。
// 分页请求（--paginate --slurp）的值应是"页的数组"，与真实的 gh 一致。FAKE_GH_LOG 指向的文件里逐行记下每次调用。
// `gh run download <运行号> -n <产物名> -D <目录> -R <仓库>`：FAKE_GH_ARTIFACTS 指向的 JSON 文件里键为 "<运行号>/<产物名>" 的值，写成目录里的 verified-releases.json；
// 键不存在（产物过期或没有）时与真实的 gh 一样以非 0 失败。日志里这类调用的 endpoint 记作 "run-download <运行号>/<产物名>"。
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const real = childProcess.execFileSync;

childProcess.execFileSync = function execFileSync(file, args, options) {
  if (file !== "gh") return real.apply(this, arguments);
  const fail = (message) => Object.assign(new Error(message), { status: 1, stderr: message });
  if (args[0] === "run" && args[1] === "download") {
    const key = args[2] + "/" + args[args.indexOf("-n") + 1];
    if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ endpoint: "run-download " + key, paginate: false }) + "\n");
    const artifacts = process.env.FAKE_GH_ARTIFACTS ? JSON.parse(readFileSync(process.env.FAKE_GH_ARTIFACTS, "utf8")) : {};
    if (!Object.hasOwn(artifacts, key)) throw fail("fake gh: no artifact " + key);
    // 值是 { __files: { 文件名: 内容 } } 时，把这些文件原样写进目录（造"压缩包里多一个文件"之类的情形）。
    const target = args[args.indexOf("-D") + 1];
    if (artifacts[key]?.__files) {
      for (const [name, content] of Object.entries(artifacts[key].__files)) writeFileSync(join(target, name), typeof content === "string" ? content : JSON.stringify(content));
      return "";
    }
    // 审查产物（review-<头>）只有一个文件 review.json；e2e 证据（e2e-<头>）只有 deployment-evidence.json；guard 证据（guard-<头>）只有 guard-evidence.json；别的产物（验证过的发布清单）写成 verified-releases.json。
    const artifactName = key.split("/")[1];
    const file = artifactName.startsWith("review-") ? "review.json" : artifactName.startsWith("e2e-") ? "deployment-evidence.json" : artifactName.startsWith("guard-") ? "guard-evidence.json" : "verified-releases.json";
    writeFileSync(join(target, file), JSON.stringify(artifacts[key]));
    return "";
  }
  const routes = JSON.parse(readFileSync(process.env.FAKE_GH_ROUTES, "utf8"));
  if (args[0] !== "api") throw fail("fake gh: unsupported command " + args.join(" "));
  const endpoint = args[3].replace(/^repos\/[^/]+\/[^/]+\//, "");
  if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ endpoint, paginate: args.includes("--paginate") }) + "\n");
  if (!Object.hasOwn(routes, endpoint)) throw fail("fake gh: no route for " + endpoint);
  const paginate = args.includes("--paginate");
  if (paginate && !Array.isArray(routes[endpoint])) throw fail("fake gh: " + endpoint + " is paginated, give an array of pages");
  return JSON.stringify(routes[endpoint]);
};

syncBuiltinESMExports();
