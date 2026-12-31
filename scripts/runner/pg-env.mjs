#!/usr/bin/env node
// 用环境变量里的连接串运行 psql、pg_dump（plan 1.6、第 9 节；第四次审查 F16）：
// 连接串（含密码）拆成 libpq 的 PG* 环境变量交给子进程，不作为参数出现在任何进程的命令行上（ps、/proc/<pid>/cmdline、进程诊断记录都看不到）。
//   node scripts/runner/pg-env.mjs <放连接串的变量名> -- <命令> [参数…]
// 不打印连接串或其中任何一段；不认识的连接参数一律拒绝（宁可不连，也不悄悄丢掉 sslmode 之类的设置）。
import { spawnSync } from "node:child_process";

const PARAMS = {
  sslmode: "PGSSLMODE",
  sslrootcert: "PGSSLROOTCERT",
  channel_binding: "PGCHANNELBINDING",
  connect_timeout: "PGCONNECT_TIMEOUT",
  application_name: "PGAPPNAME",
  options: "PGOPTIONS",
  target_session_attrs: "PGTARGETSESSIONATTRS",
};

/** 连接串 → libpq 环境变量。形状不对或有不认识的参数就抛错（错误信息不含连接串）。 */
export function pgEnv(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error("连接串不合法");
  }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") throw new Error("连接串要以 postgres:// 或 postgresql:// 开头");
  if (!u.hostname) throw new Error("连接串没有主机");
  const db = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!db || db.includes("/")) throw new Error("连接串没有库名");
  const env = { PGHOST: u.hostname, PGDATABASE: db };
  if (u.port) env.PGPORT = u.port;
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  for (const [k, v] of u.searchParams) {
    const name = PARAMS[k];
    if (!name) throw new Error(`连接串里有不认识的参数 ${k}`);
    env[name] = v;
  }
  return env;
}

/** 子进程的环境：去掉原来放连接串的变量和别的 PG* 变量，再放进拆好的那几个。 */
export function childEnv(parent, varName) {
  const out = {};
  for (const [k, v] of Object.entries(parent)) if (k !== varName && !k.startsWith("PG") && v !== undefined) out[k] = v;
  return { ...out, ...pgEnv(parent[varName] ?? "") };
}

function main() {
  const args = process.argv.slice(2);
  const sep = args.indexOf("--");
  const varName = args[0];
  if (sep !== 1 || !varName || !/^[A-Z][A-Z0-9_]*$/.test(varName) || args.length < 3) {
    console.error("用法：node scripts/runner/pg-env.mjs <变量名> -- <命令> [参数…]");
    process.exit(64);
  }
  if (!process.env[varName]) {
    console.error(`${varName} 没有设置`);
    process.exit(3);
  }
  let env;
  try {
    env = childEnv(process.env, varName);
  } catch (error) {
    console.error(`${varName}：${error instanceof Error ? error.message : "连接串不合法"}`);
    process.exit(3);
  }
  const [cmd, ...rest] = args.slice(2);
  const r = spawnSync(cmd, rest, { stdio: "inherit", env });
  if (r.error) {
    console.error(`启动 ${cmd} 失败`);
    process.exit(127);
  }
  process.exit(r.status ?? 1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
