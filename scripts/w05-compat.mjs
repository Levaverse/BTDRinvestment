#!/usr/bin/env node
// W-05 兼容表的 SQL（E1b G-g4-01，发起人 E1b 答复照推荐）：只打印，不连任何数据库。维护者确认目标是一次性测试库之后，自己用 psql 执行。
//   node scripts/w05-compat.mjs [--scope test|preview]   打印建表、行级权限与授权的 SQL（默认 test：test_web、test_worker）
//   node scripts/w05-compat.mjs --drop                    打印删表的 SQL（E1c 跑完、或 prices 的正式迁移要建同名表之前）；只删带兼容表标记的表
//   node scripts/w05-compat.mjs --register                打印"把当前库登记为一次性目标"的 SQL（E1b 第三轮 G3-c-03）；--drop 只在登记过的库与 schema 上删
// 不许装进共享测试库或生产库：共享测试库里有了它，prices 的迁移（db/migrations）就建不了 price_readings。SQL 自己也会拒绝已存在的表和 prod schema。
// 来源是 src/lib/testing/price-readings-compat.sql，单元测试（src/lib/testing/placeholder-drill.test.ts）装的是同一份。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE = "src/lib/testing/price-readings-compat.sql";
// 删表（E1b 第二轮 G2-g7-07）：只删带兼容表标记的表，先核对非生产 schema 与角色；与 src/lib/testing/price-readings-compat.ts 的 PRICE_READINGS_COMPAT_DROP 同一段。
export const DROP = `-- 删 W-05 兼容表（E1b 第二轮 G2-g7-07）：只删当前 schema 里带兼容表标记（btdr:w05-compat）的 price_readings；不在生产 schema、生产角色下执行。
-- prices 的正式表没有这个标记，同名也不删；当前 schema 没有这张表时只提示，不报错。
do $$
declare
  target regclass := to_regclass(format('%I.price_readings', current_schema()));
begin
  if current_schema() is null or current_schema() like '%prod%' or current_user like 'prod\\_%' then
    raise exception '兼容表只在一次性测试库里删：不在生产 schema 或生产角色下执行';
  end if;
  -- E1b 第三轮 G3-c-03：先核对当前库、当前 schema 已显式登记为一次性目标（scripts/w05-compat.mjs --register），再看表标记。
  if coalesce(obj_description(to_regnamespace(current_schema())::oid, 'pg_namespace'), '') <> format('btdr:w05-disposable db=%s schema=%s', current_database(), current_schema()) then
    raise exception '当前库 % 的 schema % 没有登记为一次性库（scripts/w05-compat.mjs --register）：不删', current_database(), current_schema();
  end if;
  if target is null then
    raise notice '当前 schema 没有 price_readings，不用删';
  elsif coalesce(obj_description(target, 'pg_class'), '') <> 'btdr:w05-compat' then
    raise exception 'price_readings 没有 W-05 兼容表的标记（btdr:w05-compat）：可能是 prices 的正式表，不删';
  else
    execute format('drop table %s', target);
  end if;
end $$;`;

// 一次性库登记（E1b 第三轮 G3-c-03）：与 src/lib/testing/price-readings-compat.ts 的 PRICE_READINGS_COMPAT_REGISTER 同一段。
export const REGISTER = `-- 把当前库的当前 schema 登记为 W-05 兼容表的一次性目标（E1b 第三轮 G3-c-03）：只在确认是一次性测试库之后执行；共享测试库、生产库不要登记。
-- --drop 生成的删表 SQL 先核对这条登记（库名与 schema 都要对上），再核对表标记；没登记的库一律不删。
do $$
begin
  if current_schema() is null or current_schema() like '%prod%' or current_user like 'prod\\_%' then
    raise exception '一次性库登记只给测试库：不在生产 schema 或生产角色下执行';
  end if;
  execute format('comment on schema %I is %L', current_schema(), format('btdr:w05-disposable db=%s schema=%s', current_database(), current_schema()));
end $$;`;

/** → { code, out }；out 是要打印到标准输出的文字（SQL 或用法）。 */
export function main(argv, root = ROOT) {
  const usage = "Usage: w05-compat.mjs [--scope test|preview] | --register | --drop";
  if (argv.length === 1 && argv[0] === "--drop") return { code: 0, out: DROP + "\n" };
  if (argv.length === 1 && argv[0] === "--register") return { code: 0, out: REGISTER + "\n" };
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
