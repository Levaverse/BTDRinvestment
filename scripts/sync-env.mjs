#!/usr/bin/env node
// 把主副本的 .env.local 同步到工作树，只同步名单里的测试变量（Mock 用的测试值）。
// Privy 测试应用密钥、测试网 RPC 与各家真实令牌只给 D1 探针脚本显式读取，不进工作树（plan 第 9 节）。
//   node scripts/sync-env.mjs <主副本根目录> [<工作树根目录，默认当前目录>]
// 只打印变量名。目标已是链接、或没被 Git 忽略时拒绝。写入：同目录临时文件（600）→ 改名。
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const SYNCED = [
  "DATABASE_URL", "WORKER_DATABASE_URL", "LOCAL_DATABASE_ROLE", "DEBUG_TOKEN", "MOCK_SESSION_SECRET", "AUTH_ADAPTER", "ADAPTER_MODE",
  "TOTP_SECRET", "PORT",
];

export function filterEnv(text) {
  const kept = [];
  const names = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(raw.trim());
    if (m && SYNCED.includes(m[1])) {
      kept.push(raw.trim().replace(/^export\s+/, ""));
      names.push(m[1]);
    }
  }
  return { text: kept.join("\n") + (kept.length ? "\n" : ""), names };
}

function main() {
  const [source, target = "."] = process.argv.slice(2);
  if (!source) {
    console.error("用法：node scripts/sync-env.mjs <主副本根目录> [<工作树根目录>]");
    process.exit(2);
  }
  const from = join(resolve(source), ".env.local");
  const to = join(resolve(target), ".env.local");
  if (!existsSync(from) || !lstatSync(from).isFile()) {
    console.error("主副本没有 .env.local");
    process.exit(1);
  }
  if (existsSync(to) && lstatSync(to).isSymbolicLink()) {
    console.error("工作树的 .env.local 是链接：删掉后再同步");
    process.exit(1);
  }
  try {
    execFileSync("git", ["-C", resolve(target), "check-ignore", "-q", ".env.local"]);
  } catch {
    console.error("工作树没有用 Git 忽略 .env.local：先修 .gitignore");
    process.exit(1);
  }
  const { text, names } = filterEnv(readFileSync(from, "utf8"));
  const tmp = to + "." + randomBytes(6).toString("hex");
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  renameSync(tmp, to);
  console.log("SYNC-ENV names=" + names.join(","));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
