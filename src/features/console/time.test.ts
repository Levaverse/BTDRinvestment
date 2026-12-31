import { describe, expect, it } from "vitest";
import { easternMinute, nextSessionEnd } from "./time";

describe("美东时间显示与卖出有效期", () => {
  it("显示到分钟的美东时间", () => {
    expect(easternMinute("2027-01-11T15:00:00Z")).toBe("2027-01-11 10:00");
    expect(easternMinute("2027-07-12T15:00:00Z")).toBe("2027-07-12 11:00");
  });
  it("交易日常规时段内提交：当天 16:00（美东）结束", () => {
    expect(nextSessionEnd(new Date("2027-01-11T15:00:00Z")).toISOString()).toBe("2027-01-11T21:00:00.000Z");
  });
  it("收盘后或周末提交：下一个常规时段结束", () => {
    expect(nextSessionEnd(new Date("2027-01-11T22:00:00Z")).toISOString()).toBe("2027-01-12T21:00:00.000Z");
    expect(nextSessionEnd(new Date("2027-01-09T15:00:00Z")).toISOString()).toBe("2027-01-11T21:00:00.000Z");
  });
});
