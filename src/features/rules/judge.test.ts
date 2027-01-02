import { describe, expect, it } from "vitest";
import type { RuleFact } from "@/lib/contracts/fact";
import { loadRules } from "@/lib/policy/rules";
import { type ConditionInput, evaluateTier, passes, scoutSecondWindow } from "./conditions";
import { decisionDay, isDue } from "./decide";
import { cashCoverage, cashExPrepayments, debtService } from "./derived";
import { FactBook, periodEnd } from "./facts-book";
import { latestQuarter, readIn, readLatest } from "./periods";
import { annualPayment, evaluateRedFlags } from "./red-flags";
import { completedWeeks, sellReasons, weekEnd } from "./sell";

const rules = loadRules();
const acc = (n: number) => `0001899123-27-${String(n).padStart(6, "0")}`;
const fact = (key: string, value: string, n: number, filedAt: string | null, over: Partial<RuleFact> = {}): RuleFact => ({
  scope: "e2e-rules-unit", key, value, unit: null, period: "2026-Q4", asOf: null, accession: acc(n), quote: null, method: "code", status: "confirmed", producedBy: "fixture", filedAt, reason: null, ...over,
});
const at = (iso: string) => new Date(iso);
/** 剔除预付款的经营现金流为 value 的一对原始值（递延收入变动 0）。 */
const cash = (value: string, n: number, filedAt: string, over: Partial<RuleFact> = {}) =>
  [fact("operating_cash_flow_usd", value, n, filedAt, over), fact("deferred_revenue_change_usd", "0", n, filedAt, over)];
const flagsOn = (day: string, facts: RuleFact[]) => evaluateRedFlags(rules, new FactBook(facts, at(`${day}T23:59:00Z`), "newest"), day);

describe("事实的取用", () => {
  it("按季度的键先比期间：后来重述旧季度的文件不盖过新季度；事件类的键只比公布时间", () => {
    const book = new FactBook([
      fact("current_ratio", "1.20", 2, "2027-02-10T13:00:00Z"), fact("current_ratio", "0.80", 3, "2027-03-01T13:00:00Z", { period: "2026-Q3" }),
      fact("phase1_delivered", "false", 4, "2027-02-01T13:00:00Z", { period: "2027-Q1" }), fact("phase1_delivered", "true", 5, "2027-02-02T13:00:00Z", { period: "2026-Q4" }),
    ], at("2027-03-02T00:00:00Z"));
    expect(book.latest("current_ratio")?.accession).toBe(acc(2));
    expect(book.latest("phase1_delivered")?.accession).toBe(acc(5));
  });

  it("最新一条待核实就按待核实；作废的、截止后公布的、公布时间不明的不看（红线照看不明的）", () => {
    const facts = [
      fact("phase1_delivered", "true", 1, "2027-01-04T13:00:00Z"), fact("phase1_delivered", "true", 2, "2027-01-05T13:00:00Z", { status: "pending" }),
      fact("phase1_delivered", "false", 3, "2027-01-06T13:00:00Z", { status: "void" }), fact("phase1_delivered", "false", 4, "2027-02-06T13:00:00Z"), fact("phase1_delivered", "false", 5, null),
    ];
    expect(new FactBook(facts, at("2027-01-10T00:00:00Z")).latest("phase1_delivered")?.status).toBe("pending");
    expect(new FactBook(facts, at("2027-01-10T00:00:00Z"), "newest").latest("phase1_delivered")?.accession).toBe(acc(5));
  });

  it("一直成立的那一段从最早那份披露算起，中间断过就从断开之后算", () => {
    const book = new FactBook([
      fact("phase1_delivered", "true", 1, "2027-01-04T13:00:00Z"), fact("phase1_delivered", "false", 2, "2027-01-05T13:00:00Z"),
      fact("phase1_delivered", "true", 3, "2027-01-06T13:00:00Z"), fact("phase1_delivered", "true", 4, "2027-01-07T13:00:00Z"),
    ], at("2027-02-01T00:00:00Z"));
    expect(book.since("phase1_delivered", (f) => f.value === "true")?.accession).toBe(acc(3));
  });

  it("期间写法", () => {
    expect(["2027-Q1", "2026-H2", "FY2026", "2027-02", "2027-02-10", "上季度"].map(periodEnd)).toEqual(["2027-03-31", "2026-12-31", "2026-12-31", "2027-02-28", "2027-02-10", null]);
  });
});

describe("条件的数值边界", () => {
  it("利率 9.5 不满足、流动比率 1 满足、股本 15 满足；读不出的值不当作满足", () => {
    expect([passes("lt:9.5", "9.5"), passes("lt:9.5", "9.49"), passes("gte:1", "1"), passes("lte:15", "15.01"), passes("eq:true", "yes"), passes("lt:9.5", "约 8%"), passes("lt:9.5", null)])
      .toEqual([false, true, true, false, null, null, null]);
  });
  it("第二笔窗口：满 28 天那天休市就从下一个交易日算", () => {
    expect(scoutSecondWindow(rules, "2027-01-05")).toEqual({ from: "2027-02-02", to: "2027-02-16" });
    expect(scoutSecondWindow(rules, "2027-01-18")?.from).toBe("2027-02-16");
  });
});

describe("红线口径", () => {
  it("R1：到期当天不算，第二天起算；之后的披露重复没交付不是新依据；推迟超过 90 天才算", () => {
    expect(flagsOn("2027-03-31", []).flags).toEqual([]);
    const again = [fact("phase1_delivered", "false", 1, "2027-01-04T13:00:00Z"), fact("phase1_delivered", "false", 2, "2027-04-02T13:00:00Z")];
    expect(flagsOn("2027-04-01", again).flags.map((f) => f.basis)).toEqual(["phase1-due-2027-03-31"]);
    expect(flagsOn("2027-04-05", again).flags.map((f) => f.basis)).toEqual(["phase1-due-2027-03-31"]);
    expect(flagsOn("2027-01-05", [fact("phase1_delay_days", "90", 3, "2027-01-04T13:00:00Z")]).flags).toEqual([]);
    expect(flagsOn("2027-01-05", [fact("phase1_delay_days", "91", 3, "2027-01-04T13:00:00Z")]).flags).toMatchObject([{ code: "R1", basis: acc(3) }]);
    expect(flagsOn("2027-11-01", [fact("phase1_delivered", "true", 1, "2027-01-04T13:00:00Z")]).flags.map((f) => f.basis)).toEqual(["phase2-due-2027-06-30", "lc-due-2027-10-31"]);
  });

  it("R2：利率 9.5 触发；还本节奏缺时只通知；年付款按等额本息算", () => {
    const rate = flagsOn("2027-01-05", [fact("financing_effective_rate_pct", "9.5", 1, "2027-01-04T13:00:00Z")]);
    expect(rate.flags).toMatchObject([{ code: "R2", basis: acc(1) }]);
    expect(rate.notices).toHaveLength(1);
    expect(annualPayment("1000000000", "8", 10).toFixed(0)).toBe("149029489");
    const total = (v: string) => flagsOn("2027-01-05", [fact("financing_total_usd", v, 1, "2027-01-04T13:00:00Z"), fact("year10_unpaid_pct", "30", 1, "2027-01-04T13:00:00Z")]);
    expect(total("1400000000")).toEqual({ flags: [], notices: [] });
    expect(total("1410000000").flags).toMatchObject([{ code: "R2" }]);
    expect(flagsOn("2027-01-05", [fact("year10_unpaid_pct", "30.1", 1, "2027-01-04T13:00:00Z")]).flags).toHaveLength(1);
  });

  it("R3：同一季度才比；维护支出没披露只比利息并注明；缺现金流、缺利息只通知", () => {
    const filed = "2027-01-04T13:00:00Z";
    const base = [fact("rent_full_quarters", "2", 1, filed), fact("other_offering", "true", 1, filed)];
    const r = flagsOn("2027-01-05", [...base, ...cash("10", 1, filed), fact("interest_expense_usd", "20", 1, filed)]);
    expect(r.flags).toMatchObject([{ code: "R3", reason: expect.stringContaining("只比利息") }]);
    expect(flagsOn("2027-01-05", base)).toMatchObject({ flags: [], notices: [{ eventKey: expect.stringContaining("r3-cash") }] });
    expect(flagsOn("2027-01-05", [...base, ...cash("10", 1, filed)])).toMatchObject({ flags: [], notices: [{ eventKey: expect.stringContaining("r3-interest") }] });
    const q3 = [fact("rent_full_quarters", "2", 1, filed), fact("other_offering", "true", 1, filed, { period: "2026-Q3" }), ...cash("10", 1, filed), fact("interest_expense_usd", "20", 1, filed)];
    expect(flagsOn("2027-01-05", q3).flags).toEqual([]);
  });

  it("R4：窗口正好 60 个交易日；同一次公告再出现在别的文件里不算新依据；随市增发正好 1 亿不算", () => {
    const one = [fact("offering_announced_on", "2027-01-04", 1, "2027-01-04T13:00:00Z"), fact("offering_announced_on", "2027-01-04", 2, "2027-01-08T13:00:00Z")];
    expect(flagsOn("2027-01-11", one).flags).toMatchObject([{ code: "R4", basis: acc(1) }]);
    expect(flagsOn("2027-03-31", one).flags.map((f) => f.code)).toEqual(["R4"]);
    expect(flagsOn("2027-04-01", one).flags.map((f) => f.code)).toEqual(["R1"]);
    expect(flagsOn("2027-01-05", [fact("atm_quarter_net_usd", "100000000", 1, "2027-01-04T13:00:00Z")]).flags).toEqual([]);
  });
});

describe("第 1 轮审查回归（F2–F4）", () => {
  const tierState = (day: string, facts: RuleFact[], tier: "scout-1" | "scout-2") =>
    evaluateTier({ rules, day, book: new FactBook(facts, at(`${day}T23:00:00Z`)), reading: { status: "unavailable", reason: "x" }, positions: [], flags: [], flagHistory: [] } as unknown as ConditionInput, tier)
      .find((c) => c.key === "no-large-low-offering");

  it("F2：60 个交易日内的已确认增发公告，之后的披露说\"没有\"也盖不过；两笔都按公告日期算，出窗口才恢复", () => {
    const facts = [
      fact("large_low_offering", "false", 1, "2027-01-04T12:00:00Z"),
      fact("offering_announced_on", "2027-01-04", 2, "2027-01-04T13:00:00Z", { period: "2027-Q1" }),
      fact("large_low_offering", "false", 3, "2027-01-06T13:00:00Z", { period: "2027-Q1" }),
    ];
    for (const tier of ["scout-1", "scout-2"] as const) {
      expect(tierState("2027-01-06", facts, tier), tier).toMatchObject({ state: "unmet", basis: expect.stringContaining(acc(2)) });
      expect(tierState("2027-03-31", facts, tier)?.state, tier).toBe("unmet");
      expect(tierState("2027-04-01", facts, tier)?.state, tier).toBe("met");
    }
  });

  it("F2：最近一季随市增发净筹超过 1 亿也不满足，正好 1 亿不算；增发公告待核实时按待核实", () => {
    const no = fact("large_low_offering", "false", 1, "2027-01-04T13:00:00Z");
    expect(tierState("2027-01-06", [no, fact("atm_quarter_net_usd", "100000001", 2, "2027-01-05T13:00:00Z")], "scout-1")).toMatchObject({ state: "unmet", basis: expect.stringContaining(acc(2)) });
    expect(tierState("2027-01-06", [no, fact("atm_quarter_net_usd", "100000000", 2, "2027-01-05T13:00:00Z")], "scout-1")?.state).toBe("met");
    expect(tierState("2027-01-06", [no, fact("offering_announced_on", "2027-01-05", 2, "2027-01-05T13:00:00Z", { status: "pending" })], "scout-1")?.state).toBe("pending");
  });

  it("F3：每次扩额有自己的依据；同一次扩额（事件日期相同）的重述只算最早那份", () => {
    const yes = (n: number, filed: string, asOf: string | null = null) => fact("atm_new_or_expanded", "true", n, filed, { period: "2027-Q1", asOf });
    const r4 = (facts: RuleFact[], day: string) => flagsOn(day, facts).flags.filter((f) => f.code === "R4").map((f) => f.basis);
    expect(r4([yes(1, "2027-01-05T12:00:00Z"), yes(2, "2027-02-01T12:00:00Z")], "2027-02-02")).toEqual([acc(1), acc(2)]);
    expect(r4([yes(1, "2027-01-05T12:00:00Z", "2027-01-05"), yes(2, "2027-02-01T12:00:00Z", "2027-01-05")], "2027-02-02")).toEqual([acc(1)]);
    // 第 2 轮改口径（F4）：没写日期的"否"不指向哪次扩额，不再让之前的扩额作废。
    expect(r4([yes(1, "2027-01-05T12:00:00Z"), fact("atm_new_or_expanded", "false", 2, "2027-01-20T12:00:00Z"), yes(3, "2027-02-01T12:00:00Z")], "2027-02-02")).toEqual([acc(1), acc(3)]);
  });

  it("F4：起租刚满两季时不拿起租前的旧季度比，只通知缺这一季的现金流；同一季度齐了才比", () => {
    const old = { period: "2026-Q4" };
    const rent = fact("rent_full_quarters", "2", 1, "2027-07-10T12:00:00Z", { period: "2027-Q2" });
    const before = [rent, ...cash("10", 2, "2027-01-05T12:00:00Z", old), fact("interest_expense_usd", "20", 2, "2027-01-05T12:00:00Z", old), fact("other_offering", "true", 2, "2027-01-05T12:00:00Z", old)];
    // 7 月里 R1 的到期日已过，这里只看 R3。
    const r3 = (facts: RuleFact[]) => flagsOn("2027-07-12", facts).flags.filter((f) => f.code === "R3");
    expect(r3(before)).toEqual([]);
    expect(flagsOn("2027-07-12", before).notices).toMatchObject([{ eventKey: expect.stringContaining("r3-cash") }]);
    const q2 = { period: "2027-Q2" };
    const same = [...before, ...cash("10", 3, "2027-07-10T12:00:00Z", q2), fact("interest_expense_usd", "20", 3, "2027-07-10T12:00:00Z", q2)];
    expect(r3(same)).toEqual([]);
    expect(r3([...same, fact("other_offering", "true", 3, "2027-07-10T12:00:00Z", q2)])).toMatchObject([{ code: "R3", basis: acc(3) }]);
  });
});

describe("第 2 轮审查回归（事件身份）", () => {
  const q2 = { period: "2027-Q2" };
  const r3Base = [
    fact("rent_full_quarters", "2", 1, "2027-07-12T12:00:00Z", q2), ...cash("10", 1, "2027-07-12T12:00:00Z", q2),
    fact("interest_expense_usd", "5", 1, "2027-07-12T12:00:00Z", q2), fact("other_offering", "true", 1, "2027-07-12T12:00:00Z", q2),
  ];
  const r3 = (day: string, facts: RuleFact[]) => flagsOn(day, facts).flags.filter((f) => f.code === "R3");

  it("F2：更正让 R3 消失后再次成立，依据换成再次成立的那份披露；同一季度的同值重述、仍越线的改数不换依据", () => {
    const history = [
      ...r3Base, fact("interest_expense_usd", "20", 2, "2027-07-13T12:00:00Z", q2), fact("interest_expense_usd", "5", 3, "2027-07-14T12:00:00Z", q2),
      fact("interest_expense_usd", "25", 4, "2027-07-15T12:00:00Z", q2),
    ];
    expect(r3("2027-07-13", history)).toMatchObject([{ basis: acc(2), events: ["r3:2027-Q2"] }]);
    expect(r3("2027-07-14", history)).toEqual([]);
    expect(r3("2027-07-15", history)).toMatchObject([{ basis: acc(4) }]);
    const restated = [...history.slice(0, 6), fact("interest_expense_usd", "20", 5, "2027-07-16T12:00:00Z", q2), fact("interest_expense_usd", "30", 6, "2027-07-17T12:00:00Z", q2)];
    expect(r3("2027-07-17", restated)).toMatchObject([{ basis: acc(2) }]);
  });

  it("F3：新季度报了经营现金流但缺递延收入变动，不退回上一季，只通知；两样都有时按差额算", () => {
    const q3 = { period: "2027-Q3" };
    const breach = [...r3Base.slice(0, 3), fact("interest_expense_usd", "20", 1, "2027-07-12T12:00:00Z", q2), r3Base[4] as RuleFact];
    expect(r3("2027-10-25", breach)).toHaveLength(1);
    const next = [...breach, fact("rent_full_quarters", "3", 2, "2027-10-20T12:00:00Z", q3), fact("operating_cash_flow_usd", "15", 2, "2027-10-20T12:00:00Z", q3)];
    const r = flagsOn("2027-10-25", next);
    expect(r.flags.filter((f) => f.code === "R3")).toEqual([]);
    expect(r.notices).toMatchObject([{ eventKey: "rules.unknown:r3-cash:2027-q3" }]);
    const full = [...next, fact("deferred_revenue_change_usd", "10", 3, "2027-10-21T12:00:00Z", q3), fact("interest_expense_usd", "20", 3, "2027-10-21T12:00:00Z", q3), fact("other_offering", "true", 3, "2027-10-21T12:00:00Z", q3)];
    expect(r3("2027-10-25", full)).toMatchObject([{ basis: acc(3), events: ["r3:2027-Q3"], reason: expect.stringContaining("现金流 5 ") }]);
    // 同季数据早就齐了、起租季数后来才报满两季：让这一季开始适用的是起租那份披露。
    const rentLast = [...breach.slice(1), fact("rent_full_quarters", "2", 9, "2027-07-20T12:00:00Z", q2)];
    expect(r3("2027-07-21", rentLast)).toMatchObject([{ basis: acc(9) }]);
  });

  it("F4：同一次扩额的两次重述之间夹着没写日期的\"否\"，仍是同一事件、同一依据；写了同一日期的\"否\"是更正，之后再说\"是\"才是新的一段", () => {
    const e = (v: string, n: number, filed: string, asOf: string | null) => fact("atm_new_or_expanded", v, n, filed, { period: "2027-Q1", asOf });
    const r4 = (day: string, facts: RuleFact[]) => flagsOn(day, facts).flags.filter((f) => f.code === "R4").map((f) => f.basis);
    const restated = [e("true", 1, "2027-01-05T12:00:00Z", "2027-01-05"), e("false", 2, "2027-02-05T12:00:00Z", null), e("true", 3, "2027-03-05T12:00:00Z", "2027-01-05")];
    expect(r4("2027-03-08", restated)).toEqual([acc(1)]);
    const corrected = [e("true", 1, "2027-01-05T12:00:00Z", "2027-01-05"), e("false", 2, "2027-02-05T12:00:00Z", "2027-01-05")];
    expect(r4("2027-02-08", corrected)).toEqual([]);
    expect(r4("2027-03-08", [...corrected, e("true", 3, "2027-03-05T12:00:00Z", "2027-01-05")])).toEqual([acc(3)]);
    // "新"按 60 个交易日的回看窗口算，从这一段成立的那份披露公布那天起。
    expect(r4("2027-04-01", restated)).toEqual([acc(1)]);
    expect(r4("2027-04-02", restated)).toEqual([]);
  });

  it("F5：第一笔成交以来确认过条款撤回，之后一条\"未再更改\"盖不过；成交之前的撤回、被同一事件更正否掉的不挡", () => {
    const terms = (facts: RuleFact[], day = "2027-02-09") =>
      evaluateTier({ rules, day, book: new FactBook(facts, at(`${day}T23:00:00Z`)), reading: { status: "unavailable", reason: "x" }, positions: [{ tier: "scout-1", shares: "1", boughtOn: "2027-01-11", lastBoughtOn: "2027-01-11" }], flags: [], flagHistory: [] } as unknown as ConditionInput, "scout-2")
        .find((c) => c.key === "terms-unchanged");
    const t = (v: string, n: number, filed: string, asOf: string | null = null) => fact("financing_terms_changed", v, n, filed, { asOf });
    expect(terms([t("true", 1, "2027-01-20T13:00:00Z"), t("false", 2, "2027-02-08T13:00:00Z")])).toMatchObject({ state: "unmet", basis: expect.stringContaining(acc(1)) });
    expect(terms([t("true", 1, "2027-01-08T13:00:00Z"), t("false", 2, "2027-02-08T13:00:00Z")])?.state).toBe("met");
    expect(terms([t("true", 1, "2027-01-20T13:00:00Z", "2027-01-20"), t("false", 2, "2027-02-08T13:00:00Z", "2027-01-20")])?.state).toBe("met");
    // 最新一条待核实时照旧按待核实。
    expect(terms([t("true", 1, "2027-01-20T13:00:00Z"), { ...t("false", 2, "2027-02-08T13:00:00Z"), status: "pending" }])?.state).toBe("pending");
  });
});

describe("第 6 轮审查回归（F1：R3 的输入一律按同季最新更正的原始值重算）", () => {
  const filed = "2027-01-05T13:00:00Z";
  const fixed = "2027-01-06T13:00:00Z";
  // 剔除预付款的经营现金流直接披露为 30，和经营现金流 30 减递延收入变动 0 一致；30 ≥ 利息 20 + 维护支出 5，不触发。
  const base = [
    fact("rent_full_quarters", "2", 1, filed), fact("operating_cash_ex_prepayments_usd", "30", 1, filed), fact("operating_cash_flow_usd", "30", 1, filed),
    fact("deferred_revenue_change_usd", "0", 1, filed), fact("interest_expense_usd", "20", 1, filed), fact("maintenance_capex_usd", "5", 1, filed), fact("other_offering", "true", 1, filed),
  ];
  const judge = (extra: RuleFact[]) => flagsOn("2027-01-06", [...base, ...extra]);
  const r3 = (extra: RuleFact[]) => judge(extra).flags.filter((f) => f.code === "R3");

  it("更正之前不触发", () => {
    expect(judge([])).toEqual({ flags: [], notices: [] });
  });

  it("递延收入变动单独更正：不沿用旧的直接值，用 30 − 10 = 20 重算，触发，依据是更正那份并写进原因", () => {
    expect(r3([fact("deferred_revenue_change_usd", "10", 2, fixed)])).toMatchObject([
      { basis: acc(2), events: ["r3:2026-Q4"], reason: expect.stringMatching(/现金流 20 .*同季更正按最新值：递延收入变动 10（0001899123-27-000002）/) },
    ]);
  });

  it("利息单独更正：按新值 26 比，30 < 26 + 5，触发", () => {
    expect(r3([fact("interest_expense_usd", "26", 2, fixed)])).toMatchObject([{ basis: acc(2), reason: expect.stringContaining("利息 26（0001899123-27-000002）") }]);
  });

  it("维护支出单独更正：按新值 11 比，30 < 20 + 11，触发；更正回 5 又不触发", () => {
    expect(r3([fact("maintenance_capex_usd", "11", 2, fixed)])).toMatchObject([{ basis: acc(2), reason: expect.stringContaining("维护支出 11") }]);
    expect(r3([fact("maintenance_capex_usd", "11", 2, fixed), fact("maintenance_capex_usd", "5", 3, "2027-01-06T14:00:00Z")])).toEqual([]);
  });

  it("原始值更正后不足（待核实）：按缺数通知，不退回旧的直接值，也不退回同季更早的确认值", () => {
    expect(judge([fact("operating_cash_flow_usd", "", 2, fixed, { status: "pending", value: null })])).toMatchObject({ flags: [], notices: [{ eventKey: "rules.unknown:r3-cash:2026-q4" }] });
    expect(judge([fact("maintenance_capex_usd", "11", 2, fixed, { status: "pending" })])).toMatchObject({ flags: [], notices: [{ eventKey: "rules.unknown:r3-maintenance:2026-q4" }] });
  });

  it("第 7 轮 F1 起：原始值都已确认就按原始值算，直接披露的剔除值再新也不用（30 − 10 = 20 < 25，触发）", () => {
    expect(r3([fact("deferred_revenue_change_usd", "10", 2, fixed), fact("operating_cash_ex_prepayments_usd", "30", 3, "2027-01-06T14:00:00Z")])).toMatchObject([
      { basis: acc(2), reason: expect.stringContaining("现金流 20 ") },
    ]);
  });
});

describe("日期", () => {
  it("决策日与排程：20:30 起是当天；查新披露的四个时刻只判断红线；周末不跑", () => {
    expect(decisionDay(at("2027-01-06T01:30:00Z"))).toBe("2027-01-05");
    expect(decisionDay(at("2027-01-06T01:29:00Z"))).toBe("2027-01-04");
    expect(["2027-01-05T13:00:00Z", "2027-01-05T13:05:00Z", "2027-01-06T01:30:00Z", "2027-01-06T02:10:00Z", "2027-01-10T01:30:00Z"].map((t) => isDue(at(t)))).toEqual([true, false, true, true, false]);
  });
  it("周收盘日：周五休市取周四；只算买入以来走完的周", () => {
    expect(weekEnd("2027-03-24")).toEqual({ end: "2027-03-25" });
    expect(completedWeeks("2027-01-05", "2027-01-21")).toEqual(["2027-01-15", "2027-01-08"]);
    expect(completedWeeks("2027-01-08", "2027-01-08")).toEqual(["2027-01-08"]);
  });
});

describe("第 7 轮审查回归（F1：派生量在 rules 里按同季最新确认的原始值算）", () => {
  const filed = "2027-01-05T13:00:00Z";
  // 同一份披露：起租满两季、经营现金流 30、递延收入变动 20、利息 25、有其他增发；剔除预付款的经营现金流（派生事实）待核实。
  const disclosure = (over: Record<string, string | null> = {}) =>
    Object.entries({ rent_full_quarters: "2", operating_cash_flow_usd: "30", deferred_revenue_change_usd: "20", interest_expense_usd: "25", other_offering: "true", operating_cash_ex_prepayments_usd: null, ...over })
      .map(([key, value]) => fact(key, value ?? "", 1, filed, value === null ? { value: null, status: "pending" } : {}));
  const judge = (facts: RuleFact[]) => evaluateRedFlags(rules, new FactBook(facts, at("2027-01-06T01:30:00Z")), "2027-01-05");

  it("同一披露的原始值都已确认、派生事实待核实：R3 仍按原始值 30 − 20 = 10 < 25 成立", () => {
    expect(judge(disclosure()).flags.filter((f) => f.code === "R3")).toMatchObject([{ basis: acc(1), events: ["r3:2026-Q4"], reason: expect.stringContaining("现金流 10 ") }]);
  });

  it("派生事实已确认但和原始值对不上：照原始值算，不用派生事实", () => {
    expect(judge(disclosure({ operating_cash_ex_prepayments_usd: "100" })).flags.filter((f) => f.code === "R3")).toMatchObject([{ reason: expect.stringContaining("现金流 10 ") }]);
    expect(judge(disclosure({ operating_cash_ex_prepayments_usd: "1", deferred_revenue_change_usd: "0" })).flags.filter((f) => f.code === "R3")).toEqual([]);
  });

  it("原始值待核实：按待核实通知，不退回已确认的派生事实；原始值缺一项：按缺数通知", () => {
    const pending = judge(disclosure({ operating_cash_flow_usd: null, operating_cash_ex_prepayments_usd: "10" }));
    expect(pending.flags.filter((f) => f.code === "R3")).toEqual([]);
    expect(pending.notices).toMatchObject([{ eventKey: "rules.unknown:r3-cash:2026-q4", summary: expect.stringContaining("待核实") }]);
    const partial = judge(disclosure({ operating_cash_ex_prepayments_usd: "10" }).filter((f) => f.key !== "deferred_revenue_change_usd"));
    expect(partial.flags.filter((f) => f.code === "R3")).toEqual([]);
    expect(partial.notices).toMatchObject([{ eventKey: "rules.unknown:r3-cash:2026-q4", summary: expect.stringContaining("缺") }]);
  });

  it("这一季一项原始值都没披露、只有直接披露的剔除值：按缺数通知，不触发（plan 2.4 R3）", () => {
    const direct = disclosure({ operating_cash_ex_prepayments_usd: "10" }).filter((f) => !["operating_cash_flow_usd", "deferred_revenue_change_usd"].includes(f.key));
    expect(judge(direct).flags.filter((f) => f.code === "R3")).toEqual([]);
    expect(judge(direct).notices).toMatchObject([{ eventKey: "rules.unknown:r3-cash:2026-q4", summary: expect.stringContaining("缺") }]);
  });

  it("derived.ts：现金覆盖、利息加维护支出在一处算；维护支出没披露只算利息，披露了但待核实算不出", () => {
    const q = { year: 2026, q: 4 } as const;
    const book = (facts: RuleFact[]) => new FactBook(facts, at("2027-01-06T01:30:00Z"));
    const base = disclosure();
    const cover = cashCoverage(book(base), q);
    expect(cover).toMatchObject({ ok: true, value: { short: true, maintenance: null } });
    expect(cover.ok && [cover.value.cash.toFixed(), cover.value.total.toFixed()]).toEqual(["10", "25"]);
    const withMaint = [...base, fact("maintenance_capex_usd", "5", 1, filed)];
    const d = debtService(book(withMaint), q);
    expect(d.ok && d.value.total.toFixed()).toBe("30");
    expect(debtService(book([...base, fact("maintenance_capex_usd", "5", 1, filed, { status: "pending" })]), q)).toMatchObject({ ok: false, need: { what: "r3-maintenance", state: "pending" } });
    const c = cashExPrepayments(book(base), q);
    expect(c.ok && c.value.toFixed()).toBe("10");
  });
});

describe("第 7 轮审查回归（F2：先定最新适用季度，再按这一季最新披露区分待核实和明确不满足）", () => {
  const unavailable = { status: "unavailable", reason: "x" } as const;
  const tier = (facts: RuleFact[], t: "scout-1" | "upgrade", key: string, day = "2027-01-05") =>
    evaluateTier({ rules, day, book: new FactBook(facts, at("2027-01-06T01:30:00Z")), reading: unavailable, positions: [], flags: [], flagHistory: [] } as unknown as ConditionInput, t).find((c) => c.key === key);
  const q3 = { period: "2026-Q3" };
  const atmQ3 = fact("atm_quarter_net_usd", "150000000", 1, "2027-01-04T13:00:00Z", q3);
  const noFlag = fact("large_low_offering", "false", 1, "2027-01-04T13:00:00Z", q3);

  it("先锋仓：最近一季净筹待核实，不拿上一季的超额值判明确不满足，按待核实", () => {
    const q4Pending = fact("atm_quarter_net_usd", "", 2, "2027-01-05T13:00:00Z", { value: null, status: "pending" });
    expect(tier([noFlag, atmQ3, q4Pending], "scout-1", "no-large-low-offering")?.state).toBe("pending");
    // 最近一季确认不超额：上一季超额不算；最近一季确认超额：明确不满足。
    expect(tier([noFlag, atmQ3, fact("atm_quarter_net_usd", "50000000", 2, "2027-01-05T13:00:00Z")], "scout-1", "no-large-low-offering")?.state).toBe("met");
    expect(tier([noFlag, atmQ3, fact("atm_quarter_net_usd", "120000000", 2, "2027-01-05T13:00:00Z")], "scout-1", "no-large-low-offering")).toMatchObject({ state: "unmet", basis: expect.stringContaining(acc(2)) });
    // 后来公布的文件重述旧季度，不盖过新季度。
    expect(tier([noFlag, fact("atm_quarter_net_usd", "50000000", 2, "2027-01-04T13:00:00Z"), fact("atm_quarter_net_usd", "150000000", 3, "2027-01-05T13:00:00Z", q3)], "scout-1", "no-large-low-offering")?.state).toBe("met");
  });

  it("升级仓：新季度待核实，不拿旧季度的低值判明确不满足，也不拿旧季度的达标值判满足", () => {
    const q4Pending = fact("current_ratio", "1.5", 2, "2027-01-05T13:00:00Z", { status: "pending" });
    expect(tier([fact("current_ratio", "0.8", 1, "2027-01-04T13:00:00Z", q3), q4Pending], "upgrade", "current-ratio")?.state).toBe("pending");
    expect(tier([fact("current_ratio", "1.2", 1, "2027-01-04T13:00:00Z", q3), q4Pending], "upgrade", "current-ratio")?.state).toBe("pending");
    // 写法不同也是同一季：Q4 2026 确认 0.9 更正了 2026-Q4 的 1.5。
    expect(tier([q4Pending, fact("current_ratio", "0.9", 3, "2027-01-05T14:00:00Z", { period: "Q4 2026" })], "upgrade", "current-ratio")?.state).toBe("unmet");
  });

  it("R4 单季随市增发：最近一季待核实，不拿上一季的超额值触发", () => {
    const q4Pending = fact("atm_quarter_net_usd", "", 2, "2027-01-05T13:00:00Z", { value: null, status: "pending" });
    const r4 = (facts: RuleFact[]) => evaluateRedFlags(rules, new FactBook(facts, at("2027-01-06T01:30:00Z")), "2027-01-05").flags.filter((f) => f.code === "R4");
    expect(r4([atmQ3])).toMatchObject([{ basis: acc(1) }]);
    expect(r4([atmQ3, q4Pending])).toEqual([]);
  });

  it("periods.ts：最新适用季度按披露定（待核实的也算），期间认不出的不参与", () => {
    const book = new FactBook([atmQ3, fact("atm_quarter_net_usd", "", 2, "2027-01-05T13:00:00Z", { value: null, status: "pending", period: "2026Q4" }), fact("atm_quarter_net_usd", "1", 3, "2027-01-05T14:00:00Z", { period: "FY2026" })], at("2027-01-06T01:30:00Z"));
    expect(latestQuarter(book, ["atm_quarter_net_usd"])).toEqual({ year: 2026, q: 4 });
    expect(readLatest(book, "atm_quarter_net_usd")).toMatchObject({ state: "pending", fact: { accession: acc(2) } });
    expect(readIn(book, "atm_quarter_net_usd", { year: 2026, q: 3 })).toMatchObject({ state: "confirmed", fact: { accession: acc(1) } });
    expect(readIn(book, "atm_quarter_net_usd", { year: 2027, q: 1 })).toMatchObject({ state: "missing", fact: null });
  });
});

describe("第 8 轮审查回归", () => {
  const filed = "2027-01-04T13:00:00Z";
  const book = (facts: RuleFact[]) => new FactBook(facts, at("2027-03-02T01:30:00Z"));
  const closed = { status: "unavailable", reason: "x" } as const;
  const ratio = (value: string, period: string, n: number, on = filed) => fact("current_ratio", value, n, on, { period });
  const current = (facts: RuleFact[]) =>
    evaluateTier({ rules, day: "2027-03-01", book: book(facts), reading: closed, positions: [], flags: [], flagHistory: [] } as unknown as ConditionInput, "upgrade").find((c) => c.key === "current-ratio")?.state;

  it("F1：不同日期的两笔融资各有依据；同一日期的重述仍是一笔，更正到线下就不成立", () => {
    const rate = (value: string, n: number, on: string, asOf: string | null) => fact("financing_effective_rate_pct", value, n, on, { asOf });
    const bases = (facts: RuleFact[]) => flagsOn("2027-01-08", facts).flags.map((f) => f.basis);
    const first = rate("10", 1, "2027-01-04T13:00:00Z", "2027-01-04");
    const second = rate("11", 2, "2027-01-06T13:00:00Z", "2027-01-06");
    expect(bases([first, second])).toEqual([acc(1), acc(2)]);
    expect(bases([first, rate("12", 2, "2027-01-06T13:00:00Z", "2027-01-04")])).toEqual([acc(1)]);
    expect(bases([first, second, rate("9", 3, "2027-01-07T13:00:00Z", "2027-01-06")])).toEqual([acc(1)]);
    // 第 10 轮维护者决定：没写日期、又越线的照抄同一个数，分不清是不是另一笔，算新的一段。
    expect(bases([first, rate("10", 2, "2027-01-06T13:00:00Z", null)])).toEqual([acc(2)]);
  });

  it("F3：季末日期写的流动比率算那一季；认不出是哪一季、又可能更新且不达标的，按无法判断", () => {
    expect(current([ratio("1.2", "2026-Q2", 1), ratio("0.8", "2026-09-30", 2, "2027-01-05T13:00:00Z")])).toBe("unmet");
    expect(current([ratio("0.8", "2026-Q2", 1), ratio("1.2", "2026-09-30", 2)])).toBe("met");
    for (const period of ["2026-11-15", "2026-H2", "截至上季末"]) expect(current([ratio("1.2", "2026-Q3", 1), ratio("0.8", period, 2)]), period).toBe("unknown");
    // 更早的期间、或和最新一季结论一致的，不影响。
    expect(current([ratio("1.2", "2026-Q3", 1), ratio("0.8", "2025", 2)])).toBe("met");
    expect(current([ratio("1.2", "2026-Q3", 1), ratio("1.3", "2026", 2)])).toBe("met");
  });

  it("F4：全年读数不挡住按季度确认的卖出理由", async () => {
    const position = { scope: "e2e-rules-unit", tier: "upgrade", shares: "1", cost: "1", boughtOn: "2026-09-01", lastBoughtOn: "2026-09-01", conditionsAtBuy: ["current-ratio"] };
    const facts = [ratio("0.8", "2026-Q3", 1), ratio("1.2", "2026", 2)];
    const reasons = await sellReasons({ rules, day: "2027-03-01", book: book(facts), flags: [], positions: [position], reading: closed, readingOn: async () => closed } as unknown as Parameters<typeof sellReasons>[0], position as never);
    expect(reasons.map((r) => r.id)).toEqual([`condition:current-ratio:${acc(1)}`]);
  });
});

describe("第 9 轮审查回归（F1：没写日期的两笔越线融资；F2：起租门槛季）", () => {
  const rate = (value: string, n: number, filed: string) => fact("financing_effective_rate_pct", value, n, filed);
  const r2 = (facts: RuleFact[]) => flagsOn("2027-02-10", facts).flags.filter((f) => f.code === "R2").map((f) => f.basis);
  const first = rate("10", 1, "2027-01-05T12:00:00Z");

  it("数字不同、都越线：当作两笔，各自的依据和事件；没写日期的同值重述算新的一段", () => {
    const two = [first, rate("11", 2, "2027-01-20T12:00:00Z")];
    expect(r2(two)).toEqual([acc(1), acc(2)]);
    expect(new Set(flagsOn("2027-02-10", two).flags.flatMap((f) => f.events)).size).toBe(2);
    expect(r2([...two, rate("10", 3, "2027-02-01T12:00:00Z"), rate("11", 4, "2027-02-02T12:00:00Z")])).toEqual([acc(3), acc(4)]);
    expect(r2([...two, rate("12", 3, "2027-02-01T12:00:00Z")])).toEqual([acc(1), acc(2), acc(3)]);
  });

  it("改到线内的按更正归到原来那笔，之后再越线是这笔的新一段", () => {
    const fixed = [first, rate("9", 2, "2027-01-20T12:00:00Z")];
    expect(r2(fixed)).toEqual([]);
    expect(r2([...fixed, rate("11", 3, "2027-02-01T12:00:00Z")])).toEqual([acc(3)]);
  });

  // 7 月发布的二季报确认满两季：流量行记 2027-Q2，起租季数和其他增发按发布日记 2027-Q3。
  const july = "2027-07-12T12:00:00Z";
  const q2 = { period: "2027-Q2" }, q3 = { period: "2027-Q3" };
  const report = (interest: string) => [
    fact("rent_full_quarters", "2", 1, july, q3), ...cash("10", 1, july, q2), fact("interest_expense_usd", interest, 1, july, q2), fact("other_offering", "true", 1, july, { ...q3, asOf: "2027-06-15" }),
  ];
  const r3 = (facts: RuleFact[], day = "2027-07-13") => flagsOn(day, facts).flags.filter((f) => f.code === "R3");

  it("7 月发布的二季报确认满两季：按二季度的现金流、利息、增发判断", () => {
    expect(r3(report("20"))).toMatchObject([{ basis: acc(1), events: ["r3:2027-Q2"] }]);
    expect(r3(report("5"))).toEqual([]);
    const atm = [...report("20").slice(0, -1), fact("atm_quarter_net_usd", "200000000", 1, july, q2)];
    expect(r3(atm)).toMatchObject([{ events: ["r3:2027-Q2"] }]);
    // 写明的季度更早时照写明的；季数更多时按季数往前推。
    const later = [fact("rent_full_quarters", "3", 1, "2027-10-12T12:00:00Z", { period: "2027-Q4" }), ...report("20").slice(1)];
    expect(r3(later, "2027-10-13")).toMatchObject([{ events: ["r3:2027-Q2"] }]);
  });
});

describe("第 10 轮审查回归（F1：利率相同的两笔融资；F2：增发按事件日期归季）", () => {
  const r2 = (facts: RuleFact[]) => flagsOn("2027-02-10", facts).flags.filter((f) => f.code === "R2").map((f) => f.basis);
  const rate = (value: string, n: number, over: Partial<RuleFact> = {}) => fact("financing_effective_rate_pct", value, n, `2027-01-${String(n + 4).padStart(2, "0")}T12:00:00Z`, over);

  it("F1：另一份披露里没写日期、越线的同一利率重新停买；改到线内按更正归到原来那笔，再越线是新一段", () => {
    expect(r2([rate("10", 1)])).toEqual([acc(1)]);
    expect(r2([rate("10", 1), rate("10", 2)])).toEqual([acc(2)]);
    expect(r2([rate("10", 1), rate("10", 2), rate("10", 3)])).toEqual([acc(3)]);
    expect(r2([rate("10", 1), rate("10", 2), rate("9", 3)])).toEqual([]);
    expect(r2([rate("10", 1), rate("10", 2), rate("9", 3), rate("10", 4)])).toEqual([acc(4)]);
    // 换过编号之后来的另一个数单独成一笔，不占回第一笔原来的编号。
    expect(r2([rate("10", 1), rate("10", 2), rate("11", 3)])).toEqual([acc(2), acc(3)]);
  });

  it("F1：写了日期的那笔不被没写日期、数字不同的越线值盖掉", () => {
    expect(r2([rate("10", 1, { asOf: "2027-01-05" }), rate("11", 2)])).toEqual([acc(1), acc(2)]);
  });

  // 二季度现金流不够：利息 20，经营现金流 10。
  const q2 = { period: "2027-Q2" }, q3 = { period: "2027-Q3" };
  const july = "2027-07-12T12:00:00Z", later = "2027-07-13T12:00:00Z";
  const base = [fact("rent_full_quarters", "2", 1, july, q2), ...cash("10", 1, july, q2), fact("interest_expense_usd", "20", 1, july, q2)];
  const offering = (value: string, n: number, over: Partial<RuleFact>, filed = july) => fact("other_offering", value, n, filed, over);
  const judge = (extra: RuleFact[]) => flagsOn("2027-07-14", [...base, ...extra]);
  const r3 = (extra: RuleFact[]) => judge(extra).flags.filter((f) => f.code === "R3").map((f) => f.basis);
  const noticed = (extra: RuleFact[]) => judge(extra).notices.some((n) => n.eventKey === "rules.unknown:r3-offering:2027-q2");

  it("F2：下一季的增发不算到上一季；没写日期、记在下一季的只通知", () => {
    expect(r3([offering("true", 2, { ...q3, asOf: "2027-07-08" })])).toEqual([]);
    expect(noticed([offering("true", 2, { ...q3, asOf: "2027-07-08" })])).toBe(false);
    for (const over of [q3, { ...q3, status: "pending" as const }]) {
      expect(r3([offering("true", 2, over)])).toEqual([]);
      expect(noticed([offering("true", 2, over)])).toBe(true);
    }
    expect(noticed([offering("false", 2, q3)])).toBe(false);
  });

  it("F2：晚发布的二季度增发按日期归季，无关的否定不抹掉它，同一日期的明确更正才撤掉", () => {
    const late = offering("true", 2, { ...q3, asOf: "2027-06-15" });
    expect(r3([late])).toEqual([acc(2)]);
    expect(r3([late, offering("false", 3, q3, later)])).toEqual([acc(2)]);
    expect(r3([late, offering("false", 3, { ...q3, asOf: "2027-08-01" }, later)])).toEqual([acc(2)]);
    expect(r3([late, offering("false", 3, { ...q3, asOf: "2027-06-15" }, later)])).toEqual([]);
    const pending = [late, offering("true", 3, { ...q3, asOf: "2027-06-15", status: "pending" }, later)];
    expect(r3(pending)).toEqual([]);
    expect(noticed(pending)).toBe(true);
  });

  it("F2：本季没写日期的增发照算，没写日期的否定不撤它；同季随市增发单独判断", () => {
    expect(r3([offering("true", 2, q2), offering("false", 3, q2, later)])).toEqual([acc(2)]);
    expect(r3([offering("true", 2, q3), fact("atm_quarter_net_usd", "200000000", 3, july, q2)])).toEqual([acc(3)]);
  });
});
