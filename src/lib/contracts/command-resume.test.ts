import { describe, expect, it } from "vitest";
import { pauseSeenAtOf } from "./command";

// 恢复指令的 payload.pauseSeenAt（地基返修收尾：a1 "需要别的线配合"第 3 条，第四次审查 F20）。
// 它只用来说明"网页给发起人看过哪一条暂停原因"，所以必须等于当时确有的一条暂停原因的时刻；读不出或对不上都当作没写。
describe("pauseSeenAtOf", () => {
  const reasons = ["2027-01-05T15:00:00.000Z", "2027-01-05T15:30:00.000Z"];
  it("等于某条暂停原因的时刻：按那个时刻算（写法可以不同，比的是时刻）", () => {
    expect(pauseSeenAtOf({ pauseSeenAt: "2027-01-05T15:30:00Z" }, reasons)).toBe(Date.parse("2027-01-05T15:30:00Z"));
    expect(pauseSeenAtOf({ pauseSeenAt: "2027-01-05T10:00:00-05:00" }, reasons)).toBe(Date.parse("2027-01-05T15:00:00Z"));
    expect(pauseSeenAtOf({ pauseSeenAt: "2027-01-05T15:00:00.000Z" }, [new Date("2027-01-05T15:00:00Z")])).toBe(Date.parse("2027-01-05T15:00:00Z"));
  });
  it("没写、不是完整 ISO 时刻、不是真实日历日：当作没写", () => {
    for (const payload of [{}, null, [], "x", { pauseSeenAt: 1767625200000 }, { pauseSeenAt: "2027" }, { pauseSeenAt: "2027-01-05" }, { pauseSeenAt: "2027-01-05T15:00:00" }, { pauseSeenAt: "2027-02-30T15:00:00Z" }])
      expect(pauseSeenAtOf(payload, reasons), JSON.stringify(payload)).toBeNull();
  });
  it("写法对、但不是任何一条暂停原因的时刻（伪造的将来时刻、页面没列过的时刻）：当作没写", () => {
    expect(pauseSeenAtOf({ pauseSeenAt: "2099-01-01T00:00:00Z" }, reasons)).toBeNull();
    expect(pauseSeenAtOf({ pauseSeenAt: "2027-01-05T15:30:01Z" }, reasons)).toBeNull();
    expect(pauseSeenAtOf({ pauseSeenAt: "2027-01-05T15:30:00Z" }, [])).toBeNull();
  });
});
