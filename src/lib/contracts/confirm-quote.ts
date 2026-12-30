import Decimal from "decimal.js";
import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { DecimalString, isoInstant, IsoTime, Scope, unavailable, type Unavailable } from "./common";

// E1b 返修（l1）：G-g3-03（发起人照推荐定：runner 取得并保存带采集时刻的确认报价，网页只读，锁定验收用按运行范围隔离的合成报价）。
// 确认报价是发起人在网页确认卖出（主动卖出 manual-sell）时的"确认时价格"（plan 2.6"参考价低于确认时价格的 98%，这次确认作废"、
// 2.7 第 8 项"价格下限 = 确认时价格 × 0.98"）。行情与交易所的密钥只在 runner（plan 第 9 节），网页不外呼：
//   - 写：runner 的任务取得参考价后，把它放进自己那条 job_runs 的 details.confirmQuote（{ price, capturedAt, source }），由 runCycle 照常落库
//     （生产里是哪个任务见 docs/wiring.md"契约补充·确认报价"）；场景以 produced_by = fixture 预置同样形状的一行（合成报价，按运行范围隔离）。
//   - 读：latestConfirmQuote 只读这个范围里最近一条成功（status ok）、带 confirmQuote 的任务记录，按采集时刻判新鲜：
//     采集时刻读不出、晚于 now、早于 now 超过 maxAgeSeconds（默认 120 秒，plan 2.6 第 8 项"报价不超过 2 分钟"）都不可用；
//     价格不是正的十进制数也不可用。网页按它算出价格下限（确认价 × 0.98，向上取到分：下限只会更高，更保守）写进 manual-sell 指令的 payload，
//     runner 建确认建议时照 W-21 核对两者一致。不可用时网页不能提交主动卖出（不写确认）。
export const ConfirmQuoteSchema = z.object({ scope: Scope, price: DecimalString, priceFloor: DecimalString, capturedAt: IsoTime, source: z.string().min(1), producedBy: z.string() });
export type ConfirmQuote = z.infer<typeof ConfirmQuoteSchema>;

export const CONFIRM_QUOTE_MAX_AGE_SECONDS = 120;
export const confirmPriceFloor = (price: string): string => new Decimal(price).mul("0.98").toDecimalPlaces(2, Decimal.ROUND_UP).toFixed(2);

export async function latestConfirmQuote(db: Queryable, scope: string, now: Date, maxAgeSeconds = CONFIRM_QUOTE_MAX_AGE_SECONDS): Promise<ConfirmQuote | Unavailable> {
  const row = (await db.query<{ quote: unknown; produced_by: string }>(
    `select details -> 'confirmQuote' as quote, produced_by from job_runs
      where scope = $1 and status = 'ok' and jsonb_typeof(details -> 'confirmQuote') = 'object'
      order by coalesce(finished_at, started_at, created_at) desc, id desc limit 1`,
    [scope],
  )).rows[0];
  if (!row) return unavailable("no-confirm-quote");
  const q = row.quote as { price?: unknown; capturedAt?: unknown; source?: unknown };
  const captured = isoInstant(q.capturedAt);
  if (captured === null) return unavailable("quote-time-unreadable");
  if (captured > now.getTime()) return unavailable("quote-future");
  if (now.getTime() - captured > maxAgeSeconds * 1000) return unavailable("quote-stale");
  if (typeof q.price !== "string" || !/^\d+(\.\d+)?$/.test(q.price) || !new Decimal(q.price).gt(0)) return unavailable("quote-price-unreadable");
  if (typeof q.source !== "string" || q.source === "") return unavailable("quote-source-missing");
  return ConfirmQuoteSchema.parse({ scope, price: q.price, priceFloor: confirmPriceFloor(q.price), capturedAt: new Date(captured).toISOString(), source: q.source, producedBy: row.produced_by });
}
