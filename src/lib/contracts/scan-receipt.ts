import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { iso, IsoTime, Scope, unavailable, type Unavailable } from "./common";

// ScanReceipt：disclosures 提供，trading 使用（W-20）。没有、过期或不完整时返回"不可用"。
export const ScanReceiptSchema = z.object({ scope: Scope, scannedAt: IsoTime, complete: z.literal(true), latestAccession: z.string().nullable(), allJudged: z.literal(true) });
export type ScanReceipt = z.infer<typeof ScanReceiptSchema>;

export async function latestScan(db: Queryable, scope: string, now: Date, freshMinutes = 30): Promise<ScanReceipt | Unavailable> {
  const found = await db.query<Record<string, unknown>>("select * from scan_receipts where scope = $1 order by scanned_at desc limit 1", [scope]);
  const r = found.rows[0];
  if (!r) return unavailable("no-scan");
  const scannedAt = iso(r.scanned_at);
  if (!scannedAt || now.getTime() - new Date(scannedAt).getTime() > freshMinutes * 60_000) return unavailable("scan-stale");
  if (r.complete !== true) return unavailable("scan-incomplete");
  if (r.all_judged !== true) return unavailable("scan-not-judged");
  return ScanReceiptSchema.parse({ scope, scannedAt, complete: true, latestAccession: (r.latest_accession as string | null) ?? null, allJudged: true });
}
