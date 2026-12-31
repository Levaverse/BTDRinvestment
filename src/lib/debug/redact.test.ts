import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redactCell, redactRows } from "./redact";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe("调试读回不给原文的列（S-82；审查 r1 F3）", () => {
  it("披露正文给长度和正文本身的 SHA-256；同长度的占位正文哈希不同", () => {
    const body = "<html><body><p>Synthetic</p></body></html>";
    expect(redactCell("digest", body)).toBe(`[redacted:${body.length}:sha256=${sha(body)}]`);
    expect(redactCell("digest", "x".repeat(body.length))).not.toBe(redactCell("digest", body));
    expect(redactCell("digest", "")).toBe(`[redacted:0:sha256=${sha("")}]`);
    expect(redactCell("digest", null)).toBeNull();
  });
  it("动态码只给长度，不给哈希", () => {
    expect(redactCell("length", "123456")).toBe("[redacted:6]");
    const rows = [{ code: "123456", command_id: "c1" }];
    redactRows("command_secrets", rows);
    expect(rows).toEqual([{ code: "[redacted:6]", command_id: "c1" }]);
  });
  it("按表改写：disclosure_documents.body 换成长度和哈希，别的列和别的表不动", () => {
    const rows: Array<Record<string, unknown>> = [{ name: "a.htm", body: "abc", sha256: "s" }, { name: "b.htm", body: null }];
    redactRows("disclosure_documents", rows);
    expect(rows).toEqual([{ name: "a.htm", body: `[redacted:3:sha256=${sha("abc")}]`, sha256: "s" }, { name: "b.htm", body: null }]);
    const other = [{ body: "abc" }];
    redactRows("disclosures", other);
    expect(other).toEqual([{ body: "abc" }]);
  });
});
