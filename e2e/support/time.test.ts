import { describe, expect, it } from "vitest";
import { easternMinute, nextSessionEnd } from "./time";

describe("页面上的时刻写法", () => {
  it("按美东时间（冬令时、夏令时），写到分钟", () => {
    expect(easternMinute("2027-01-07T21:00:00.000Z")).toBe("2027-01-07 16:00");
    expect(easternMinute("2027-07-07T20:00:00Z")).toBe("2027-07-07 16:00");
    expect(easternMinute(new Date("2027-01-07T05:30:59Z"))).toBe("2027-01-07 00:30");
  });
});

describe("下一个常规时段结束（console:bound 的有效期，地基返修 a5 F21）", () => {
  const at = (iso: string) => nextSessionEnd(new Date(iso)).toISOString();
  it("交易日收盘前提交：当天 16:00 收盘（冬令时 21:00Z、夏令时 20:00Z）", () => {
    expect(at("2027-01-07T15:00:00Z")).toBe("2027-01-07T21:00:00.000Z");
    expect(at("2027-07-07T13:00:00Z")).toBe("2027-07-07T20:00:00.000Z");
  });
  it("收盘之后、或正好收盘那一刻：下一个交易日的收盘", () => {
    expect(at("2027-01-07T21:00:00Z")).toBe("2027-01-08T21:00:00.000Z");
    expect(at("2027-01-07T23:30:00Z")).toBe("2027-01-08T21:00:00.000Z");
  });
  it("周五收盘后跨周末到周一；美东凌晨（UTC 已是第二天）按美东的日子算", () => {
    expect(at("2027-01-08T22:00:00Z")).toBe("2027-01-11T21:00:00.000Z");
    expect(at("2027-01-12T03:00:00Z")).toBe("2027-01-12T21:00:00.000Z");
  });
  it("休市日（2027-01-18 马丁·路德·金纪念日）跳过；半日市（2027-11-26）13:00 收盘", () => {
    expect(at("2027-01-15T22:00:00Z")).toBe("2027-01-19T21:00:00.000Z");
    expect(at("2027-11-26T15:00:00Z")).toBe("2027-11-26T18:00:00.000Z");
    expect(at("2027-11-26T18:30:00Z")).toBe("2027-11-29T21:00:00.000Z");
  });
});
