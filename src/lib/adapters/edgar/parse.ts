import { DateTime } from "luxon";
import type { HttpResponse } from "../http";
import { parseJson } from "../transport";

// SEC EDGAR 的解析（provider-variants 第 2 节）。纯函数。
export const KNOWN_FORMS = new Set(["6-K", "6-K/A", "20-F", "20-F/A", "424B5", "424B3", "F-3", "F-3/A", "S-8"]);

/** SEC-01：请求头写机构名加管理员邮箱；没配邮箱就不发请求。 */
export function secHeaders(contactEmail: string | undefined): Record<string, string> | null {
  if (!contactEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactEmail)) return null;
  return { "User-Agent": `BTDR discipline monitor ${contactEmail}`, Accept: "application/json, text/html;q=0.9" };
}

/** SEC-02：要的是 JSON 却来了网页，或状态码不是 200，都算读取失败，不解析。 */
export function expectJson(res: HttpResponse): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (res.timedOut) return { ok: false, reason: "timeout" };
  const type = res.headers["content-type"] ?? "";
  if (res.status !== 200) return { ok: false, reason: `http-${res.status}` };
  if (type.includes("text/html") || /^\s*</.test(res.text)) return { ok: false, reason: "html-instead-of-json" };
  const json = parseJson(res.text);
  return json.ok ? { ok: true, value: json.value } : { ok: false, reason: "not-json" };
}

export type FilingRow = { accession: string; form: string; filingDate: string; acceptance: string | null; zone: "utc" | "unknown"; primaryDocument: string | null; knownForm: boolean };
export type Submissions = { filings: FilingRow[]; olderFiles: string[] };

/** SEC-03 到 SEC-06：按列存放的数组；各列长度不一致就拒绝整份；files 不为空不影响；时间只用来排序和展示。 */
export function parseColumns(recent: unknown): FilingRow[] | null {
  const r = (recent ?? {}) as Record<string, unknown>;
  const acc = r.accessionNumber;
  if (!Array.isArray(acc)) return null;
  const columns = Object.entries(r).filter(([, v]) => Array.isArray(v)) as Array<[string, unknown[]]>;
  if (columns.some(([, v]) => v.length !== acc.length)) return null;
  const col = (name: string, i: number) => (Array.isArray(r[name]) ? (r[name] as unknown[])[i] : undefined);
  return acc.map((a, i) => {
    const raw = col("acceptanceDateTime", i);
    const acceptance = typeof raw === "string" ? raw : null;
    const form = String(col("form", i) ?? "");
    return {
      accession: String(a), form, filingDate: String(col("filingDate", i) ?? ""), acceptance, zone: acceptance && /Z$|[+-]\d{2}:?\d{2}$/.test(acceptance) ? "utc" : "unknown",
      primaryDocument: typeof col("primaryDocument", i) === "string" ? (col("primaryDocument", i) as string) : null, knownForm: KNOWN_FORMS.has(form),
    };
  });
}

export function parseSubmissions(body: unknown): Submissions | null {
  const f = (body as { filings?: { recent?: unknown; files?: unknown } })?.filings;
  if (!f) return null;
  const filings = parseColumns(f.recent);
  if (!filings) return null;
  const olderFiles = Array.isArray(f.files) ? f.files.map((x) => String((x as { name?: unknown })?.name ?? "")).filter(Boolean) : [];
  return { filings, olderFiles };
}

/** SEC-06：6-K 与 6-K/A 都读；没见过的类型记下来并提醒，不忽略。 */
export const isDisclosureForm = (form: string) => form === "6-K" || form === "6-K/A" || KNOWN_FORMS.has(form);

/** SEC-07：列目录，读全部 htm 附件；有读不了的附件（pdf、图片）就标"没读全"。 */
export function planDocuments(index: unknown): { read: string[]; unreadable: string[]; complete: boolean } {
  const items = (index as { directory?: { item?: unknown } })?.directory?.item;
  if (!Array.isArray(items)) return { read: [], unreadable: [], complete: false };
  const names = items.map((x) => String((x as { name?: unknown })?.name ?? "")).filter(Boolean);
  const read = names.filter((n) => /\.html?$/i.test(n));
  const unreadable = names.filter((n) => /\.(pdf|jpe?g|png|gif|xlsx?|zip)$/i.test(n));
  return { read, unreadable, complete: read.length > 0 && unreadable.length === 0 };
}

/** SEC-04（CR-007）：一年前股数只认截至目标日、或早于它不超过 31 天的数；晚于目标日的一律不用。 */
export function pickShareCount(candidates: Array<{ asOf: string; shares: number }>, target: string, maxDaysBefore = 31): { asOf: string; shares: number } | null {
  const t = DateTime.fromISO(target, { zone: "utc" });
  const ok = candidates.filter((c) => {
    const d = DateTime.fromISO(c.asOf, { zone: "utc" });
    const diff = t.diff(d, "days").days;
    return diff >= 0 && diff <= maxDaysBefore;
  });
  return ok.sort((a, b) => (a.asOf < b.asOf ? 1 : -1))[0] ?? null;
}
