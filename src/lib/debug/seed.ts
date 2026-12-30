import type { Queryable } from "@/lib/db/types";
import { ScenarioError } from "./scenario";
import { DebugRequestError } from "./errors";

// 场景预置数据的写入（只给调试入口与地基样板用）：列名先对 information_schema 核对，值一律参数化。
export const IDENT = /^[a-z_][a-z0-9_]*$/;

export type ColumnInfo = { column_name: string; data_type: string; udt_name: string };

/**
 * 一次请求里的列信息缓存（E1c 实跑返修）：表名 → 列名 → 列信息，按 ordinal_position 排好；查过但不存在的表不进缓存。
 * 只在一次请求（一个事务）里共用，不跨请求、不跨进程：测试与迁移会在同一进程里换库、加列，缓存不能活得比请求更久。
 */
export type ColumnCache = Map<string, Map<string, ColumnInfo>>;
export const columnCache = (): ColumnCache => new Map();

/**
 * 把还没查过的表的列信息一次查回来放进缓存（一次往返，不是每张表、每行一次）。表名先过 IDENT，不合格的按原样回 400 bad-table。
 * 不存在的表这里不报错：用到它的时候（columnsOf）才报，报错的先后与逐行写入时一样。
 */
export async function loadColumns(db: Queryable, tables: readonly string[], cache: ColumnCache): Promise<ColumnCache> {
  for (const t of tables) if (!IDENT.test(t)) throw new DebugRequestError(400, "bad-table");
  const missing = [...new Set(tables)].filter((t) => !cache.has(t));
  if (missing.length === 0) return cache;
  const r = await db.query<ColumnInfo & { table_name: string }>(
    "select table_name, column_name, data_type, udt_name from information_schema.columns where table_schema = current_schema() and table_name = any($1::text[]) order by table_name, ordinal_position",
    [missing],
  );
  for (const c of r.rows) {
    let cols = cache.get(c.table_name);
    if (!cols) cache.set(c.table_name, (cols = new Map()));
    cols.set(c.column_name, { column_name: c.column_name, data_type: c.data_type, udt_name: c.udt_name });
  }
  return cache;
}

async function columnsOf(db: Queryable, table: string, cache: ColumnCache): Promise<Map<string, ColumnInfo>> {
  await loadColumns(db, [table], cache);
  const cols = cache.get(table);
  if (!cols || cols.size === 0) throw new ScenarioError(`场景要预置的表不存在：${table}`);
  return cols;
}

// 一条 insert 的参数上限：PostgreSQL 的绑定参数最多 65535 个，留足余量。
const MAX_PARAMS = 30_000;

/** 一行已核对的写入：列名 → 参数值（json/jsonb 已转成字符串）。 */
type Prepared = Map<string, unknown>;

function prepare(table: string, cols: Map<string, ColumnInfo>, scope: string, row: Record<string, unknown>, producedBy: string): Prepared {
  if ("scope" in row || "produced_by" in row) throw new ScenarioError(`${table}：场景不能自己写 scope 或 produced_by`);
  const out: Prepared = new Map();
  for (const [k, v] of Object.entries({ ...row, scope, produced_by: producedBy })) {
    const col = cols.get(k);
    if (!col || !IDENT.test(k)) throw new ScenarioError(`${table} 没有列 ${k}`);
    out.set(k, col.data_type === "json" || col.data_type === "jsonb" ? JSON.stringify(v) : v);
  }
  return out;
}

/**
 * 多行写成一条 insert（多行 VALUES）。各行给的列不同时取并集，某行没给的列写 DEFAULT，和逐行写入时省略那一列的效果一样
 * （取列的默认值，不是 null）。超过参数上限就分成几条，行的先后不变。
 */
async function insertPrepared(db: Queryable, table: string, cols: Map<string, ColumnInfo>, rows: readonly Prepared[]): Promise<void> {
  let start = 0;
  while (start < rows.length) {
    const names: string[] = [];
    let end = start;
    for (; end < rows.length; end++) {
      const extra = [...(rows[end] as Prepared).keys()].filter((k) => !names.includes(k));
      // 按"行数 × 列数"保守估参数个数（没给的列写 DEFAULT，实际不占参数）；第一行总是放得下。
      if (end > start && (end - start + 1) * (names.length + extra.length) > MAX_PARAMS) break;
      names.push(...extra);
    }
    const values: unknown[] = [];
    const tuples = rows.slice(start, end).map((row) => {
      const cells = names.map((k) => {
        if (!row.has(k)) return "DEFAULT";
        values.push(row.get(k));
        return cols.get(k)?.data_type === "jsonb" ? `$${values.length}::jsonb` : `$${values.length}`;
      });
      return `(${cells.join(", ")})`;
    });
    await db.query(`insert into ${table} (${names.join(", ")}) values ${tuples.join(", ")}`, values);
    start = end;
  }
}

/**
 * 预置一张表的多行（E1c 实跑返修：按表批量写，一张表一条 insert）：scope 与 produced_by 一律由这里写，场景不能冒充被测任务的产物。
 * 核对与报错的先后与逐行写入相同：前面合格的行先写进去（数据库的拒绝先报），遇到第一处不合格（自带 scope、没有的列）才报。
 */
export async function insertRows(
  db: Queryable, table: string, scope: string, rows: readonly Record<string, unknown>[], producedBy = "fixture", cache: ColumnCache = columnCache(),
): Promise<void> {
  if (rows.length === 0) return;
  const cols = await columnsOf(db, table, cache);
  const ready: Prepared[] = [];
  for (const row of rows) {
    let prepared: Prepared;
    try {
      prepared = prepare(table, cols, scope, row, producedBy);
    } catch (error) {
      if (ready.length) await insertPrepared(db, table, cols, ready);
      throw error;
    }
    ready.push(prepared);
  }
  await insertPrepared(db, table, cols, ready);
}

/** 预置一组表（场景的 seed、步骤的 seed）：列信息一次查回，每张表一条 insert，表的先后照给的顺序。 */
export async function insertSeed(db: Queryable, scope: string, seed: Record<string, readonly Record<string, unknown>[]>, producedBy = "fixture", cache: ColumnCache = columnCache()): Promise<void> {
  const entries = Object.entries(seed).filter(([, rows]) => rows.length > 0);
  if (entries.length === 0) return;
  // 只预取合格的表名：不合格的留到轮到它时由 insertRows 回 400 bad-table，报错的先后不变。
  await loadColumns(db, entries.map(([t]) => t).filter((t) => IDENT.test(t)), cache);
  for (const [table, rows] of entries) await insertRows(db, table, scope, rows, producedBy, cache);
}

/** 预置一行：scope 与 produced_by 一律由这里写（produced_by = fixture），场景不能冒充被测任务的产物。 */
export async function insertRow(db: Queryable, table: string, scope: string, row: Record<string, unknown>, producedBy = "fixture", cache: ColumnCache = columnCache()): Promise<void> {
  await insertRows(db, table, scope, [row], producedBy, cache);
}
