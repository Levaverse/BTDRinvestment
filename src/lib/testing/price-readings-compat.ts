import { readFileSync } from "node:fs";
import { join } from "node:path";

// W-05 兼容表（E1b G-g4-01）：price-readings-compat.sql 的读取与角色替换，单元测试（createTestDb 的 extraMigrations）
// 和 scripts/w05-compat.mjs（打印给维护者装进一次性测试库）用同一份 SQL。只许 test、preview 两种范围；生产一律拒绝。
// 替换规则同 .github/scripts/migration-sql.mjs：:"web_role" → <范围>_web，:"worker_role" → <范围>_worker。
export const PRICE_READINGS_COMPAT_FILE = "src/lib/testing/price-readings-compat.sql";

/** 删掉兼容表（prices 的正式迁移要建同名表之前，或 E1c 跑完之后）。 */
export const PRICE_READINGS_COMPAT_DROP = "drop table if exists price_readings;";

export function priceReadingsCompatSql(scope: "test" | "preview", root: string = process.cwd()): string {
  if (scope !== "test" && scope !== "preview") throw new Error("兼容表只给一次性测试库：范围只能是 test 或 preview");
  const source = readFileSync(join(root, PRICE_READINGS_COMPAT_FILE), "utf8");
  return source.replaceAll(':"web_role"', `${scope}_web`).replaceAll(':"worker_role"', `${scope}_worker`);
}
