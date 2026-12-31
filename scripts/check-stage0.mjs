#!/usr/bin/env node
// 地基自检与工作树测试环境校验（.ai/bin/pool.sh prepare 会调用）。只用 Node 标准库，不联网，只打印变量名，不打印值。
//   node scripts/check-stage0.mjs                    核对地基必备文件与四处 local/ 排除（附录 B.3）
//   node scripts/check-stage0.mjs --env-file <路径>  核对一份测试环境文件能不能放进工作树
// 退出码：0 通过；1 有问题（每条一行，写明怎么改）；2 用法错误。
import { existsSync, lstatSync, readFileSync } from "node:fs";

const REQUIRED = [
  "AGENTS.md", "CLAUDE.md", "DESIGN.md", ".env.example", ".gitattributes", "package.json", "pnpm-lock.yaml", "tsconfig.json",
  "eslint.config.mjs", "vitest.config.ts", "playwright.config.ts", ".secretlintrc.json", ".secretlintignore", "vercel.json",
  "src/app/layout.tsx", "src/app/globals.css", "src/app/api/health/route.ts", "src/app/debug/page.tsx", "src/app/api/debug/run/route.ts",
  "src/app/api/debug/real-chain/route.ts", "scripts/real-chain-adapter.mjs", "src/lib/db/server.ts", "src/lib/db/admin.ts",
  "src/lib/database.types.ts", "db/seed.sql", "docs/wiring.md", "e2e/support/required-tests.json", "e2e/support/labels.md",
  "e2e/support/labels.ts", "e2e/support/check-delivered.ts", "docs/stage0-report.md",
];

function parseEnvFile(text) {
  const out = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out.set(m[1], value);
  }
  return out;
}

function exampleSpec() {
  const text = readFileSync(".env.example", "utf8");
  const spec = new Map();
  let pending = null;
  for (const line of text.split(/\r?\n/)) {
    const c = /^# ([A-Z_][A-Z0-9_]*)：(.*)$/.exec(line);
    if (c) {
      pending = { name: c[1], runnerOnly: c[2].includes("[runner-only]"), neverInTests: c[2].includes("[never-in-tests]") };
      continue;
    }
    const v = /^([A-Z_][A-Z0-9_]*)=$/.exec(line);
    if (v && pending && pending.name === v[1]) spec.set(v[1], pending);
    pending = null;
  }
  return spec;
}

function checkTree() {
  const problems = [];
  for (const file of REQUIRED) if (!existsSync(file)) problems.push(`缺 ${file}：地基要交付它（docs/plan.md 3.1、手册附录 B）`);
  const has = (file, needle, hint) => {
    if (existsSync(file) && !readFileSync(file, "utf8").includes(needle)) problems.push(`${file} 没有排除 local/：${hint}`);
  };
  has("tsconfig.json", '"local"', 'exclude 写 ["node_modules", "local"]');
  has("eslint.config.mjs", '"local/**"', '全局忽略加 "local/**"');
  has("vitest.config.ts", '"local/**"', 'exclude 加 "local/**"');
  has(".secretlintignore", "local/**", "加一行 local/**");
  if (existsSync("package.json")) {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    if (!/^pnpm@\d+\.\d+\.\d+$/.test(pkg.packageManager ?? "")) problems.push("package.json 的 packageManager 要锁定 pnpm 版本（pnpm@x.y.z）");
    for (const s of ["typecheck", "lint", "test", "acceptance", "verify", "e2e", "secrets"]) if (!pkg.scripts?.[s]) problems.push(`package.json 缺脚本 ${s}（附录 B.3）`);
  }
  return problems;
}

function checkEnvFile(path) {
  const problems = [];
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return ["读不到测试环境文件：检查路径"];
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return ["测试环境文件要是普通文件，不能是链接"];
  if ((stat.mode & 0o077) !== 0) problems.push("测试环境文件的权限要是 600（chmod 600 <文件>）");
  const env = parseEnvFile(readFileSync(path, "utf8"));
  const spec = exampleSpec();
  for (const [name, value] of env) {
    const entry = spec.get(name);
    if (!entry) {
      problems.push(`${name} 不在 .env.example 里：删掉，或先由地基登记这个变量`);
      continue;
    }
    if (value === "") continue;
    if (entry.neverInTests) problems.push(`${name} 只许在生产 runner 上设置：从测试环境文件里删掉`);
    else if (entry.runnerOnly) problems.push(`${name} 只属于生产 runner：从测试环境文件里删掉`);
  }
  const value = (name) => env.get(name) ?? "";
  if (value("DEBUG_TOKEN").length < 16) problems.push("DEBUG_TOKEN 要有至少 16 个字符的测试值");
  if (value("MOCK_SESSION_SECRET").length < 32) problems.push("MOCK_SESSION_SECRET 要有至少 32 个字符的测试值");
  if (!["", "mock"].includes(value("ADAPTER_MODE"))) problems.push("工作树里 ADAPTER_MODE 只能是 mock（或不设）");
  if (!["", "mock"].includes(value("AUTH_ADAPTER"))) problems.push("工作树里 AUTH_ADAPTER 只能是 mock（或不设）");
  for (const name of ["PRIVY_APP_SECRET", "CHAIN_RPC_URLS", "ANTHROPIC_API_KEY", "TIINGO_TOKEN", "ALPACA_KEY", "ALPACA_SECRET"]) {
    if (value(name)) problems.push(`${name} 不进工作树（只给 D1 探针或 runner）：从测试环境文件里删掉`);
  }
  return problems;
}

const args = process.argv.slice(2);
let problems;
if (args.length === 0) problems = checkTree();
else if (args.length === 2 && args[0] === "--env-file") problems = checkEnvFile(args[1]);
else {
  console.error("用法：node scripts/check-stage0.mjs [--env-file <路径>]");
  process.exit(2);
}
for (const p of problems) console.log("STAGE0 " + p);
console.log(`STAGE0 problems=${problems.length}`);
process.exitCode = problems.length ? 1 : 0;
