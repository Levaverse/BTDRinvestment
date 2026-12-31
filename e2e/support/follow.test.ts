import { describe, expect, it } from "vitest";
import { expectedEta } from "./follow";

// 第二次审查 F12：半日市 13:00 收盘之后不是常规时段。
describe("跟投页的预计时间", () => {
  it("半日市（2026-11-27）收盘后按约 1 小时；收盘前按约 5 分钟", () => {
    expect(expectedEta(30, new Date("2026-11-27T19:00:00Z"))).toContain("约 1 小时");
    expect(expectedEta(30, new Date("2026-11-27T17:00:00Z"))).toContain("约 5 分钟");
  });
  it("普通交易日 15:59 仍是常规时段，16:00 起不是；周末不是", () => {
    expect(expectedEta(30, new Date("2027-01-05T20:59:00Z"))).toContain("约 5 分钟");
    expect(expectedEta(30, new Date("2027-01-05T21:00:00Z"))).toContain("约 1 小时");
    expect(expectedEta(17, new Date("2027-01-09T16:00:00Z"))).toBe("预计约 1 小时内看到你的转账，再约 17 分钟确认到账");
  });
});
