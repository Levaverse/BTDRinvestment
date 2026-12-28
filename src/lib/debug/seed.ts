import type { Queryable } from "@/lib/db/types";
import { ScenarioError } from "./scenario";
import { DebugRequestError } from "./errors";

// 场景预置数据的写入（只给调试入口与地基样板用）：列名先对 information_schema 核对，值一律参数化。
export const IDENT = /^[a-z_][a-z0-9_]*$/;

type ColumnInfo = { column_name: string; data_type: string; udt_name: string };

async function columns(db: Queryable, table: string): Promise<Map<string, ColumnInfo>> {
  if (!IDENT.test(table)) throw new DebugRequestError(400, "bad-table");
  const r = await db.query<ColumnInfo>("select column_name, data_type, udt_name from information_schema.columns where table_schema = current_schema() and table_name = $1", [table]);
  if (r.rows.length === 0) throw new ScenarioError(`场景要预置的表不存在：${table}`);
  return new Map(r.rows.map((c) => [c.column_name, c]));
}

/** 预置一行：scope 与 produced_by 一律由这里写（produced_by = fixture），场景不能冒充被测任务的产物。 */
export async function insertRow(db: Queryable, table: string, scope: string, row: Record<string, unknown>, producedBy = "fixture"): Promise<void> {
  const cols = await columns(db, table);
  if ("scope" in row || "produced_by" in row) throw new ScenarioError(`${table}：场景不能自己写 scope 或 produced_by`);
  const entries = Object.entries({ ...row, scope, produced_by: producedBy });
  const names: string[] = [];
  const values: string[] = [];
  const params: unknown[] = [];
  for (const [k, v] of entries) {
    const col = cols.get(k);
    if (!col || !IDENT.test(k)) throw new ScenarioError(`${table} 没有列 ${k}`);
    params.push(col.data_type === "json" || col.data_type === "jsonb" ? JSON.stringify(v) : v);
    names.push(k);
    values.push(col.data_type === "jsonb" ? `$${params.length}::jsonb` : `$${params.length}`);
  }
  await db.query(`insert into ${table} (${names.join(", ")}) values (${values.join(", ")})`, params);
}

