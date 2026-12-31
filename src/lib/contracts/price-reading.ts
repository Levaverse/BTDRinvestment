import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { day, dec, DecimalString, IsoDate, Scope, unavailable, type Unavailable } from "./common";

// PriceReading：prices 提供，rules、console 使用（W-05）。表 price_readings 由 prices 自己的迁移建（plan 3.1），
// 至少要有这些列：scope、produced_by、trading_day（date，按范围唯一）、close_primary、close_secondary、source_primary、source_secondary、
// usable（boolean）、high_13w、ma_10w、ma_10m、breakout、weekly_signal、monthly_signal（boolean）、reason。
// 同一份迁移里的 price_bars（E1b 第二轮收尾，G2-g6-06）至少要有：scope、produced_by、trading_day（date）、source（text，取值同 source_primary、
// source_secondary）、adj_close（numeric，按最近一次运行时的复权口径），按 (scope, source, trading_day) 唯一；拆合股后整体改写，不追加第二份。
export const PriceReadingSchema = z.object({
  scope: Scope,
  tradingDay: IsoDate,
  closePrimary: DecimalString.nullable(),
  closeSecondary: DecimalString.nullable(),
  sources: z.object({ primary: z.string(), secondary: z.string() }),
  usable: z.boolean(),
  high13w: DecimalString.nullable(),
  ma10w: DecimalString.nullable(),
  ma10m: DecimalString.nullable(),
  breakout: DecimalString.nullable(),
  signals: z.object({ weekly: z.boolean(), monthly: z.boolean() }),
  reason: z.string().nullable(),
  producedBy: z.string(),
});
export type PriceReading = z.infer<typeof PriceReadingSchema>;

/** 最近一条可用的读数；没有、不可用或表还没建都返回"无法判断"。 */
export async function latestReading(db: Queryable, scope: string, onOrBefore?: string): Promise<PriceReading | Unavailable> {
  const present = await db.query<{ present: boolean }>("select to_regclass('price_readings') is not null as present");
  if (!present.rows[0]?.present) return unavailable("price-readings-missing");
  const rows = (
    await db.query<Record<string, unknown>>(
      "select * from price_readings where scope = $1 and ($2::date is null or trading_day <= $2::date) order by trading_day desc limit 1",
      [scope, onOrBefore ?? null],
    )
  ).rows;
  const r = rows[0];
  if (!r) return unavailable("no-reading");
  const parsed = PriceReadingSchema.safeParse({
    scope,
    tradingDay: day(r.trading_day),
    closePrimary: dec(r.close_primary),
    closeSecondary: dec(r.close_secondary),
    sources: { primary: String(r.source_primary ?? ""), secondary: String(r.source_secondary ?? "") },
    usable: r.usable === true,
    high13w: dec(r.high_13w),
    ma10w: dec(r.ma_10w),
    ma10m: dec(r.ma_10m),
    breakout: dec(r.breakout),
    signals: { weekly: r.weekly_signal === true, monthly: r.monthly_signal === true },
    reason: (r.reason as string | null) ?? null,
    producedBy: String(r.produced_by ?? ""),
  });
  if (!parsed.success) return unavailable("reading-shape");
  if (!parsed.data.usable) return unavailable("reading-not-usable");
  return parsed.data;
}
