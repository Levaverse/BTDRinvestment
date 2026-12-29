import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { iso, IsoTime, Scope, unavailable, type Unavailable } from "./common";

// ScanReceipt：disclosures 提供，trading 使用（W-20）。没有、过期、晚于现在或不完整时返回"不可用"。
export const ScanReceiptSchema = z.object({ scope: Scope, scannedAt: IsoTime, complete: z.literal(true), latestAccession: z.string().nullable(), allJudged: z.literal(true) });
export type ScanReceipt = z.infer<typeof ScanReceiptSchema>;

export async function latestScan(db: Queryable, scope: string, now: Date, freshMinutes = 30): Promise<ScanReceipt | Unavailable> {
  const found = await db.query<Record<string, unknown>>("select * from scan_receipts where scope = $1 order by scanned_at desc limit 1", [scope]);
  const r = found.rows[0];
  if (!r) return unavailable("no-scan");
  const scannedAt = iso(r.scanned_at);
  if (!scannedAt) return unavailable("scan-stale");
  const age = now.getTime() - new Date(scannedAt).getTime();
  // 扫描时间晚于现在（时钟或数据异常）不能证明"发单前 30 分钟内已完成扫描"（plan 2.6），同样不可用。
  if (age < 0) return unavailable("scan-future");
  if (age > freshMinutes * 60_000) return unavailable("scan-stale");
  if (r.complete !== true) return unavailable("scan-incomplete");
  if (r.all_judged !== true) return unavailable("scan-not-judged");
  return ScanReceiptSchema.parse({ scope, scannedAt, complete: true, latestAccession: (r.latest_accession as string | null) ?? null, allJudged: true });
}
