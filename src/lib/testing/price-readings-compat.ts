import { readFileSync } from "node:fs";
import { join } from "node:path";

// W-05 兼容表（E1b G-g4-01）：price-readings-compat.sql 的读取与角色替换，单元测试（createTestDb 的 extraMigrations）
// 和 scripts/w05-compat.mjs（打印给维护者装进一次性测试库）用同一份 SQL。只许 test、preview 两种范围；生产一律拒绝。
// 替换规则同 .github/scripts/migration-sql.mjs：:"web_role" → <范围>_web，:"worker_role" → <范围>_worker。
export const PRICE_READINGS_COMPAT_FILE = "src/lib/testing/price-readings-compat.sql";

/** 兼容表的标记（E1b 第二轮 G2-g7-07）：price-readings-compat.sql 装表时写进表注释，删表前核对；prices 的正式表没有它。 */
export const PRICE_READINGS_COMPAT_MARKER = "btdr:w05-compat";

/**
 * 删掉兼容表（prices 的正式迁移要建同名表之前，或 E1c 跑完之后）。E1b 第二轮 G2-g7-07：原来是不带条件的 drop table，
 * 当前 schema 若已有 prices 的正式表就会把它删掉；改为先核对非生产 schema、非生产角色和兼容表标记，不符就抛错、什么都不删。
 * 与 scripts/w05-compat.mjs 的 DROP 同一段（scripts/w05-compat.test.ts 核对两边一致）。
 */
export const PRICE_READINGS_COMPAT_DROP = `-- 删 W-05 兼容表（E1b 第二轮 G2-g7-07）：只删当前 schema 里带兼容表标记（btdr:w05-compat）的 price_readings；不在生产 schema、生产角色下执行。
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

/** 一次性库登记的前缀（E1b 第三轮 G3-c-03）：写在当前 schema 的注释里，后面跟 db=<库名> schema=<schema>。 */
export const PRICE_READINGS_COMPAT_DISPOSABLE = "btdr:w05-disposable";

/**
 * 把当前库的当前 schema 显式登记为兼容表的一次性目标（E1b 第三轮 G3-c-03）。原来 --drop 只排除生产 schema、生产角色再核对表标记，
 * 共享测试库若误装了带标记的兼容表，照样会删；现在删表 SQL 先核对这条登记（库名和 schema 都对上），没登记的库一律拒绝。
 * 与 scripts/w05-compat.mjs 的 REGISTER 同一段（scripts/w05-compat.test.ts 核对两边一致）。
 */
export const PRICE_READINGS_COMPAT_REGISTER = `-- 把当前库的当前 schema 登记为 W-05 兼容表的一次性目标（E1b 第三轮 G3-c-03）：只在确认是一次性测试库之后执行；共享测试库、生产库不要登记。
-- --drop 生成的删表 SQL 先核对这条登记（库名与 schema 都要对上），再核对表标记；没登记的库一律不删。
do $$
begin
  if current_schema() is null or current_schema() like '%prod%' or current_user like 'prod\\_%' then
    raise exception '一次性库登记只给测试库：不在生产 schema 或生产角色下执行';
  end if;
  execute format('comment on schema %I is %L', current_schema(), format('btdr:w05-disposable db=%s schema=%s', current_database(), current_schema()));
end $$;`;

export function priceReadingsCompatSql(scope: "test" | "preview", root: string = process.cwd()): string {
  if (scope !== "test" && scope !== "preview") throw new Error("兼容表只给一次性测试库：范围只能是 test 或 preview");
  const source = readFileSync(join(root, PRICE_READINGS_COMPAT_FILE), "utf8");
  return source.replaceAll(':"web_role"', `${scope}_web`).replaceAll(':"worker_role"', `${scope}_worker`);
}
