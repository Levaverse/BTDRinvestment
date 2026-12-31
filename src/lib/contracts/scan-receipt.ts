import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { iso, IsoTime, Scope, unavailable, type Unavailable } from "./common";
import { checkCompletion } from "./completion";

// ScanReceipt：disclosures 提供，trading 使用（W-20）。没有、过期、晚于现在或不完整时返回"不可用"。
// latestScan 只核对回执这一行本身（含它自称的 all_judged）；下单前一律用下面的 latestScanCovering，它另外核对回执之后的新披露
// 和每一份披露的取数、判断凭据（completion.ts）。只看 latestScan 证明不了计划 2.6 第 5 项。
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

// ── E1b 返修（l1）：G-g1-02 ──
// W-20 补充：回执本身合格（latestScan 的全部判断）之外，还要核对回执之后有没有出现新披露（plan 2.6 第 5 项"有一份新披露还没判断，
// 昨晚的决策就不执行"）。直接读同范围的 disclosures，不经 W-06 readComplete——正文没读全的新披露也要拦下（readComplete 会把它滤掉）。
// 不可用的原因（都按"不下单"处理）：
//   - latestScan 的原因（no-scan、scan-stale、scan-future、scan-incomplete、scan-not-judged）；
//   - new-disclosure：有披露的发布时间晚于回执的扫描时间（不论是否读全）；
//   - disclosure-undated：有披露没有发布时间、又不是回执记下的最新那一份，证明不了它在扫描之前；
//   - disclosure-missing（返修第 1 轮 F1）：回执记下的最新那一份（latest_accession）在本范围的 disclosures 里没有——没有行就没有
//     原文哈希、读全状态和凭据可对，核对不了，按不可用（live 与 e2e- 一样；只放回执的场景要同时预置披露行和两张凭据）；
//   - disclosure-unread：有披露在回执的未读清单里，或在扫描之前发布却还没读全（回执说读全了，表里却不是，按没读全处理）；
//   - disclosure-not-extracted、disclosure-not-judged（地基修订 F1 首批卡点，disclosures 审查 F1）：回执覆盖的每一份披露
//     （扫描之前发布的；发布时间不明而正是回执记下的最新那一份的）都要有取数凭据和判断凭据，按范围、编号、现在的原文哈希匹配
//     （completion.ts#checkCompletion）。缺取数凭据（没有、未完成、对应旧原文、写入者不对）报 not-extracted；取数齐了、
//     缺判断凭据（同上，或判断早于最近一次取数）报 not-judged。凭据的时刻晚于 now（下单检查时点）的不算（返修第 1 轮 F2）。
//     不再只信回执里的 all_judged。
// 不看 disclosures.created_at：场景预置的行由数据库按真实时间写，和场景时钟无关。
export type ScanCoverageReason = "new-disclosure" | "disclosure-undated" | "disclosure-missing" | "disclosure-unread" | "disclosure-not-extracted" | "disclosure-not-judged";

export async function latestScanCovering(db: Queryable, scope: string, now: Date, freshMinutes = 30): Promise<ScanReceipt | Unavailable> {
  const receipt = await latestScan(db, scope, now, freshMinutes);
  if ("status" in receipt) return receipt;
  const r = (await db.query<{ unread_accessions: string[] | null }>("select unread_accessions from scan_receipts where scope = $1 order by scanned_at desc limit 1", [scope])).rows[0];
  const unread = new Set(r?.unread_accessions ?? []);
  const rows = (await db.query<{ accession: string; filed_at: unknown; complete: boolean }>("select accession, filed_at, complete from disclosures where scope = $1", [scope])).rows;
  const scannedAt = new Date(receipt.scannedAt).getTime();
  // 多份披露各有问题时报最要紧的一种：新披露 > 发布时间不明 > 点名的不在表里 > 没读全 > 没取数 > 没判断。
  const order: ScanCoverageReason[] = ["new-disclosure", "disclosure-undated", "disclosure-missing", "disclosure-unread", "disclosure-not-extracted", "disclosure-not-judged"];
  const found = new Set<ScanCoverageReason>();
  if (receipt.latestAccession !== null && !rows.some((d) => d.accession === receipt.latestAccession)) found.add("disclosure-missing");
  const covered: string[] = [];
  for (const d of rows) {
    const filed = iso(d.filed_at);
    const unreadHere = d.complete !== true || unread.has(d.accession);
    if (filed === null) {
      if (d.accession !== receipt.latestAccession) found.add("disclosure-undated");
      else if (unreadHere) found.add("disclosure-unread");
      else covered.push(d.accession);
    } else if (new Date(filed).getTime() > scannedAt) found.add("new-disclosure");
    else if (unreadHere) found.add("disclosure-unread");
    else covered.push(d.accession);
  }
  if (found.size === 0) {
    for (const c of await checkCompletion(db, scope, covered, now)) {
      if (c.extract !== "done") found.add("disclosure-not-extracted");
      else if (c.judge !== "done") found.add("disclosure-not-judged");
    }
  }
  const worst = order.find((x) => found.has(x));
  return worst === undefined ? receipt : unavailable(worst);
}
