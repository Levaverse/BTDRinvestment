import { createHash } from "node:crypto";

/**
 * 调试读回（S-82，`readBack`）里不给原文的列：动态码只给长度；披露正文给长度和正文本身（UTF-8）的 SHA-256。
 * 审查 r1 F3（地基修订 r17 之后）：只给长度时，锁定用例 disclosures:dedupe 认不出"存的是不是夹具返回的那一份"，
 * 同长度的占位正文配上抄来的 sha256 字段也能过；读回按库里存的正文算哈希，用例按夹具原文算哈希再比。
 * 动态码不给哈希（6 位数字的哈希一试就出原文）。
 */
const REDACT: Record<string, Record<string, "length" | "digest">> = {
  command_secrets: { code: "length" },
  disclosure_documents: { body: "digest" },
};

export function redactCell(kind: "length" | "digest", value: unknown): string | null {
  if (value === null) return null;
  const s = String(value);
  if (kind === "length") return `[redacted:${s.length}]`;
  return `[redacted:${s.length}:sha256=${createHash("sha256").update(s, "utf8").digest("hex")}]`;
}

/** 就地改写一张表读回的行：按上面的清单把不给原文的列换成长度（和哈希）。 */
export function redactRows(table: string, rows: Array<Record<string, unknown>>): void {
  const cols = REDACT[table];
  if (!cols) return;
  for (const r of rows) for (const [col, kind] of Object.entries(cols)) if (col in r) r[col] = redactCell(kind, r[col]);
}
