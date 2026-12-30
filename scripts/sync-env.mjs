#!/usr/bin/env node
// 把主副本的 .env.local 同步到工作树，只同步名单里的测试变量（Mock 用的测试值）。
// Privy 测试应用密钥、测试网 RPC 与各家真实令牌只给 D1 探针脚本显式读取，不进工作树（plan 第 9 节）。
//   node scripts/sync-env.mjs <主副本根目录> [<工作树根目录，默认当前目录>]
// 只打印变量名。目标已是链接、或没被 Git 忽略时拒绝。写入：同目录临时文件（600）→ check-stage0.mjs --env-file 检查 → 改名。
// ADAPTER_MODE、AUTH_ADAPTER 只同步 mock（或空）；主副本里是 sandbox、privy 的不同步，只报变量名。
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// EXPECTED_DATABASE_HOST（E1b 第二轮 G2-g7-05）：e2e 开跑预检（S-81 的 identityProblems、S-85 的 healthProblems）核对测试项目用，缺了整轮中止；
// 它是测试库主机名，不是密钥。
export const SYNCED = [
  "DATABASE_URL", "WORKER_DATABASE_URL", "LOCAL_DATABASE_ROLE", "DEBUG_TOKEN", "MOCK_SESSION_SECRET", "AUTH_ADAPTER", "ADAPTER_MODE",
  "TOTP_SECRET", "PORT", "EXPECTED_DATABASE_HOST",
];

/** 这两个开关在工作树里只能是 mock（plan 第 9 节"只往 worktree 同步 Mock 用的测试值"，第四次审查 F27）：主副本里写着 sandbox、privy 的不同步。 */
export const MOCK_ONLY = ["ADAPTER_MODE", "AUTH_ADAPTER"];

const unquote = (v) => {
  const t = v.trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t;
};

export function filterEnv(text) {
  const kept = [];
  const names = [];
  const dropped = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(raw.trim());
    if (!m || !SYNCED.includes(m[1])) continue;
    if (MOCK_ONLY.includes(m[1]) && !["", "mock"].includes(unquote(m[2]))) {
      dropped.push(m[1]);
      continue;
    }
    kept.push(raw.trim().replace(/^export\s+/, ""));
    names.push(m[1]);
  }
  return { text: kept.join("\n") + (kept.length ? "\n" : ""), names, dropped };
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
  const { text, names, dropped } = filterEnv(readFileSync(from, "utf8"));
  const tmp = to + "." + randomBytes(6).toString("hex");
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  // 写进去之前先过一遍 check-stage0.mjs 的测试环境检查（第四次审查 F27）：不过就删掉临时文件，工作树里的旧文件不动。
  const check = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "check-stage0.mjs"), "--env-file", tmp], { cwd: resolve(target), encoding: "utf8" });
  if (check.status !== 0) {
    rmSync(tmp, { force: true });
    process.stdout.write(check.stdout ?? "");
    console.error("同步结果没过 check-stage0.mjs 的测试环境检查：没有写入");
    process.exit(1);
  }
  renameSync(tmp, to);
  if (dropped.length) console.log("SYNC-ENV dropped-non-mock=" + dropped.join(","));
  console.log("SYNC-ENV names=" + names.join(","));
}

if (import.meta.url === `file://${process.argv[1]}`) main();
