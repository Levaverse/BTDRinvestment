import type { Transport } from "../transport";
import { expectJson, parseFilingColumns, parseSubmissions, planDocuments, secHeaders, type FilingRow, type Submissions } from "./parse";

// EDGAR 适配器（W-16）：提交清单、较早清单、文件目录、文件正文。每秒最多 2 次（http.ts 限速）。
export const BTDR_CIK = "0001899123";

export type FetchResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export type EdgarAdapter = {
  readonly real: boolean;
  submissions(cik?: string): Promise<FetchResult<Submissions>>;
  olderFilings(name: string): Promise<FetchResult<FilingRow[]>>;
  filingIndex(accession: string, cik?: string): Promise<FetchResult<ReturnType<typeof planDocuments>>>;
  document(accession: string, name: string, cik?: string): Promise<FetchResult<{ contentType: string; text: string; bytes: number }>>;
};

export function createEdgar(transport: Transport, opts: { real: boolean; contactEmail?: string }): EdgarAdapter {
  const headers = () => {
    const h = secHeaders(opts.contactEmail);
    if (opts.real && !h) throw new Error("没有配置 SEC_CONTACT_EMAIL：不发 EDGAR 请求");
    return h ?? {};
  };
  const get = (key: string, url: string) => transport({ key, method: "GET", url, headers: headers(), timeoutMs: 15_000 });
  const folder = (accession: string, cik: string) => `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll("-", "")}`;
  return {
    real: opts.real,
    async submissions(cik = BTDR_CIK) {
      const res = expectJson(await get("GET /submissions", `https://data.sec.gov/submissions/CIK${cik}.json`));
      if (!res.ok) return res;
      const parsed = parseSubmissions(res.value);
      return parsed ? { ok: true, value: parsed } : { ok: false, reason: "columns-uneven-or-missing" };
    },
    async olderFilings(name) {
      if (!/^[A-Za-z0-9._-]+\.json$/.test(name)) return { ok: false, reason: "bad-file-name" };
      const res = expectJson(await get(`GET /submissions/${name}`, `https://data.sec.gov/submissions/${name}`));
      if (!res.ok) return res;
      const rows = parseFilingColumns(res.value);
      return rows ? { ok: true, value: rows } : { ok: false, reason: "columns-uneven-or-missing" };
    },
    async filingIndex(accession, cik = BTDR_CIK) {
      const res = expectJson(await get(`GET /index.json:${accession}`, `${folder(accession, cik)}/index.json`));
      return res.ok ? { ok: true, value: planDocuments(res.value) } : res;
    },
    async document(accession, name, cik = BTDR_CIK) {
      if (!/^[A-Za-z0-9._-]+$/.test(name)) return { ok: false, reason: "bad-file-name" };
      const res = await get(`GET /document/${accession}/${name}`, `${folder(accession, cik)}/${name}`);
      if (res.timedOut) return { ok: false, reason: "timeout" };
      if (res.status !== 200) return { ok: false, reason: `http-${res.status}` };
      // HTTP 200 的空正文不算读到（第四次审查 F16）：附件要读全才交取数。
      if (res.text.trim() === "") return { ok: false, reason: "empty-body" };
      if (/Undeclared Automated Tool|Request Rate Threshold Exceeded/i.test(res.text)) return { ok: false, reason: "blocked-page" };
      // 长度不符算读取失败（W-16）：响应头声明了 Content-Length、又没有压缩编码时（fetch 会解压，压缩后的长度对不上原文），
      // 读到的字节数必须等于它；不等就是传输截断或被换了内容，附件不算读全。
      const bytes = Buffer.byteLength(res.text);
      const declared = res.headers["content-length"];
      const encoding = (res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
      if (declared !== undefined && encoding === "identity" && (!/^\d+$/.test(declared.trim()) || Number(declared) !== bytes)) return { ok: false, reason: "length-mismatch" };
      return { ok: true, value: { contentType: res.headers["content-type"] ?? "", text: res.text, bytes } };
    },
  };
}
