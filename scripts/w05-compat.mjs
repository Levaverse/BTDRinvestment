#!/usr/bin/env node
// W-05 兼容表的 SQL（E1b G-g4-01，发起人 E1b 答复照推荐）：只打印，不连任何数据库。维护者确认目标是一次性测试库之后，自己用 psql 执行。
//   node scripts/w05-compat.mjs [--scope test|preview]   打印建表、行级权限与授权的 SQL（默认 test：test_web、test_worker）
//   node scripts/w05-compat.mjs --drop                    打印删表的 SQL（E1c 跑完、或 prices 的正式迁移要建同名表之前）
// 不许装进共享测试库或生产库：共享测试库里有了它，prices 的迁移（db/migrations）就建不了 price_readings。SQL 自己也会拒绝已存在的表和 prod schema。
// 来源是 src/lib/testing/price-readings-compat.sql，单元测试（src/lib/testing/placeholder-drill.test.ts）装的是同一份。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE = "src/lib/testing/price-readings-compat.sql";
export const DROP = "drop table if exists price_readings;";

/** → { code, out }；out 是要打印到标准输出的文字（SQL 或用法）。 */
export function main(argv, root = ROOT) {
  const usage = "Usage: w05-compat.mjs [--scope test|preview] | --drop";
  if (argv.length === 1 && argv[0] === "--drop") return { code: 0, out: DROP + "\n" };
  let scope = "test";
  if (argv.length === 2 && argv[0] === "--scope") scope = argv[1];
  else if (argv.length !== 0) return { code: 2, out: usage + "\n" };
  if (scope !== "test" && scope !== "preview") return { code: 2, out: "兼容表只给一次性测试库：--scope 只能是 test 或 preview\n" };
  const sql = readFileSync(join(root, SOURCE), "utf8").replaceAll(':"web_role"', `${scope}_web`).replaceAll(':"worker_role"', `${scope}_worker`);
  return { code: 0, out: `-- 只装进一次性测试库（scripts/w05-compat.mjs --scope ${scope}）\nbegin;\n${sql}\ncommit;\n` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, out } = main(process.argv.slice(2));
  (code === 0 ? process.stdout : process.stderr).write(out);
  process.exitCode = code;
}
