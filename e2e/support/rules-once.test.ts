import { describe, expect, it } from "vitest";
import { onceADayAgainProblems } from "./rules-once";

// E1b 收尾核对（chk3 G3-b-02 没补好）：rules:once-a-day 第二轮以 skipped 结束时，只看 reason 含当天日期挡不住
// "别的原因、碰巧也写了那一天"的跳过。这里核对跳过确因当天已有决策：reason 是固定格式、details 指向当天那一条决策，
// 而且那条决策在第二轮登记之前就已写入（同一个数据库时钟：job_runs.created_at、decisions.created_at）。
const D = "2027-01-05";
const decision = { id: "00000000-0000-4000-8000-0000000b0201", decision_date: D, produced_by: "rules.decide", created_at: "2027-01-06T01:30:01.000Z" };
const first = { status: "ok", reason: null, details: {}, produced_by: "foundation.run-cycle", finished_at: "2027-01-06T01:30:02.000Z", created_at: "2027-01-06T01:30:00.500Z" };
const skipped = { status: "skipped", reason: `decision-exists:${D}`, details: { decisionId: decision.id }, produced_by: "foundation.run-cycle", finished_at: "2027-01-06T01:30:04.000Z", created_at: "2027-01-06T01:30:03.000Z" };
const check = (again: Record<string, unknown>, decisions: Array<Record<string, unknown>> = [decision], f: Record<string, unknown> = first) =>
  onceADayAgainProblems({ date: D, first: f, again, decisions });

describe("G3-b-02 收尾 onceADayAgainProblems：第二轮的成功语义", () => {
  it("ok、以及确因当天已有决策的 skipped：没有问题", () => {
    expect(check({ ...skipped, status: "ok", reason: null, details: {} })).toEqual([]);
    expect(check(skipped)).toEqual([]);
  });
  it("别的原因碰巧写了那一天的 skipped：不通过", () => {
    for (const reason of [`price-missing ${D}`, `no reading for ${D}; decision-exists:${D}`, `decision-exists:2027-01-06`, `decision-exists:${D} `, null]) {
      expect(check({ ...skipped, reason }), String(reason)).not.toEqual([]);
    }
  });
  it("details 没指向当天那一条决策、或那条决策是第二轮里才写的：不通过", () => {
    expect(check({ ...skipped, details: {} })).not.toEqual([]);
    expect(check({ ...skipped, details: { decisionId: "00000000-0000-4000-8000-0000000b02ff" } })).not.toEqual([]);
    expect(check(skipped, [{ ...decision, created_at: "2027-01-06T01:30:03.500Z" }])).not.toEqual([]);
    expect(check(skipped, [{ ...decision, created_at: "2027-01-06T01:30:00.100Z" }])).not.toEqual([]);
    expect(check(skipped, [{ ...decision, produced_by: "fixture" }])).not.toEqual([]);
    expect(check(skipped, [decision, { ...decision, id: "00000000-0000-4000-8000-0000000b0202" }])).not.toEqual([]);
    expect(check(skipped, [])).not.toEqual([]);
    expect(check({ ...skipped, created_at: "not-a-time" })).not.toEqual([]);
  });
  it("失败、中断、推迟、来源不是 runner、没有结束时刻：不通过", () => {
    for (const status of ["failed", "crashed", "deferred", "pending", "missed"]) expect(check({ ...skipped, status }), status).not.toEqual([]);
    expect(check({ ...skipped, produced_by: "rules.decide" })).not.toEqual([]);
    expect(check({ ...skipped, finished_at: null })).not.toEqual([]);
  });
});
