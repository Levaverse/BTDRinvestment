import type { Queryable } from "@/lib/db/types";
import { isE2eScope } from "@/lib/runtime";

// /debug 上"最小真实链路"的读回（plan"最小真实链路"：按运行编号查，读回走 /debug 页面；附录 B.2）。
// 只认真实往返写下的记录：同一范围里写这条记录的样板任务，任务记录里写明 EDGAR 走的是真实（details.edgar = 'real'）。
// 共享测试库里 Mock 跑出来的同类记录不显示（a4 审计 F14）。按运行编号读时同时绑定范围和编号：
// 范围由运行编号推出，与 scripts/real-chain-adapter.mjs 的 scopeOf 同一个写法；故意失败那一条的编号是"<运行编号>-f"。
export type ChainRow = { run_id: string; kind: string; external_ref: string | null; status: string; reason: string | null; produced_by: string };

export const REAL_CHAIN_RUN_ID = /^[A-Za-z0-9._:-]{1,80}$/;

export function realChainScope(runId: string): string {
  return "e2e-" + runId.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

const REAL_ONLY = "exists (select 1 from job_runs j where j.scope = r.scope and j.job = r.produced_by and j.details->>'edgar' = 'real')";
const COLUMNS = "r.run_id, r.kind, r.external_ref, r.status, r.reason, r.produced_by";

/** 给了运行编号：只读这次运行（和它的故意失败）的记录；没给：最近 20 条真实记录。编号不合格式返回空。 */
export async function realChainRecords(db: Queryable, runId: string | null): Promise<ChainRow[]> {
  if (runId === null) {
    return (await db.query<ChainRow>(`select ${COLUMNS} from real_chain_records r where r.scope like 'e2e-%' and ${REAL_ONLY} order by r.created_at desc limit 20`)).rows;
  }
  if (!REAL_CHAIN_RUN_ID.test(runId)) return [];
  const rows: ChainRow[] = [];
  for (const id of [runId, `${runId}-f`]) {
    const scope = realChainScope(id);
    if (!isE2eScope(scope)) continue;
    rows.push(...(await db.query<ChainRow>(`select ${COLUMNS} from real_chain_records r where r.scope = $1 and r.run_id = $2 and ${REAL_ONLY} order by r.kind`, [scope, id])).rows);
  }
  return rows;
}
