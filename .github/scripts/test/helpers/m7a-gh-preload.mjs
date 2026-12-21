// 用法：NODE_OPTIONS=--import=<本文件的 file URL>，状态目录在 M7A_GH_STATE（见 m7a-gh.mjs）。
// 把 node 子进程里对 gh 的 execFileSync 调用换成 handle，git 等其他命令照常执行；每次 gh 调用也追加进 calls.log。
// 为什么不靠 PATH 里的假 gh：Windows 上 execFileSync 起不了没有 .exe 的脚本。
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { handle } from "./m7a-gh.mjs";

const real = childProcess.execFileSync;

childProcess.execFileSync = function execFileSync(file, args) {
  if (file !== "gh" || !process.env.M7A_GH_STATE) return real.apply(this, arguments);
  const dir = process.env.M7A_GH_STATE;
  appendFileSync(join(dir, "calls.log"), args.join(" ") + "\n");
  const result = handle(args, JSON.parse(readFileSync(join(dir, "state.json"), "utf8")));
  if (result.code !== 0) throw Object.assign(new Error(result.stderr || "fake gh failed"), { status: result.code, stderr: result.stderr });
  return result.stdout;
};

syncBuiltinESMExports();
