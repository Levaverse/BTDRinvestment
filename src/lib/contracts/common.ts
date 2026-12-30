import { z } from "zod";

// 板块之间交接的数据（plan 第 5 节）：金额用十进制字符串；时间用 UTC，另存美东交易日；每条都带 scope。
export const Scope = z.string().regex(/^(live|e2e-[a-z0-9][a-z0-9-]{2,90})$/);
export const DecimalString = z.string().regex(/^-?\d+(\.\d+)?$/, "金额写十进制字符串");
export const IsoTime = z.string().datetime({ offset: true });
export const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * 完整的 ISO 时刻（带时区）、而且是真实的日历日，返回毫秒；读不出返回 null。
 * "2099"、"2027-02-30T21:00:00Z"、"2027-02-29T15:00:00Z"（2027 年不是闰年）都读不出——
 * `new Date()` 会把不存在的日子悄悄换成下个月的某一天（地基返修 a3：F16；第 12 轮审查 F1 抽成共用，付款核对、公链与行情的时间解析一起用）。
 */
export function isoInstant(v: unknown): number | null {
  if (typeof v !== "string" || !IsoTime.safeParse(v).success) return null;
  const [y, m, d] = v.slice(0, 10).split("-").map(Number);
  const cal = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 0));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() + 1 !== m || cal.getUTCDate() !== d) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}
export const Uuid = z.string().uuid();
export const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const TxHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
export const PrivyUserId = z.string().regex(/^did:privy:[a-z0-9]{25}$/);

/** 数据库里取出来的值统一成契约的写法：numeric → 十进制字符串；timestamptz → ISO；date → YYYY-MM-DD。 */
export const dec = (v: unknown): string | null => (v === null || v === undefined ? null : typeof v === "number" ? String(v) : String(v));
export function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
export function day(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

/** 读取函数的"不可用"结果：调用方按"不满足、不下单"处理，不当作错误吞掉。 */
export type Unavailable = { status: "unavailable"; reason: string };
export const unavailable = (reason: string): Unavailable => ({ status: "unavailable", reason });

/** 表还没建（例如 price_readings 由 prices 自己的迁移建）时返回 true。 */
export function missingTable(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { code?: unknown }).code === "42P01";
}
