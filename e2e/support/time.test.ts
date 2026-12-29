import { describe, expect, it } from "vitest";
import { easternMinute } from "./time";

describe("页面上的时刻写法", () => {
  it("按美东时间（冬令时、夏令时），写到分钟", () => {
    expect(easternMinute("2027-01-07T21:00:00.000Z")).toBe("2027-01-07 16:00");
    expect(easternMinute("2027-07-07T20:00:00Z")).toBe("2027-07-07 16:00");
    expect(easternMinute(new Date("2027-01-07T05:30:59Z"))).toBe("2027-01-07 00:30");
  });
});
