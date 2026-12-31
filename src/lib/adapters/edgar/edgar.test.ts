import { describe, expect, it } from "vitest";
import { createEdgar } from "./index";
import { parseSubmissions, planDocuments } from "./parse";

// 第四次审查 F15、F16（plan 2.6 第 5 项、4.2、W-16）。
const recent = (cols: Record<string, unknown[]>) => ({ filings: { recent: cols, files: [] } });

describe("提交清单必需的列（F15）", () => {
  it("只有 accessionNumber、没有类型和日期：拒绝整份，不当扫完", () => {
    expect(parseSubmissions(recent({ accessionNumber: ["0000000000-27-000001"] }))).toBeNull();
    expect(parseSubmissions(recent({ accessionNumber: ["0000000000-27-000001"], form: ["6-K"] }))).toBeNull();
    expect(parseSubmissions(recent({ accessionNumber: ["0000000000-27-000001"], filingDate: ["2027-01-05"] }))).toBeNull();
  });
  it("三列都在但某一行写法不对（编号、类型、日期）：拒绝整份", () => {
    const ok = { accessionNumber: ["0000000000-27-000001"], form: ["6-K"], filingDate: ["2027-01-05"] };
    expect(parseSubmissions(recent({ ...ok, accessionNumber: ["27-000001"] }))).toBeNull();
    expect(parseSubmissions(recent({ ...ok, form: [null] }))).toBeNull();
    expect(parseSubmissions(recent({ ...ok, form: [" "] }))).toBeNull();
    expect(parseSubmissions(recent({ ...ok, filingDate: ["Jan 5"] }))).toBeNull();
    expect(parseSubmissions(recent(ok))?.filings).toHaveLength(1);
  });
  it("较早清单（olderFilings）同样要三列齐全", async () => {
    const edgar = createEdgar(async () => ({ status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify({ accessionNumber: ["0000000000-25-000009"] }) }), { real: false });
    expect(await edgar.olderFilings("synthetic-submissions-001.json")).toEqual({ ok: false, reason: "columns-uneven-or-missing" });
  });
});

describe("附件读全（F16）", () => {
  it("后缀表之外的附件（TIFF、xml、没后缀）也算读不了，标没读全", () => {
    for (const name of ["ex99.tif", "ex99.tiff", "R1.xml", "exhibit", "logo.svg"]) {
      expect(planDocuments({ directory: { item: [{ name: "main.htm" }, { name }] } }), name).toMatchObject({ complete: false, unreadable: [name] });
    }
  });
  it("EDGAR 自己生成的目录页和整份提交文本不算附件；目录里有读不出名字的条目：没读全", () => {
    const items = [{ name: "main.htm" }, { name: "0001899123-27-000011-index.htm" }, { name: "0001899123-27-000011-index-headers.html" }, { name: "0001899123-27-000011.txt" }];
    expect(planDocuments({ directory: { item: items } })).toEqual({ read: ["main.htm"], unreadable: [], complete: true });
    expect(planDocuments({ directory: { item: [{ name: "main.htm" }, {}] } }).complete).toBe(false);
  });
  it("正文 HTTP 200 但空：不算读到", async () => {
    for (const text of ["", "  \n"]) {
      const edgar = createEdgar(async () => ({ status: 200, headers: { "content-type": "text/html" }, text }), { real: false });
      expect(await edgar.document("0001899123-27-000011", "x.htm")).toEqual({ ok: false, reason: "empty-body" });
    }
  });
  it("长度和响应头不符：算读取失败（W-16，地基返修收尾）；相符、或有压缩编码时不按它比", async () => {
    const text = "<html><body>exhibit</body></html>";
    const doc = (headers: Record<string, string>) => createEdgar(async () => ({ status: 200, headers: { "content-type": "text/html", ...headers }, text }), { real: false }).document("0001899123-27-000011", "x.htm");
    expect(await doc({ "content-length": String(Buffer.byteLength(text) + 1) })).toEqual({ ok: false, reason: "length-mismatch" });
    expect(await doc({ "content-length": "abc" })).toEqual({ ok: false, reason: "length-mismatch" });
    expect(await doc({ "content-length": String(Buffer.byteLength(text)) })).toMatchObject({ ok: true, value: { bytes: Buffer.byteLength(text) } });
    expect(await doc({ "content-length": "12", "content-encoding": "gzip" })).toMatchObject({ ok: true });
    expect(await doc({})).toMatchObject({ ok: true });
  });
});
