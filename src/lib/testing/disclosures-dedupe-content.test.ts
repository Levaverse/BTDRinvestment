import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 最终审查 r16 F3：disclosures:dedupe（e2e/acceptance/disclosures.spec.ts）原来只看正文是 [redacted:\d+]、哈希是 64 位十六进制，
// 正文和附件只存空串（调试读回写成 [redacted:0]）、哈希是空串的 SHA-256 也能过，满足不了计划 4.2"正文和附件都保存，有原文哈希"。
// 这里把那条用例的正文在假的 run 上实跑：存了内容的通过；空正文、空串哈希（附件或原文）都失败。不跑浏览器（全量 e2e 只由 CI 跑）。
const SPEC = readFileSync(join(process.cwd(), "e2e/acceptance/disclosures.spec.ts"), "utf8");
const head = SPEC.split("\ntest(")[0]!;
const consts = head.split("\n").filter((l) => /^const [A-Z0-9_]+ = /.test(l)).join("\n");
const body = SPEC.split('test("disclosures:dedupe ')[1]!.split("async ({ run }) => {")[1]!.split("\n});")[0]!;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<void>;
const exec = new AsyncFunction("run", "expect", "createHash", `${consts}\n${body}`);
const A1 = /const A1 = "([^"]+)"/.exec(head)![1]!;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const EMPTY = sha("");
type Row = Record<string, unknown>;
const doc = (name: string, over: Row = {}): Row => ({ accession: A1, name, complete: true, produced_by: "disclosures.scan", sha256: sha(name), body: `[redacted:${name.length * 40}]`, ...over });
const passes = async (filing: Row, docs: Row[]) => {
  const tables: Record<string, Row[]> = {
    disclosures: [{ accession: A1, complete: true, form: "6-K", produced_by: "disclosures.scan", source_hash: sha("index"), ...filing }],
    disclosure_documents: docs,
  };
  try {
    await exec({ scenario: async () => {}, rows: async (t: string) => tables[t] ?? [] }, expect, createHash);
    return true;
  } catch {
    return false;
  }
};
const good = () => [doc("ex99-1.htm"), doc("synthetic6k.htm")];

describe("disclosures:dedupe 不接受空内容（最终审查 r16 F3）", () => {
  it("正文、附件、原文都存了内容的通过", async () => {
    expect(await passes({}, good())).toBe(true);
  });
  it("审查回执的复现：附件正文是空串（[redacted:0]）、哈希是空串的 SHA-256，失败", async () => {
    expect(await passes({}, [doc("ex99-1.htm", { body: "[redacted:0]", sha256: EMPTY }), doc("synthetic6k.htm", { body: "[redacted:0]", sha256: EMPTY })])).toBe(false);
  });
  it("只有正文是空串、或者只有哈希是空串的 SHA-256，也失败", async () => {
    expect(await passes({}, [doc("ex99-1.htm", { body: "[redacted:0]" }), doc("synthetic6k.htm")])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm"), doc("synthetic6k.htm", { sha256: EMPTY })])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm", { body: "[redacted:007]" }), doc("synthetic6k.htm")])).toBe(false);
  });
  it("原文哈希是空串的 SHA-256，失败", async () => {
    expect(await passes({ source_hash: EMPTY }, good())).toBe(false);
  });
  it("原有断言没动：重复记两条、少一个附件、来源不对、哈希不是十六进制都失败", async () => {
    const two = [doc("ex99-1.htm"), doc("synthetic6k.htm")];
    expect(await passes({ produced_by: "fixture" }, two)).toBe(false);
    expect(await passes({}, [doc("synthetic6k.htm")])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm", { produced_by: "fixture" }), doc("synthetic6k.htm")])).toBe(false);
    expect(await passes({}, [doc("ex99-1.htm", { sha256: "x".repeat(64) }), doc("synthetic6k.htm")])).toBe(false);
  });
});
