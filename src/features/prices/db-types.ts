import { z } from "zod";
import { DecimalString, IsoDate, Scope } from "@/lib/contracts/common";

// prices 两张表的行类型（plan 4.1：先在这里手写并用 zod 校验，不改 src/lib/database.types.ts；合入后由地基开类型同步 PR）。
// 列与 db/migrations/*_prices_tables.sql 一致；写入前过一遍，形状不对就抛错、不写。
export const PRIMARY_SOURCE = "tiingo";
export const SECONDARY_SOURCE = "alpaca";
export const Source = z.enum([PRIMARY_SOURCE, SECONDARY_SOURCE]);
export type Source = z.infer<typeof Source>;

const Positive = DecimalString.refine((v) => Number(v) > 0, "价格要大于 0");

export const PriceBarRow = z.object({
  scope: Scope,
  produced_by: z.string().min(1),
  trading_day: IsoDate,
  source: Source,
  close: Positive.nullable(),
  adj_close: Positive,
});
export type PriceBarRow = z.infer<typeof PriceBarRow>;

export const PriceReadingRow = z
  .object({
    scope: Scope,
    produced_by: z.string().min(1),
    trading_day: IsoDate,
    close_primary: Positive.nullable(),
    close_secondary: Positive.nullable(),
    source_primary: z.literal(PRIMARY_SOURCE),
    source_secondary: z.literal(SECONDARY_SOURCE),
    usable: z.boolean(),
    high_13w: Positive.nullable(),
    ma_10w: Positive.nullable(),
    ma_10m: Positive.nullable(),
    breakout: Positive.nullable(),
    weekly_signal: z.boolean(),
    monthly_signal: z.boolean(),
    reason: z.string().min(1).max(120).nullable(),
  })
  .superRefine((r, ctx) => {
    // "无法判断"必须写明原因，且不带信号（不用旧数据顶替，plan 4.1 prices:missing）。
    if (!r.usable && !r.reason) ctx.addIssue({ code: "custom", message: "不可用的读数要写原因" });
    if (!r.usable && (r.weekly_signal || r.monthly_signal)) ctx.addIssue({ code: "custom", message: "不可用的读数不带信号" });
    if (r.usable && (r.close_primary === null || r.close_secondary === null)) ctx.addIssue({ code: "custom", message: "可用的读数要有两源收盘价" });
  });
export type PriceReadingRow = z.infer<typeof PriceReadingRow>;
