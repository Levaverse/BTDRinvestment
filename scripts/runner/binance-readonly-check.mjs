#!/usr/bin/env node
// V-2：币安只读核对（plan 第 10 节）。在 runner 上由发起人运行：sudo scripts/runner/run-as-runner.sh node scripts/runner/binance-readonly-check.mjs
// 实际检查在 src/runner/binance-readonly.ts（与 runner 共用同一个交易所适配器和解析函数）；这里只负责用 tsx 启动它。
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const r = spawnSync(join(root, "node_modules/.bin/tsx"), ["--conditions=react-server", join(root, "src/runner/binance-readonly.ts")], { stdio: "inherit", cwd: root, env: process.env });
process.exit(r.status ?? 1);
