import { describe, expect, it } from "vitest";
import { MAX_BODY_BYTES, readLimitedText } from "./body";

const post = (body: BodyInit, headers: Record<string, string> = {}) => new Request("https://example.test/api/commands", { method: "POST", body, headers, duplex: "half" } as RequestInit);

describe("提交指令的正文上限（C12 F7）", () => {
  it("上限以内原样读出，包括多字节字符；没有正文读出空串", async () => {
    expect(await readLimitedText(post('{"reason":"结清"}'))).toBe('{"reason":"结清"}');
    expect(await readLimitedText(post("a".repeat(MAX_BODY_BYTES)))).toHaveLength(MAX_BODY_BYTES);
    expect(await readLimitedText(new Request("https://example.test/", { method: "POST" }))).toBe("");
  });

  it("超过上限返回 null；没有 content-length 的流读到上限就停，不读完", async () => {
    expect(await readLimitedText(post("a".repeat(MAX_BODY_BYTES + 1)))).toBeNull();
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 1;
        c.enqueue(new Uint8Array(1024));
      },
    });
    expect(await readLimitedText(post(endless))).toBeNull();
    expect(pulled).toBeLessThan(20);
  });
});
