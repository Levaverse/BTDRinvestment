import { z } from "zod";
import { DecimalString, IsoDate, Scope } from "@/lib/contracts/common";

// prices 两张表的行类型（plan 4.1：先在这里手写并用 zod 校验，不改 src/lib/database.types.ts；合入后由地基开类型同步 PR）。
// 列与 db/migrations/*_prices_tables.sql 一致；写入前过这里的校验，形状不对就不写。
export const PRICE_SOURCES = ["tiingo", "alpaca"] as const;
export const PriceSource = z.enum(PRICE_SOURCES);
export type PriceSource = z.infer<typeof PriceSource>;

export const PriceBarRowSchema = z.object({
  scope: Scope,
  produced_by: z.string().min(1),
  trading_day: IsoDate,
  source: PriceSource,
  close: DecimalString.nullable(),
  adj_close: DecimalString,
});
export type PriceBarRow = z.infer<typeof PriceBarRowSchema>;

export const PriceReadingRowSchema = z
  .object({
    scope: Scope,
    produced_by: z.string().min(1),
    trading_day: IsoDate,
    close_primary: DecimalString.nullable(),
    close_secondary: DecimalString.nullable(),
    source_primary: PriceSource,
    source_secondary: PriceSource,
    usable: z.boolean(),
    high_13w: DecimalString.nullable(),
    ma_10w: DecimalString.nullable(),
    ma_10m: DecimalString.nullable(),
    breakout: DecimalString.nullable(),
    weekly_signal: z.boolean(),
    monthly_signal: z.boolean(),
    reason: z.string().min(1).nullable(),
  })
  // 可用的读数两源收盘价都有、没有原因（历史不够的指标为空）；不可用的写明原因、信号一律为假（"无法判断"，不用旧数据顶替）。
  .refine((r) => (r.usable ? r.close_primary !== null && r.close_secondary !== null && r.reason === null : r.reason !== null && !r.weekly_signal && !r.monthly_signal), "读数的可用与原因、信号不一致");
export type PriceReadingRow = z.infer<typeof PriceReadingRowSchema>;
