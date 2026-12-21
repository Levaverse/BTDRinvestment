// 测试用预加载（M6A 批 3 审查修复，探针密钥隔离）：NODE_OPTIONS=--import=<本文件的 file URL> 加在 m7a-gh-preload 之后。
//   · 每个 node 进程启动时往 PROBE_ENV_PROCESS_LOG 追加一行 "<入口脚本名> secret=<yes|no>"：进程自己的环境里有没有 VERCEL_AUTOMATION_BYPASS_SECRET，
//     或有没有任何变量的值包含密钥；
//   · 每次 execFileSync("gh", …) 往 PROBE_ENV_GH_LOG 追加一行 JSON：调用方的入口脚本名、传给 gh 的环境变量名清单、其中是否有密钥（同上判定）、是否显式传了 env。
// 密钥值从 PROBE_ENV_VALUE_FILE 指向的文件读（不放进环境变量，否则每个进程都"带着密钥"）；日志只记名字和布尔结果，不记值。
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, readFileSync } from "node:fs";
import { basename } from "node:path";

let secret = "";
try {
  if (process.env.PROBE_ENV_VALUE_FILE) secret = readFileSync(process.env.PROBE_ENV_VALUE_FILE, "utf8").trim();
} catch {
  secret = "";
}
const hasSecret = (env) => Object.entries(env).some(([name, value]) => name.toUpperCase() === "VERCEL_AUTOMATION_BYPASS_SECRET" || (secret !== "" && String(value).includes(secret)));

if (process.env.PROBE_ENV_PROCESS_LOG) {
  appendFileSync(process.env.PROBE_ENV_PROCESS_LOG, basename(process.argv[1] ?? "?") + " secret=" + (hasSecret(process.env) ? "yes" : "no") + "\n");
}

const previous = childProcess.execFileSync;
childProcess.execFileSync = function execFileSync(file, args, options) {
  if (file === "gh" && process.env.PROBE_ENV_GH_LOG) {
    const env = options?.env ?? process.env;
    appendFileSync(process.env.PROBE_ENV_GH_LOG, JSON.stringify({ by: basename(process.argv[1] ?? "?"), names: Object.keys(env).sort(), secret: hasSecret(env), explicitEnv: Boolean(options?.env) }) + "\n");
  }
  return previous.apply(this, arguments);
};
syncBuiltinESMExports();
