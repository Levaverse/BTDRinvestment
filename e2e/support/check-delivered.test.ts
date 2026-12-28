import { describe, expect, it } from "vitest";
import { checkDelivered } from "./check-delivered";

// E1c 三种反例里与交付核对相关的两种：只翻开关、少一条锁定结果，都要红（plan 3.2）。
const registry = { cases: [{ id: "prices:readings", module: "prices" }, { id: "prices:split", module: "prices" }] };
const spec = (title: string, results: Array<[string, string, string]>) => ({ title, tests: results.map(([projectName, status, last]) => ({ projectName, status, results: [{ status: last }] })) });
const both = (id: string) => spec(`${id} x`, [["desktop", "expected", "passed"], ["mobile", "expected", "passed"]]);

describe("交付核对（check-delivered）", () => {
  it("每个编号两个视口都通过才绿", () => {
    const r = checkDelivered({ report: { suites: [{ specs: [both("prices:readings"), both("prices:split")] }] }, registry, delivered: { prices: true }, sha: "abc" });
    expect(r.code).toBe(0);
  });
  it("只翻开关、用例全跳过：红", () => {
    const skipped = (id: string) => spec(`${id} x`, [["desktop", "skipped", "skipped"], ["mobile", "skipped", "skipped"]]);
    const r = checkDelivered({ report: { suites: [{ specs: [skipped("prices:readings"), skipped("prices:split")] }] }, registry, delivered: { prices: true }, sha: "abc" });
    expect(r.code).toBe(1);
  });
  it("少一条锁定结果（手机没跑）：红", () => {
    const r = checkDelivered({ report: { suites: [{ specs: [both("prices:readings"), spec("prices:split x", [["desktop", "expected", "passed"]])] }] }, registry, delivered: { prices: true }, sha: "abc" });
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain("prices:split@mobile");
  });
  it("重试后才通过也算红", () => {
    const r = checkDelivered({ report: { suites: [{ specs: [both("prices:readings"), spec("prices:split x", [["desktop", "flaky", "passed"], ["mobile", "expected", "passed"]])] }] }, registry, delivered: { prices: true }, sha: "abc" });
    expect(r.code).toBe(1);
  });
  it("开关没打开的板块不核对", () => {
    expect(checkDelivered({ report: { suites: [] }, registry, delivered: { prices: false }, sha: "" }).code).toBe(0);
  });
});
