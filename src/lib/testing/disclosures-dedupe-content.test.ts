import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixtureDocument, sha256Hex } from "../../../e2e/support/fixture-docs";
import { redactCell } from "@/lib/debug/redact";

// 最终审查 r16 F3：disclosures:dedupe（e2e/acceptance/disclosures.spec.ts）原来只看正文是 [redacted:\d+]、哈希是 64 位十六进制，
// 正文和附件只存空串（调试读回写成 [redacted:0]）、哈希是空串的 SHA-256 也能过，满足不了计划 4.2"正文和附件都保存，有原文哈希"。
// 这里把那条用例的正文在假的 run 上实跑：存了内容的通过；空正文、空串哈希（附件或原文）都失败。不跑浏览器（全量 e2e 只由 CI 跑）。
const SPEC = readFileSync(join(process.cwd(), "e2e/acceptance/disclosures.spec.ts"), "utf8");
const head = SPEC.split("\ntest(")[0]!;
const consts = head.split("\n").filter((l) => /^const [A-Z0-9_]+ = /.test(l)).join("\n");
const body = SPEC.split('test("disclosures:dedupe ')[1]!.split("async ({ run }) => {")[1]!.split("\n});")[0]!;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<void>;
const exec = new AsyncFunction("run", "expect", "fixtureDocument", "sha256Hex", `${consts}\n${body}`);
const A1 = /const A1 = "([^"]+)"/.exec(head)![1]!;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const EMPTY = sha("");
type Row = Record<string, unknown>;
// 最终审查 r17 F4：存的必须就是夹具 disclosures-new 返回的那一份，这里的"存对了"按夹具的 rawBody 原样算哈希和长度。
const FIXTURE = JSON.parse(readFileSync(join(process.cwd(), "e2e/fixtures/scenarios/disclosures-new.json"), "utf8")) as {
  mocks: { edgar: Record<string, { rawBody?: string; body?: { filings?: { recent?: { accessionNumber: string[]; primaryDocument: string[] } } } }> };
};
const rawOf = (name: string) => FIXTURE.mocks.edgar[`GET /document/${A1}/${name}`]!.rawBody!;
const recent = FIXTURE.mocks.edgar["GET /submissions"]!.body!.filings!.recent!;
const PRIMARY = recent.primaryDocument[recent.accessionNumber.indexOf(A1)]!;
// 审查 r1 F3：调试读回把正文写成 [redacted:<长度>:sha256=<存下的正文的 SHA-256>]（src/lib/debug/redact.ts）；stored 是假设库里存下的正文。
const readBody = (stored: string) => redactCell("digest", stored);
const doc = (name: string, over: Row = {}): Row => ({ accession: A1, name, complete: true, produced_by: "disclosures.scan", sha256: sha(rawOf(name)), body: readBody(rawOf(name)), ...over });
const filingRow = (over: Row = {}): Row => ({ accession: A1, complete: true, form: "6-K", produced_by: "disclosures.scan", source_hash: sha(rawOf(PRIMARY)), ...over });
/** first 是第一次导入后的披露行（默认和第二次导入后的一样），独立审查 r2 F2 起用例在两次导入之间读回一次。 */
const passes = async (filing: Row, docs: Row[], first?: Row[]) => {
  let imports = 0;
  const tables = (): Record<string, Row[]> => ({
    disclosures: imports < 2 && first ? first : [filingRow(filing)],
    disclosure_documents: docs,
  });
  try {
    await exec({ scenario: async () => void imports++, rows: async (t: string) => tables()[t] ?? [] }, expect, fixtureDocument, sha256Hex);
    return true;
  } catch {
    return false;
  }
};
const good = () => [doc("ex99-1.htm"), doc("synthetic6k.htm")];

describe("disclosures:dedupe 不接受空内容、只认夹具返回的那一份（最终审查 r16 F3、r17 F4）", () => {
  it("正文、附件、原文都存了内容的通过", async () => {
    expect(await passes({}, good())).toBe(true);
  });
  it("审查回执的复现：附件正文是空串（[redacted:0]）、哈希是空串的 SHA-256，失败", async () => {
    expect(await passes({}, [doc("ex99-1.htm", { body: readBody(""), sha256: EMPTY }), doc("synthetic6k.htm", { body: readBody(""), sha256: EMPTY })])).toBe(false);
  });
  it("只有正文是空串、或者只有哈希是空串的 SHA-256，也失败", async () => {
    expect(await passes({}, [doc("ex99-1.htm", { body: readBody("") }), doc("synthetic6k.htm")])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm"), doc("synthetic6k.htm", { sha256: EMPTY })])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm", { body: "[redacted:007]" }), doc("synthetic6k.htm")])).toBe(false);
  });
  it("原文哈希是空串的 SHA-256，失败", async () => {
    expect(await passes({ source_hash: EMPTY }, good())).toBe(false);
  });
  it("最终审查 r17 F4 回执的复现：正文是任意非空占位、哈希是全零占位，失败", async () => {
    const blank = "0".repeat(64);
    expect(await passes({ source_hash: blank }, [doc("ex99-1.htm", { sha256: blank, body: readBody("x") }), doc("synthetic6k.htm", { sha256: blank, body: readBody("x") })])).toBe(false);
  });
  it("最终审查 r17 F4：存的不是夹具返回的那一份都失败（占位哈希、别的内容的哈希、两份对调、正文长度不对）", async () => {
    for (const fake of ["0".repeat(64), "f".repeat(64), sha("synthetic6k.htm"), sha(`${rawOf("ex99-1.htm")}\n`)]) {
      expect(await passes({}, [doc("ex99-1.htm", { sha256: fake }), doc("synthetic6k.htm")]), fake).toBe(false);
    }
    expect(await passes({}, [doc("ex99-1.htm", { sha256: sha(rawOf("synthetic6k.htm")) }), doc("synthetic6k.htm", { sha256: sha(rawOf("ex99-1.htm")) })])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm", { body: readBody(`${rawOf("ex99-1.htm")} `) }), doc("synthetic6k.htm")])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm"), doc("synthetic6k.htm", { body: readBody("x".repeat(1200)) })])).toBe(false);
  });
  it("审查 r2 F2 回执的复现：两份文件和它们的哈希都对、原文哈希是覆盖主文件和附件原文的摘要，通过", async () => {
    const whole = sha(rawOf(PRIMARY) + rawOf("ex99-1.htm"));
    expect(await passes({ source_hash: whole }, good())).toBe(true);
  });
  it("审查 r2 F2：原文哈希不规定按哪份算，任意 64 位小写十六进制都通过（主文件的、附件的、整份的）", async () => {
    for (const h of [sha(rawOf(PRIMARY)), sha(rawOf("ex99-1.htm")), sha(`${rawOf(PRIMARY)}\n${rawOf("ex99-1.htm")}`), sha(rawOf(PRIMARY).toUpperCase())]) {
      expect(await passes({ source_hash: h }, good()), h).toBe(true);
    }
  });
  it("审查 r2 F2：原文哈希不是 64 位小写十六进制、是空串的 SHA-256、没有，都失败", async () => {
    for (const h of [EMPTY, "", null, undefined, "x".repeat(64), sha(rawOf(PRIMARY)).toUpperCase(), sha(rawOf(PRIMARY)).slice(1), `${sha(rawOf(PRIMARY))}0`]) {
      expect(await passes({ source_hash: h }, good()), String(h)).toBe(false);
    }
  });
  it("审查 r2 F2：同一份重复导入时原文哈希变了、第一次导入没存、或存了两份，都失败", async () => {
    expect(await passes({}, good(), [filingRow({ source_hash: sha(rawOf("ex99-1.htm")) })])).toBe(false);
    expect(await passes({}, good(), [])).toBe(false);
    expect(await passes({}, good(), [filingRow(), filingRow()])).toBe(false);
    expect(await passes({}, good(), [filingRow()])).toBe(true);
  });
  it("审查 r1 F3 回执的复现：正文存的是与夹具等长的占位、sha256 字段照抄夹具的哈希、原文哈希也照抄，失败", async () => {
    const same = (name: string) => doc(name, { body: readBody("x".repeat(rawOf(name).length)) });
    expect(await passes({}, [same("ex99-1.htm"), same("synthetic6k.htm")])).toBe(false);
    expect(await passes({}, [same("ex99-1.htm"), doc("synthetic6k.htm")])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm"), same("synthetic6k.htm")])).toBe(false);
    // 回执原样的行：读回只给长度（[redacted:<长度>]，旧写法），认不出存的是什么，失败。
    expect(await passes({}, [doc("ex99-1.htm", { body: `[redacted:${rawOf("ex99-1.htm").length}]` }), doc("synthetic6k.htm", { body: `[redacted:${rawOf("synthetic6k.htm").length}]` })])).toBe(false);
  });
  it("审查 r1 F3：正文内容哈希不对都失败（全零、全 f、两份对调、多一个换行、大小写不同）", async () => {
    for (const name of ["ex99-1.htm", "synthetic6k.htm"]) {
      const len = rawOf(name).length;
      for (const fake of [`[redacted:${len}:sha256=${"0".repeat(64)}]`, `[redacted:${len}:sha256=${"f".repeat(64)}]`, readBody(`${rawOf(name)}\n`), readBody(rawOf(name).toUpperCase())]) {
        const docs = ["ex99-1.htm", "synthetic6k.htm"].map((n) => (n === name ? doc(n, { body: fake }) : doc(n)));
        expect(await passes({}, docs), `${name} ${fake}`).toBe(false);
      }
    }
    expect(await passes({}, [doc("ex99-1.htm", { body: readBody(rawOf("synthetic6k.htm")) }), doc("synthetic6k.htm", { body: readBody(rawOf("ex99-1.htm")) })])).toBe(false);
  });
  it("审查 r1 F3：用例按夹具原文现算的哈希（e2e/support/fixture-docs.ts）和这里按夹具算的一致；夹具里没有的文件抛错", () => {
    for (const name of ["ex99-1.htm", "synthetic6k.htm"]) expect(sha256Hex(fixtureDocument("disclosures-new", A1, name))).toBe(sha(rawOf(name)));
    expect(() => fixtureDocument("disclosures-new", A1, "missing.htm")).toThrow();
  });
  it("最终审查 r17 F4：用例里写的哈希与长度和夹具一致（主文件是 synthetic6k.htm，两份文件 rawBody 原样的 SHA-256 与长度）", () => {
    expect(PRIMARY).toBe("synthetic6k.htm");
    for (const name of ["synthetic6k.htm", "ex99-1.htm"]) {
      expect(body, name).toContain(`["${name}", { sha256: "${sha(rawOf(name))}", length: ${rawOf(name).length} }]`);
    }
  });
  it("原有断言没动：重复记两条、少一个附件、来源不对、哈希不是十六进制都失败", async () => {
    const two = [doc("ex99-1.htm"), doc("synthetic6k.htm")];
    expect(await passes({ produced_by: "fixture" }, two)).toBe(false);
    expect(await passes({}, [doc("synthetic6k.htm")])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm", { produced_by: "fixture" }), doc("synthetic6k.htm")])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm", { sha256: "x".repeat(64) }), doc("synthetic6k.htm")])).toBe(false);
  });
});
