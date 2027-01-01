import { describe, expect, it } from "vitest";
import type { RuleFact } from "@/lib/contracts/fact";
import { loadRules } from "@/lib/policy/rules";
import { FactBook, periodEnd } from "./facts-book";
import { noticeKey, parseQuarter, quarterLabel, quarterText } from "./quarter";
import { evaluateRedFlags } from "./red-flags";

// 第 3 轮审查 F2–F5 的纯函数回归：规范化季度与 W-04 事件键。PGlite 上经 rules.decide 的回归在 events.test.ts。
const rules = loadRules();
/** W-04 的事件键格式（src/lib/notify/outbox.ts）。 */
const W04 = /^[a-z0-9][a-z0-9:._-]*$/;
const fact = (key: string, value: string | null, accession = "a", period = "2027-Q2", filedAt = "2027-07-12T12:00:00Z", status: RuleFact["status"] = "confirmed"): RuleFact => ({
  scope: "e2e-rules-unit", key, value, unit: null, period, asOf: null, accession, quote: null, method: "code", status, producedBy: "fixture", filedAt, reason: null,
});
const judge = (day: string, facts: RuleFact[]) => evaluateRedFlags(rules, new FactBook(facts, new Date(`${day}T23:00:00Z`), "newest"), day);
const r3 = (day: string, facts: RuleFact[]) => judge(day, facts).flags.filter((f) => f.code === "R3");
/** 7 月里 R1 的到期日已过，一期、二期按已交付，只看 R3。 */
const delivered = [fact("phase1_delivered", "true", "d"), fact("phase2_delivered", "true", "d")];
const breach = (periods: [string, string, string, string]) => [
  fact("rent_full_quarters", "2", "a", periods[0]), fact("operating_cash_flow_usd", "10", "a", periods[1]), fact("deferred_revenue_change_usd", "0", "a", periods[1]),
  fact("interest_expense_usd", "20", "a", periods[2]), fact("other_offering", "true", "a", periods[3]), ...delivered,
];

describe("规范化季度", () => {
  it("三种常见写法（2027-Q2、2027Q2、Q2 2027）和其他认得出的写法都是同一季度；半年、月份、日期、全年不认", () => {
    const same = ["2027-Q2", "2027Q2", "Q2 2027", "q2-2027", "2027 Q2", "FY2027-Q2", "2Q2027", " Q2 FY2027 "];
    expect(same.map((p) => parseQuarter(p))).toEqual(same.map(() => ({ year: 2027, q: 2 })));
    expect(["2027-H1", "2027-06", "2027-06-30", "FY2027", "Q5 2027", "Q2 27", "上季度", ""].map((p) => parseQuarter(p))).toEqual(Array(8).fill(null));
    expect(["Q2 2027", "2027Q2"].map(periodEnd)).toEqual(["2027-06-30", "2027-06-30"]);
    expect(quarterLabel({ year: 2027, q: 2 })).toBe("2027-Q2");
    expect(quarterText({ year: 2027, q: 2 }, ["Q2 2027", "2027-Q2", "Q2 2027"])).toBe(`2027-Q2（披露写作 "Q2 2027"）`);
  });

  it("F2：W-04 事件键合格式、稳定；原来合格式的键不变；正文保留原期间文字", () => {
    expect(noticeKey("rules.unknown", "r3-cash", "2027-Q2")).toBe("rules.unknown:r3-cash:2027-q2");
    expect(noticeKey("rules.red-flag", "R3", "0001899123-27-000061")).toBe("rules.red-flag:r3:0001899123-27-000061");
    const odd = noticeKey("rules.unknown", "r2", "Q2 2027/附件");
    expect(odd).toMatch(W04);
    expect(odd).toBe(noticeKey("rules.unknown", "r2", "Q2 2027/附件"));
    expect(odd).not.toBe(noticeKey("rules.unknown", "r2", "Q2 2027/附件2"));
    const long = noticeKey("rules.unknown", "x".repeat(300));
    expect(long).toMatch(W04);
    expect(long.length).toBeLessThanOrEqual(200);

    // 审查的复现：Q2 2027 写法的起租事实没有现金流，R3 只通知；键合 W-04，正文写原文。
    const r = judge("2027-07-12", [fact("rent_full_quarters", "2", "a", "Q2 2027"), ...delivered]);
    expect(r.notices).toEqual([{ eventKey: "rules.unknown:r3-cash:2027-q2", summary: expect.stringContaining(`"Q2 2027"`) }]);
    for (const n of r.notices) expect(n.eventKey).toMatch(W04);
  });

  it("F3：三种季度写法混着报，按同一季度取数，照样触发 R3，事件编号用规范写法", () => {
    const base = r3("2027-07-12", breach(["2027-Q2", "2027-Q2", "2027-Q2", "2027-Q2"]));
    expect(base).toMatchObject([{ basis: "a", events: ["r3:2027-Q2"] }]);
    for (const mixed of [["2027-Q2", "2027Q2", "Q2 2027", "2027-Q2"], ["Q2 2027", "2027-Q2", "2027Q2", "Q2 2027"], ["2027Q2", "Q2 2027", "2027-Q2", "2027Q2"]] as const) {
      expect(r3("2027-07-12", breach([...mixed]))).toEqual(base.map((f) => ({ ...f, reason: expect.any(String) })));
    }
    // 认不出的期间按缺数：利息期间读不出，只通知缺利息，不触发。
    const unknown = judge("2027-07-12", breach(["2027-Q2", "2027-Q2", "第二季", "2027-Q2"]));
    expect(unknown.flags.filter((f) => f.code === "R3")).toEqual([]);
    expect(unknown.notices.map((n) => n.eventKey)).toEqual(["rules.unknown:r3-interest:2027-q2"]);
  });

  it("F4：同季起租时长从 2 更正为 1（写法不同也算同季），以最新的为准，R3 不再适用", () => {
    const facts = breach(["2027-Q2", "2027-Q2", "2027-Q2", "2027-Q2"]);
    expect(r3("2027-07-12", facts)).toHaveLength(1);
    const corrected = [...facts, fact("rent_full_quarters", "1", "correction", "Q2 2027", "2027-07-13T12:00:00Z")];
    expect(r3("2027-07-13", corrected)).toEqual([]);
    // 之后再更正回 2：以最新的为准，重新适用。
    expect(r3("2027-07-14", [...corrected, fact("rent_full_quarters", "2", "again", "2027Q2", "2027-07-14T12:00:00Z")])).toMatchObject([{ basis: "again" }]);
  });

  it("F5：新季度已披露但现金流待核实，按这一季缺数通知，不回退到旧季度停买；同季数值待核实也不退回同季旧值", () => {
    const facts = breach(["2027-Q2", "2027-Q2", "2027-Q2", "2027-Q2"]);
    const next = [...facts, fact("operating_cash_flow_usd", null, "new", "2027-Q3", "2027-10-20T12:00:00Z", "pending")];
    const r = judge("2027-10-21", next);
    expect(r.flags.filter((f) => f.code === "R3")).toEqual([]);
    expect(r.notices.map((n) => n.eventKey)).toEqual(["rules.unknown:r3-cash:2027-q3"]);
    const pendingSame = [...facts, fact("interest_expense_usd", "25", "fix", "Q2 2027", "2027-07-13T12:00:00Z", "pending")];
    expect(r3("2027-07-13", pendingSame)).toEqual([]);
    expect(judge("2027-07-13", pendingSame).notices.map((n) => n.eventKey)).toEqual(["rules.unknown:r3-interest:2027-q2"]);
  });

  it("R4 单季随市增发按规范化季度编号，写法不同是同一事件", () => {
    const atm = (period: string, accession: string, filedAt: string) => fact("atm_quarter_net_usd", "150000000", accession, period, filedAt);
    const events = (facts: RuleFact[]) => judge("2027-07-14", facts).flags.filter((f) => f.code === "R4").flatMap((f) => f.events);
    expect(events([atm("2027-Q2", "x", "2027-07-12T12:00:00Z"), atm("Q2 2027", "y", "2027-07-13T12:00:00Z")])).toEqual(["atm-quarter:2027-Q2"]);
    expect(judge("2027-07-14", [atm("Q2 2027", "x", "2027-07-12T12:00:00Z"), atm("Q2 2027", "y", "2027-07-13T12:00:00Z")]).flags.filter((f) => f.code === "R4")).toMatchObject([{ basis: "x" }]);
  });
});
