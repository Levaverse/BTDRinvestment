import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseClaudeMessage } from "@/lib/adapters/llm/parse";
import type { JobContext } from "@/lib/runner/types";
import { readWith } from "./calls";
import { reconcile, type Entry, type Source } from "./check";
import { CONFIRM } from "./confirm";
import { derive } from "./derive";
import { MODEL_KEY_LIST, MODEL_KEYS, type ModelKey } from "./keys";
import { parseDocument } from "./text";

// 返修 r2：确认条件的白名单（confirm.ts 的 CONFIRM 表）逐键写成测试。
// 每个键至少一条正例（两家一致、过得了白名单，确认）；审查 r1、r2 列出的每个反例各一条（待核实或作废，都不确认）。数据全是合成的。
type Case = { key: ModelKey; value: string; quote: string; period?: string | null; asOf?: string | null; html?: string; filedOn?: string; dropped?: ModelKey[] };
const entry = (c: Case): Entry => ({ key: c.key, value: c.value, unit: null, period: c.period ?? null, asOf: c.asOf ?? null, quote: c.quote });
const source = (c: Case): Source => ({ doc: parseDocument(c.html ?? `<p>${c.quote}.</p>`), filedOn: c.filedOn ?? "2026-11-20" });
const run = (c: Case) => {
  const f = [entry(c)];
  return reconcile(f, f, source(c), new Set(c.dropped ?? []));
};
const stateOf = (c: Case, key: string = c.key) => run(c).find((d) => d.key === key);

const Q3 = { period: "2026-Q3" };
const AT = { period: "2026-Q3", asOf: "2026-09-30" };
const CASH_FLOW = (line: string) =>
  `<p>${line}.</p><table><caption>Cash flows (US$ in millions) three months ended September 30, 2026</caption><tr><td>Net cash provided by operating activities</td><td>5.95</td></tr><tr><td>Change in deferred revenue</td><td>263.837</td></tr><tr><td>Net cash used in investing activities</td><td>(40.0)</td></tr></table>`;

/** 正例：每个键一条（是非键另给 false 的正例）。 */
const POSITIVE: Case[] = [
  { key: "phase1_delivered", value: "true", quote: "Phase 1 of the Tydal project has been delivered and accepted by the customer on February 1, 2027" },
  { key: "phase1_delivered", value: "false", quote: "Phase 1 of the Tydal project has not been delivered" },
  { key: "phase2_delivered", value: "true", quote: "Phase 2 of the Tydal project was placed into service" },
  { key: "phase1_delay_days", value: "30", quote: "The Tydal project's Phase 1 delivery has been delayed by 30 days" },
  { key: "lc_effective", value: "true", quote: "The letter of credit for the Tydal lease has been issued" },
  { key: "rent_full_quarters", value: "1", quote: "Tydal rent has been recognised for 1 full quarter" },
  { key: "tydal_rent_income_usd", value: "2000000", quote: "Tydal rental income was US$2.00 million for the three months ended September 30, 2026", ...Q3 },
  { key: "tydal_rent_received", value: "true", quote: "Tydal rent for the quarter was received in cash" },
  { key: "tydal_rent_receivable_increase_usd", value: "500000", quote: "The Tydal rent receivable increased by US$0.50 million in the three months ended September 30, 2026", ...Q3 },
  { key: "financing_disclosed_rate_pct", value: "8.20", quote: "The Tydal project financing has an effective interest rate of 8.20%" },
  { key: "financing_coupon_pct", value: "5", quote: "The Tydal financing bears interest at 5.00% per annum, payable semi-annually" },
  { key: "financing_issue_price_pct", value: "99.00", quote: "The Tydal notes were issued at 99.00% of principal" },
  { key: "financing_fees_usd", value: "1000000", quote: "Fees and expenses of the Tydal project financing were US$1.00 million" },
  { key: "financing_principal_usd", value: "100000000", quote: "The Tydal project notes have an aggregate principal amount of US$100.00 million" },
  { key: "financing_net_proceeds_usd", value: "97000000", quote: "Net proceeds of the Tydal project financing were US$97.00 million" },
  { key: "financing_maturity", value: "2032-01-15", quote: "The Tydal project notes will mature on January 15, 2032" },
  { key: "financing_total_usd", value: "150000000", quote: "The Tydal project financing totals US$150.00 million" },
  { key: "year10_unpaid_pct", value: "25", quote: "Under the Tydal loan, 25% of the original principal remains unpaid at the end of year 10" },
  { key: "financing_terms_changed", value: "true", quote: "The Tydal project financing was amended" },
  { key: "financing_terms_changed", value: "false", quote: "The terms of the Tydal project financing remain unchanged" },
  { key: "large_low_offering", value: "true", quote: "The company announced an underwritten public offering of ordinary shares" },
  { key: "large_low_offering", value: "false", quote: "No public offering, convertible notes or at-the-market program expansion was announced" },
  { key: "other_offering", value: "true", quote: "The company announced a private placement of ordinary shares" },
  { key: "other_offering", value: "false", quote: "No offering of securities was announced" },
  { key: "offering_announced_on", value: "2026-11-10", quote: "On November 10, 2026, the company announced an underwritten public offering" },
  { key: "atm_quarter_net_usd", value: "40000000", quote: "During the three months ended September 30, 2026, the company raised net proceeds of US$40.00 million under its at-the-market program", ...Q3 },
  { key: "atm_existing_program_usd", value: "1000000000", quote: "The company has an at-the-market program with an aggregate offering price of up to US$1.0 billion" },
  { key: "atm_new_or_expanded", value: "true", quote: "The company entered into a new at-the-market sales agreement" },
  { key: "atm_new_or_expanded", value: "false", quote: "No new at-the-market program was filed" },
  { key: "current_assets_usd", value: "1200000000", quote: "As of September 30, 2026, total current assets were US$1,200.0 million", ...AT },
  { key: "current_liabilities_usd", value: "1000000000", quote: "As of September 30, 2026, total current liabilities were US$1,000.0 million", ...AT },
  { key: "shares_outstanding", value: "230000000", quote: "As of September 30, 2026, there were 230,000,000 Class A and Class V ordinary shares outstanding", ...AT },
  { key: "unrestricted_cash_usd", value: "300000000", quote: "As of September 30, 2026, cash and cash equivalents were US$300.0 million", ...AT },
  { key: "operating_cash_flow_usd", value: "5950000", quote: "Net cash provided by operating activities for the three months ended September 30, 2026 was US$5.95 million", ...Q3 },
  { key: "operating_cash_flow_usd", value: "5950000", quote: "Net cash provided by operating activities 5.95", ...Q3, html: CASH_FLOW("Cash flow statement") },
  { key: "deferred_revenue_change_usd", value: "263837000", quote: "Change in deferred revenue for the three months ended September 30, 2026 was US$263.837 million", ...Q3, html: CASH_FLOW("Change in deferred revenue for the three months ended September 30, 2026 was US$263.837 million") },
  { key: "capex_usd", value: "7000000", quote: "Purchases of property and equipment for the three months ended September 30, 2026 were (US$7.00 million)", ...Q3 },
  { key: "digital_asset_proceeds_usd", value: "12000000", quote: "Proceeds from the sale of bitcoin for the three months ended September 30, 2026 were US$12.00 million", ...Q3 },
  { key: "interest_expense_usd", value: "3000000", quote: "Interest expense for the three months ended September 30, 2026 was US$3.00 million", ...Q3 },
  { key: "maintenance_capex_usd", value: "1500000", quote: "Maintenance capital expenditure for the three months ended September 30, 2026 was US$1.50 million", ...Q3 },
  { key: "revenue_usd", value: "170000000", quote: "Total revenue for the three months ended September 30, 2026 was US$170.00 million", ...Q3 },
  { key: "gross_profit_usd", value: "-3000000", quote: "Gross loss for the three months ended September 30, 2026 was US$3.00 million", ...Q3 },
  { key: "ai_cloud_gross_profit_usd", value: "4000000", quote: "AI cloud gross profit for the three months ended September 30, 2026 was US$4.00 million", ...Q3 },
];

/** 反例：审查 r1（F1–F5）与 r2（F1–F9）的复现输入原样，外加同一类的近邻写法。reason 是期望的原因代码。 */
const NEGATIVE: Array<Case & { id: string; reason: string; status?: "pending" | "void" }> = [
  { id: "r1-F1 否定", key: "phase1_delivered", value: "true", quote: "Phase 1 of the Tydal project has not been delivered", reason: "negated" },
  { id: "r1-F2 括号负数", key: "operating_cash_flow_usd", value: "5000000", quote: "Operating cash flow was (US$5 million) for three months ended September 30, 2026", ...Q3, reason: "sign-mismatch" },
  { id: "r1-F3 没送读", key: "large_low_offering", value: "false", quote: "No offering was announced", dropped: ["large_low_offering"], reason: "text-too-long" },
  { id: "r1-F4 公司可转债", key: "financing_coupon_pct", value: "5", quote: "Corporate convertible notes bear interest at 5.00% per annum", html: "<p>Corporate convertible notes bear interest at 5.00% per annum. Tydal began operations.</p>", reason: "not-project-financing" },
  { id: "r2-F1 机械完工与另一期验收", key: "phase1_delivered", value: "true", quote: "Tydal Phase 1 reached mechanical completion, and Phase 2 was accepted.", filedOn: "2026-11-21", reason: "phase-mismatch" },
  { id: "r2-F1 近邻：只有机械完工", key: "phase1_delivered", value: "true", quote: "Phase 1 of the Tydal project has been mechanically completed", reason: "not-explicit" },
  { id: "r2-F1 近邻：验收测试", key: "phase1_delivered", value: "true", quote: "Phase 1 of the Tydal project was accepted for testing", reason: "not-explicit" },
  { id: "r2-F2 未定价的公开增发", key: "large_low_offering", value: "false", quote: "We did not set the final price for the public offering announced today.", filedOn: "2026-11-21", reason: "not-denied" },
  { id: "r2-F2 近邻：只否定了可转债", key: "large_low_offering", value: "false", quote: "No convertible notes were issued", reason: "not-denied" },
  { id: "r2-F2 近邻：一边否定一边公告", key: "large_low_offering", value: "false", quote: "No convertible notes were issued, but the company announced a public offering", reason: "contradicted" },
  { id: "r2-F3 随市增发当其他增发", key: "other_offering", value: "true", quote: "The company raised $1 million under its existing at-the-market offering.", filedOn: "2026-11-21", reason: "not-explicit" },
  { id: "r2-F3 近邻：随市增发卖股", key: "other_offering", value: "true", quote: "The company completed the sale of shares under its at-the-market program", reason: "not-explicit" },
  { id: "r2-F4 得州项目利率", key: "financing_disclosed_rate_pct", value: "5", quote: "The Texas project financing effective interest rate is 5%.", filedOn: "2026-11-21", reason: "other-project" },
  { id: "r2-F4 近邻：别处有两笔债", key: "financing_coupon_pct", value: "5", quote: "The notes bear interest at 5.00% per annum", html: "<p>The notes bear interest at 5.00% per annum. We also issued convertible notes. Tydal began operations.</p>", reason: "debt-unclear" },
  { id: "r2-F5 基准加点当票面", key: "financing_coupon_pct", value: "1", quote: "The Tydal financing bears interest at SOFR plus 1%, currently 5%.", filedOn: "2026-11-21", reason: "floating-rate" },
  { id: "r2-F5 近邻：只写了加点（r4 起按基准算，这份没写基准）", key: "financing_coupon_pct", value: "3.50", quote: "The Tydal loan bears interest at SOFR plus 3.50% per annum", reason: "benchmark-missing" },
  { id: "r2-F5 近邻：实际利率当票面", key: "financing_coupon_pct", value: "8.20", quote: "Notes A: the effective interest rate of the notes is 8.20%", reason: "not-stated" },
  {
    id: "r2-F6 只有行名的表格引文", key: "current_assets_usd", value: "1200000000", quote: "Total current assets", ...AT, filedOn: "2026-11-21",
    html: "<table><caption>In millions, September 30, 2026</caption><tr><td>Total current assets</td><td>1,200</td></tr></table>", reason: "value-not-in-quote", status: "void",
  },
  {
    id: "r2-F7 九个月累计当单季", key: "operating_cash_flow_usd", value: "90000000", quote: "Net cash from operating activities 90", ...Q3, filedOn: "2026-11-21",
    html: "<table><caption>In millions, Nine months ended September 30, 2026</caption><tr><td>Net cash from operating activities</td><td>90</td></tr></table>", reason: "not-quarterly",
  },
  {
    id: "r2-F7 近邻：三个月与九个月并列，取了九个月那一列", key: "operating_cash_flow_usd", value: "90000000", quote: "Net cash from operating activities 30 90", ...Q3,
    html: "<table><caption>In millions, Three months ended September 30, 2026 and Nine months ended September 30, 2026</caption><tr><td>Net cash from operating activities</td><td>30</td><td>90</td></tr></table>", reason: "not-quarterly",
  },
  { id: "r2-F7 近邻：正文写九个月", key: "operating_cash_flow_usd", value: "5000000", quote: "Net cash provided by operating activities for the nine months ended September 30, 2026 was US$5.00 million", ...Q3, reason: "not-quarterly" },
  { id: "r2-F8 余额当变动", key: "deferred_revenue_change_usd", value: "200000000", quote: "Deferred revenue balance at September 30, 2026 was $200 million.", ...Q3, filedOn: "2026-11-21", reason: "not-stated" },
  { id: "r2-F8 近邻：说了变动但现金流量表里没有这一行", key: "deferred_revenue_change_usd", value: "263837000", quote: "Change in deferred revenue for the three months ended September 30, 2026 was US$263.837 million", ...Q3, reason: "no-cash-flow-row" },
  { id: "r2-F9 只有 A 类股", key: "shares_outstanding", value: "100000000", quote: "As of September 30, 2026, 100 million Class A ordinary shares were outstanding.", ...AT, reason: "not-total-shares" },

  // 返修 r3：引文截在原文的一句之内，核对的是整句；整句要单义。reason 是整句卡住的那一条。
  { id: "r3-F1 截掉否定语境", key: "phase1_delivered", value: "true", quote: "Tydal Phase 1 was delivered", html: "<p>The statement that Tydal Phase 1 was delivered is incorrect.</p>", reason: "hedged" },
  { id: "r3-F1 近邻：截掉 it is not true that", key: "phase1_delivered", value: "true", quote: "Tydal Phase 1 was delivered", html: "<p>It is not true that Tydal Phase 1 was delivered.</p>", reason: "negated" },
  { id: "r3-F1 二期验收归一期", key: "phase1_delivered", value: "true", quote: "Tydal Phase 2 was accepted and Tydal Phase 1 remains under construction.", reason: "multiple-phases" },
  { id: "r3-F1 近邻：一期的 false 和二期并列", key: "phase1_delivered", value: "false", quote: "Tydal Phase 1 has not been delivered, and Phase 2 was handed over to the customer", reason: "multiple-phases" },
  { id: "r3-F3 只否定私募", key: "large_low_offering", value: "false", quote: "No private offering of securities was announced.", html: "<p>No private offering of securities was announced. We announced a public offering.</p>", reason: "not-denied" },
  { id: "r3-F3 近邻：否定了类别，别处却有公告", key: "large_low_offering", value: "false", quote: "No public offering or convertible notes were announced", html: "<p>No public offering or convertible notes were announced. On November 2, 2026 we announced an underwritten public offering of ordinary shares.</p>", reason: "contradicted" },
  { id: "r3-F3 近邻：别处只在风险提示里提到", key: "large_low_offering", value: "false", quote: "No public offering or convertible notes were announced", html: "<p>No public offering or convertible notes were announced. A future public offering could dilute holders.</p>", reason: "doc-mentions" },
  { id: "r3-F3 近邻：公开发行可转债（一项两类）", key: "large_low_offering", value: "false", quote: "No public offering of convertible notes was announced", reason: "not-denied" },
  { id: "r3-F3 近邻：带金额的否定", key: "other_offering", value: "false", quote: "No offering of more than US$10 million was announced", reason: "not-denied" },
  {
    id: "r3-F4 跨季度日期（引文跨两句）", key: "operating_cash_flow_usd", value: "15000000", ...Q3,
    quote: "For the quarter ended June 30, 2026, operating cash flow was $15 million. For the quarter ended September 30, 2026, revenue was $100 million.", reason: "multi-sentence",
  },
  {
    id: "r3-F4 近邻：只引前一句的数，说成第三季", key: "operating_cash_flow_usd", value: "15000000", ...Q3, quote: "operating cash flow was $15 million",
    html: "<p>For the quarter ended June 30, 2026, operating cash flow was $15 million. For the quarter ended September 30, 2026, revenue was $100 million.</p>", reason: "period-mismatch",
  },
  { id: "r3-F4 近邻：一句里两个季度", key: "operating_cash_flow_usd", value: "15000000", ...Q3, quote: "Operating cash flow was $15 million for the quarter ended September 30, 2026, compared with $9 million for the quarter ended June 30, 2026", reason: "multiple-periods" },
  { id: "r3-F5 两类各自股数当总股本", key: "shares_outstanding", value: "100000000", ...AT, quote: "As of September 30, 2026, Class A and Class V shares outstanding were 100 million and 15 million, respectively.", reason: "respectively" },
  { id: "r3-F5 近邻：两类各写一个数", key: "shares_outstanding", value: "100000000", ...AT, quote: "As of September 30, 2026, Class A shares outstanding were 100 million and Class V shares outstanding were 15 million", reason: "values-in-unit" },
  { id: "r3-F7 开票与押金同句", key: "tydal_rent_received", value: "true", quote: "Tydal rent was invoiced and only a security deposit was received.", reason: "not-explicit" },
  { id: "r3-F7 近邻：收了租金又提押金", key: "tydal_rent_received", value: "true", quote: "Tydal rent was received and the security deposit was invoiced", reason: "mixed-events" },
  { id: "r3 近邻：浮动利率一句两个百分数", key: "financing_coupon_pct", value: "5", quote: "The Tydal financing bears interest at SOFR plus 1%, currently 5%", reason: "values-in-unit" },
  { id: "r3 近邻：一句两笔债", key: "financing_issue_price_pct", value: "90.00", quote: "Tydal Tranche A notes were issued at 90.00% of principal and Tranche B notes at par", reason: "multiple-debts" },
  { id: "r3 近邻：引文跨两个段落", key: "revenue_usd", value: "170000000", ...Q3, quote: "Total revenue for the three months ended September 30, 2026 was US$170.00 million. Gross profit", html: "<p>Total revenue for the three months ended September 30, 2026 was US$170.00 million.</p><p>Gross profit rose.</p>", reason: "multi-sentence" },
  { id: "r3 近邻：同一片段落在两句里", key: "revenue_usd", value: "170000000", ...Q3, quote: "was US$170.00 million", html: "<p>Total revenue for the three months ended September 30, 2026 was US$170.00 million.</p><p>Backlog at September 30, 2026 was US$170.00 million.</p>", reason: "unit-ambiguous" },
  { id: "r3 近邻：表格两列却没有各列日期", key: "current_assets_usd", value: "1200000000", ...AT, quote: "Total current assets\t1,200\t700", html: "<table><caption>US$ in millions, September 30, 2026</caption><tr><td>Total current assets</td><td>1,200</td><td>700</td></tr></table>", reason: "column-unclear" },

  // 返修 r4：F1–F6 的复现输入原样一条，外加近邻写法。F2 的正例、F7 在下面单独的 describe 里。
  { id: "r4-F1 设备送抵工地", key: "phase1_delivered", value: "true", quote: "The equipment for Tydal Phase 1 was delivered to the construction site.", reason: "not-explicit" },
  { id: "r4-F1 近邻：设备已交付", key: "phase1_delivered", value: "true", quote: "The equipment for Tydal Phase 1 has been delivered", reason: "not-the-project" },
  { id: "r4-F1 近邻：材料交付并验收", key: "phase1_delivered", value: "true", quote: "Tydal Phase 1 construction materials were delivered and accepted", reason: "not-the-project" },
  { id: "r4-F1 近邻：起租的是别的东西", key: "phase1_delivered", value: "true", quote: "The equipment lease for Tydal Phase 1 commenced", reason: "not-the-project" },
  { id: "r4-F1 近邻：没交付的是变压器（false）", key: "phase1_delivered", value: "false", quote: "The transformers for Tydal Phase 1 have not been delivered", reason: "not-denied" },
  { id: "r4-F2 实际利率只写加点", key: "financing_disclosed_rate_pct", value: "3", quote: "Tydal project financing has an effective annual interest rate of EURIBOR plus 3%.", reason: "benchmark-missing" },
  {
    id: "r4-F2 近邻：基准是两个月前的", key: "financing_coupon_pct", value: "3", quote: "The Tydal loan bears interest at EURIBOR plus 3%",
    html: "<p>The Tydal loan bears interest at EURIBOR plus 3%.</p><p>On September 15, 2026, EURIBOR was 2.10%.</p>", reason: "benchmark-missing",
  },
  {
    id: "r4-F2 近邻：两句基准对不上", key: "financing_coupon_pct", value: "3", quote: "The Tydal loan bears interest at EURIBOR plus 3%",
    html: "<p>The Tydal loan bears interest at EURIBOR plus 3%.</p><p>On November 18, 2026, EURIBOR was 2.10%.</p><p>On November 19, 2026, EURIBOR was 2.20%.</p>", reason: "benchmark-unclear",
  },
  { id: "r4-F2 近邻：浮动利率没写是哪个基准", key: "financing_coupon_pct", value: "3", quote: "The Tydal loan bears interest at a floating rate plus 3%", reason: "floating-rate" },
  { id: "r4-F2 近邻：实际利率写着浮动", key: "financing_disclosed_rate_pct", value: "5", quote: "The Tydal project financing has a floating effective interest rate of 5%", reason: "floating-rate" },
  {
    id: "r4-F3 表格净流出写成正数", key: "operating_cash_flow_usd", value: "50000000", ...Q3, quote: "Net cash used in operating activities 50",
    html: "<table><caption>Three months ended September 30, 2026 (USD in millions)</caption><tr><td>Net cash used in operating activities</td><td>50</td></tr></table>", reason: "sign-mismatch",
  },
  {
    id: "r4-F3 近邻：流入的行名配括号数", key: "operating_cash_flow_usd", value: "-50000000", ...Q3, quote: "Net cash provided by operating activities (50)",
    html: "<table><caption>Three months ended September 30, 2026 (USD in millions)</caption><tr><td>Net cash provided by operating activities</td><td>(50)</td></tr></table>", reason: "sign-unclear",
  },
  {
    id: "r4-F3 近邻：毛利行配括号数", key: "gross_profit_usd", value: "-3000000", ...Q3, quote: "Gross profit (3)",
    html: "<table><caption>Three months ended September 30, 2026 (USD in millions)</caption><tr><td>Gross profit</td><td>(3)</td></tr></table>", reason: "sign-unclear",
  },
  {
    id: "r4-F4 欧元表当美元", key: "current_assets_usd", value: "120000000", ...AT, quote: "Total current assets 120",
    html: "<table><caption>EUR in millions, September 30, 2026</caption><tr><td>Total current assets</td><td>120</td></tr></table>", reason: "not-usd",
  },
  {
    id: "r4-F4 近邻：表头没写币种", key: "current_assets_usd", value: "120000000", ...AT, quote: "Total current assets 120",
    html: "<table><caption>In millions, September 30, 2026</caption><tr><td>Total current assets</td><td>120</td></tr></table>", reason: "currency-unknown",
  },
  {
    id: "r4-F4 近邻：表头两种币种", key: "current_assets_usd", value: "120000000", ...AT, quote: "Total current assets 120",
    html: "<table><caption>USD and NOK in millions, September 30, 2026</caption><tr><td>Total current assets</td><td>120</td></tr></table>", reason: "currency-unclear",
  },
  { id: "r4-F5 否定句只覆盖 2025", key: "large_low_offering", value: "false", quote: "No offering of securities was announced in 2025.", filedOn: "2026-11-02", reason: "coverage-short" },
  { id: "r4-F5 近邻：只覆盖到上季末", key: "large_low_offering", value: "false", quote: "No public offering or convertible notes were announced during the three months ended September 30, 2026", filedOn: "2026-11-02", reason: "coverage-short" },
  { id: "r4-F5 近邻：其他增发只覆盖本季", key: "other_offering", value: "false", quote: "No offering of securities has been announced since October 1, 2026", filedOn: "2026-11-02", reason: "coverage-short" },
  { id: "r4-F5 近邻：说不清的期间", key: "large_low_offering", value: "false", quote: "No offering of securities was announced in the quarter", reason: "coverage-unknown" },
  { id: "r4-F5 近邻：没交付的状态截至更早", key: "phase1_delivered", value: "false", quote: "As of September 30, 2026, Phase 1 of the Tydal project has not been delivered", reason: "coverage-short" },
  { id: "r4-F6 业务线营收", key: "revenue_usd", value: "100000000", ...Q3, quote: "For the quarter ended September 30, 2026, Bitcoin mining revenues were $100 million.", reason: "not-consolidated" },
  { id: "r4-F6 近邻：来自某业务的营收", key: "revenue_usd", value: "100000000", ...Q3, quote: "Revenue from self-mining for the three months ended September 30, 2026 was US$100.00 million", reason: "not-consolidated" },
  { id: "r4-F6 近邻：调整后毛利", key: "gross_profit_usd", value: "5000000", ...Q3, quote: "Adjusted gross profit for the three months ended September 30, 2026 was US$5.00 million", reason: "not-consolidated" },
  {
    id: "r4-F6 近邻：分部表的合计营收", key: "revenue_usd", value: "100000000", ...Q3, quote: "Total revenue 100",
    html: "<table><caption>Self-mining segment (US$ in millions) three months ended September 30, 2026</caption><tr><td>Total revenue</td><td>100</td></tr></table>", reason: "not-consolidated",
  },
];

describe("确认条件的白名单（返修 r2）", () => {
  it("表覆盖全部模型键，期间口径和 keys.ts 的取法一致", () => {
    expect(Object.keys(CONFIRM).sort()).toEqual([...MODEL_KEY_LIST].sort());
    for (const key of MODEL_KEY_LIST) {
      const span = { flow: "three-months", instant: "as-of", terms: "terms" }[MODEL_KEYS[key].kind];
      expect(CONFIRM[key].span, key).toBe(span);
      expect(CONFIRM[key].form === "bool", key).toBe(MODEL_KEYS[key].unit === "bool");
    }
  });

  it("每个键至少一条正例能确认", () => {
    expect(new Set(POSITIVE.map((c) => c.key))).toEqual(new Set(MODEL_KEY_LIST));
    for (const c of POSITIVE) {
      const d = stateOf(c);
      expect(d, `${c.key} ${c.quote}`).toMatchObject({ status: "confirmed" });
      // 数值按规范化后的写法存（百分数两位小数），比大小不比字面。
      expect(/^-?[\d.]+$/.test(c.value) ? Number(d?.value) : d?.value, c.key).toEqual(/^-?[\d.]+$/.test(c.value) ? Number(c.value) : c.value);
    }
  });

  it.each(NEGATIVE.map((c) => [c.id, c] as const))("反例 %s：不确认", (_, c) => {
    const d = stateOf(c);
    expect(d, c.id).toMatchObject({ status: c.status ?? "pending", reason: c.reason, value: null, quote: null });
  });

  it("r1-F5 普通股私募不升级成大额低价增发；两家都说 true 的也只待核实", () => {
    const quote = "The company announced a private placement of shares";
    const other: Case = { key: "other_offering", value: "true", quote };
    expect(run(other).find((d) => d.key === "large_low_offering")).toBeUndefined();
    expect(stateOf({ key: "large_low_offering", value: "true", quote })).toMatchObject({ status: "pending", reason: "not-explicit" });
    const pub: Case = { key: "other_offering", value: "true", quote: "The company announced an underwritten public offering of ordinary shares" };
    expect(stateOf(pub, "large_low_offering")).toMatchObject({ status: "confirmed", value: "true", method: "code" });
  });

  it("锁定场景的写法照样确认：Notes A 的条款（整份只有这一笔债）、full-chain 的项目融资与没有增发", () => {
    const notes = "<p>Notes A: aggregate principal amount of US$100.00 million.</p><p>Notes A: bear interest at 6.00% per annum, payable semi-annually.</p>";
    expect(stateOf({ key: "financing_coupon_pct", value: "6.00", quote: "Notes A: bear interest at 6.00% per annum, payable semi-annually", html: notes })).toMatchObject({ status: "confirmed" });
    // 同一份里还有 Notes B：说不清是哪一笔。
    expect(stateOf({ key: "financing_coupon_pct", value: "6.00", quote: "Notes A: bear interest at 6.00% per annum, payable semi-annually", html: `${notes}<p>Notes B: bear interest at 7.00% per annum.</p>` })).toMatchObject({ status: "pending", reason: "debt-unclear" });
    const chain = "<p>Phase 1 of the Tydal project has been delivered and accepted by the customer on February 1, 2027.</p><p>The project financing bears an effective interest rate of 8.20% per annum.</p><p>No public offering, convertible notes or at-the-market program expansion was announced.</p>";
    expect(stateOf({ key: "financing_disclosed_rate_pct", value: "8.20", quote: "The project financing bears an effective interest rate of 8.20% per annum", html: chain })).toMatchObject({ status: "confirmed" });
    expect(stateOf({ key: "large_low_offering", value: "false", quote: "No public offering, convertible notes or at-the-market program expansion was announced", html: chain })).toMatchObject({ status: "confirmed", value: "false" });
    // 全文提到别的项目时，只写"项目融资"的说不清是哪个项目。
    expect(stateOf({ key: "financing_disclosed_rate_pct", value: "8.20", quote: "The project financing bears an effective interest rate of 8.20% per annum", html: `${chain}<p>The Rockdale site is operating.</p>` })).toMatchObject({ status: "pending", reason: "debt-unclear" });
  });
});

// 返修 r3 F2：利率、发行价、票面按同一笔债归集。两家都一致地拿 Tranche A 的票面配 Tranche B 的发行价，也不确认、不算利率。
describe("债项归集（返修 r3 F2）", () => {
  const html = [
    "Tydal Tranche A notes bear interest at 8.00% per annum, payable semi-annually.",
    "Tydal Tranche A notes were issued at 90.00% of principal.",
    "Tydal Tranche B notes were issued at 105.00% of principal.",
    "Tydal Tranche A notes will mature on November 20, 2031.",
    "Tydal Tranche B notes will mature on November 20, 2031.",
  ].map((l) => `<p>${l}</p>`).join("");
  const src: Source = { doc: parseDocument(html), filedOn: "2026-11-20" };
  const f = (key: ModelKey, value: string, quote: string): Entry => ({ key, value, unit: null, period: null, asOf: null, quote });
  const coupon = f("financing_coupon_pct", "8.00", "Tydal Tranche A notes bear interest at 8.00% per annum, payable semi-annually");
  const maturity = f("financing_maturity", "2031-11-20", "Tydal Tranche A notes will mature on November 20, 2031");
  const rateOf = (fields: Entry[]) => {
    const drafts = reconcile(fields, fields, src);
    const rate = derive(drafts.map((d) => ({ ...d, accession: "x" })), [{ accession: "x", form: "6-K", filedOn: "2026-11-20" }], { couponPlusPct: "1", cashFloorUsd: "-50000000", shareLookbackDays: 31 }).find((d) => d.key === "financing_effective_rate_pct");
    return { drafts, rate };
  };

  it("A 期的票面配 B 期的发行价：条款全部待核实（debt-mixed），没有确认的实际利率", () => {
    const { drafts, rate } = rateOf([coupon, maturity, f("financing_issue_price_pct", "105.00", "Tydal Tranche B notes were issued at 105.00% of principal")]);
    expect(drafts.filter((d) => d.key.startsWith("financing_")).map((d) => [d.key, d.status, d.reason])).toEqual([
      ["financing_coupon_pct", "pending", "debt-mixed"], ["financing_maturity", "pending", "debt-mixed"], ["financing_issue_price_pct", "pending", "debt-mixed"],
    ]);
    expect(rate).toMatchObject({ status: "pending", value: null });
  });

  it("对照：同一笔（A 期）的票面、发行价、到期日照样确认，算出 A 期的实际利率，高于 9.5%", () => {
    const { drafts, rate } = rateOf([coupon, maturity, f("financing_issue_price_pct", "90.00", "Tydal Tranche A notes were issued at 90.00% of principal")]);
    expect(drafts.every((d) => d.status === "confirmed")).toBe(true);
    expect(rate?.status).toBe("confirmed");
    expect(Number(rate?.value)).toBeGreaterThan(9.5);
  });

  it("没写是哪一期的条款：整份有两笔时待核实", () => {
    const vague = f("financing_issue_price_pct", "90.00", "Tydal Tranche A notes were issued at 90.00% of principal".replace("Tranche A notes", "notes"));
    const doc = parseDocument(`${html}<p>The Tydal notes were issued at 90.00% of principal.</p>`);
    expect(reconcile([vague], [vague], { doc, filedOn: "2026-11-20" })[0]).toMatchObject({ status: "pending", reason: "debt-unclear" });
  });
});

// 返修 r2 F10、F11：模型调用的记账。地基 W-17 不改之前，板块里不放宽：用量不明的预留不释放；usage 只写用量。
describe("模型调用的记账（返修 r2 F10、F11）", () => {
  const now = new Date("2026-11-20T13:00:00Z");
  type Call = { q: string; p: unknown[] };
  const ctxWith = (extract: () => Promise<unknown>, calls: Call[]) =>
    ({
      scope: "e2e-review", now, clock: { now: () => now },
      // 假的数据库：按已经预留过几次回答次数，重读到第 3 次就停。
      db: (f: (q: { query: (q: string, p: unknown[]) => Promise<{ rows: unknown[] }> }) => unknown) =>
        f({ query: async (q, p) => { calls.push({ q, p }); return { rows: [{ fits: true, n: calls.filter((c) => c.q.startsWith("insert into model_calls")).length, id: "id" }] }; } }),
      adapters: { llm: { extract } },
    }) as unknown as JobContext;
  const settled = (calls: Call[]) => calls.find((c) => c.q.startsWith("update model_calls"))?.p ?? [];

  it("F11：读成的输出不写进 usage，只写用量数字", async () => {
    const quote = "unverified excerpt";
    const calls: Call[] = [];
    const ctx = ctxWith(async () => ({ ok: true, usage: { input_tokens: 10, output_tokens: 5 }, usageKnown: true, data: { fields: [{ key: "phase1_delivered", value: "true", unit: null, period: null, asOf: null, quote }] } }), calls);
    await readWith(ctx, "codex", "x", "hash", { system: "s", user: "u", dropped: new Set() });
    const usage = String(settled(calls)[4] ?? "");
    expect(usage).not.toContain(quote);
    expect(usage).not.toContain("phase1_delivered");
    expect(JSON.parse(usage)).toEqual({ input_tokens: 10, output_tokens: 5 });
    const none: Call[] = [];
    await readWith(ctxWith(async () => ({ ok: true, usage: null, usageKnown: false, data: { fields: [{ key: "phase1_delivered", value: "true", unit: null, period: null, asOf: null, quote }] } }), none), "codex", "x", "hash", { system: "s", user: "u", dropped: new Set() });
    expect(settled(none)[4]).toBe("{}");
  });

  it("F10：截断的 Claude 响应在地基带回用量之前，预留不释放（不按 0 结算）", async () => {
    const calls: Call[] = [];
    const ctx = ctxWith(async () => parseClaudeMessage({ status: 200, headers: {}, text: JSON.stringify({ stop_reason: "max_tokens", usage: { input_tokens: 4000, output_tokens: 300 } }) }, z.object({})), calls);
    await readWith(ctx, "claude", "x", "hash", { system: "s", user: "u", dropped: new Set() });
    const p = settled(calls);
    expect(p[3]).toBeNull();
    expect(p[2]).not.toBe("ok");
  });
});

// 返修 r4 的正例与推算：近邻写法里本该确认的照样确认；F2 的总利率、F6 的口径、F7 的付息频率经 reconcile 和 derive 核对。
describe("返修 r4：该确认的照样确认", () => {
  it.each<[string, Case]>([
    ["F1 项目本身已交付", { key: "phase1_delivered", value: "true", quote: "Tydal Phase 1 has been delivered and accepted by the customer" }],
    ["F1 项目本身起租", { key: "phase1_delivered", value: "true", quote: "The lease for Tydal Phase 1 commenced" }],
    ["F1 项目本身没交付（false）", { key: "phase1_delivered", value: "false", quote: "Tydal Phase 1 has not been delivered" }],
    ["F3 净流出按负数", { key: "operating_cash_flow_usd", value: "-50000000", ...Q3, quote: "Net cash used in operating activities 50", html: "<table><caption>Three months ended September 30, 2026 (USD in millions)</caption><tr><td>Net cash used in operating activities</td><td>50</td></tr></table>" }],
    ["F3 净流出写括号也按负数", { key: "operating_cash_flow_usd", value: "-50000000", ...Q3, quote: "Net cash used in operating activities (50)", html: "<table><caption>Three months ended September 30, 2026 (USD in millions)</caption><tr><td>Net cash used in operating activities</td><td>(50)</td></tr></table>" }],
    ["F4 表头没写币种、格子带美元符号", { key: "current_assets_usd", value: "120000000", ...AT, quote: "Total current assets $120", html: "<table><caption>In millions, September 30, 2026</caption><tr><td>Total current assets</td><td>$</td><td>120</td></tr></table>" }],
    ["F5 否定句覆盖 60 个交易日", { key: "large_low_offering", value: "false", quote: "No offering of securities has been announced since July 1, 2026", filedOn: "2026-11-02" }],
    ["F5 否定句写全年", { key: "large_low_offering", value: "false", quote: "No offering of securities was announced in 2026", filedOn: "2026-11-02" }],
    ["F6 公司合计营收", { key: "revenue_usd", value: "100000000", ...Q3, quote: "For the quarter ended September 30, 2026, total revenue was $100 million" }],
  ])("%s", (_, c) => {
    expect(stateOf(c), JSON.stringify(c)).toMatchObject({ status: "confirmed" });
  });

  const rateOf = (html: string, fields: Entry[], filedOn = "2026-11-20") => {
    const src: Source = { doc: parseDocument(html), filedOn };
    const drafts = reconcile(fields, fields, src);
    const rate = derive(drafts.map((d) => ({ ...d, accession: "x" })), [{ accession: "x", form: "6-K", filedOn }], { couponPlusPct: "1", cashFloorUsd: "-50000000", shareLookbackDays: 31 }).find((d) => d.key === "financing_effective_rate_pct");
    return { drafts, rate };
  };
  const f = (key: ModelKey, value: string, quote: string): Entry => ({ key, value, unit: null, period: null, asOf: null, quote });
  const p = (...lines: string[]) => lines.map((l) => `<p>${l}.</p>`).join("");

  it("F2 只写加点：用披露时点（前 7 天内）的同一基准算总利率，引文两行；票面和实际利率都一样", () => {
    const spread = "The Tydal project financing bears interest at three-month SOFR plus 3.00% per annum";
    const base = "On November 18, 2026, three-month SOFR was 4.30%";
    const coupon = rateOf(p(spread, base), [f("financing_coupon_pct", "3.00", spread)]);
    expect(coupon.drafts.find((d) => d.key === "financing_coupon_pct")).toMatchObject({ status: "confirmed", value: "7.30", quote: `${spread}\n${base}.`, method: "code+models" });
    expect(coupon.rate).toMatchObject({ status: "confirmed", value: "8.30" });
    const eff = "Tydal project financing has an effective annual interest rate of EURIBOR plus 3%";
    const euribor = "On November 19, 2026, EURIBOR was 2.10%";
    expect(rateOf(p(eff, euribor), [f("financing_disclosed_rate_pct", "3", eff)]).rate).toMatchObject({ status: "confirmed", value: "5.10" });
    // 期限对不上（六个月的基准配三个月的加点）：找不到基准。
    expect(rateOf(p(spread, base.replace("three-month", "six-month")), [f("financing_coupon_pct", "3.00", spread)]).drafts[0]).toMatchObject({ status: "pending", reason: "benchmark-missing" });
  });

  const notes = (...extra: string[]) => p(
    "Notes A: bear interest at 9.30% per annum", "Notes A: issued at 100.00% of principal", "Notes A: fees and expenses of US$0",
    "Notes A: aggregate principal amount of US$100.00 million", "Notes A: will mature on November 2, 2031", ...extra,
  );
  const terms = [
    f("financing_coupon_pct", "9.30", "Notes A: bear interest at 9.30% per annum"), f("financing_issue_price_pct", "100.00", "Notes A: issued at 100.00% of principal"),
    f("financing_fees_usd", "0", "Notes A: fees and expenses of US$0"), f("financing_principal_usd", "100000000", "Notes A: aggregate principal amount of US$100.00 million"),
    f("financing_maturity", "2031-11-02", "Notes A: will mature on November 2, 2031"),
  ];

  it("F7 另一句写明按年付息：频率按同一笔债归集，按年算得 9.30%；没写才按每半年 9.52%", () => {
    const annual = rateOf(notes("Notes A: Interest is payable annually"), terms, "2026-11-02");
    expect(annual.drafts.find((d) => d.key === "financing_payments_per_year")).toMatchObject({ status: "confirmed", value: "1", quote: "Notes A: Interest is payable annually." });
    expect(annual.rate).toMatchObject({ status: "confirmed", value: "9.30" });
    expect(annual.rate?.quote).toContain("Notes A: Interest is payable annually.");
    const none = rateOf(notes(), terms, "2026-11-02");
    expect(none.drafts.some((d) => d.key === "financing_payments_per_year")).toBe(false);
    expect(none.rate).toMatchObject({ status: "confirmed", value: "9.52" });
  });

  it("F7 近邻：两种频率对不上、说不清是不是这笔债的，利率待核实；公司可转债的付息频率不算这笔", () => {
    const both = rateOf(notes("Notes A: Interest is payable annually", "Notes A: Interest is payable semi-annually"), terms, "2026-11-02");
    expect(both.drafts.find((d) => d.key === "financing_payments_per_year")).toMatchObject({ status: "pending", reason: "frequency-conflict" });
    expect(both.rate).toMatchObject({ status: "pending", value: null });
    const vague = rateOf(notes("Interest may be payable quarterly"), terms, "2026-11-02");
    expect(vague.rate).toMatchObject({ status: "pending" });
    const tydal = [f("financing_coupon_pct", "9.30", "The Tydal project financing bears interest at 9.30% per annum"), f("financing_issue_price_pct", "100.00", "The Tydal project financing was issued at 100.00% of principal"), f("financing_fees_usd", "0", "Fees and expenses of the Tydal project financing were US$0"), f("financing_principal_usd", "100000000", "The Tydal project financing has a principal amount of US$100.00 million"), f("financing_maturity", "2031-11-02", "The Tydal project financing will mature on November 2, 2031")];
    const html = p(...tydal.map((t) => t.quote ?? ""), "Interest on our convertible notes is payable quarterly");
    expect(rateOf(html, tydal, "2026-11-02").rate).toMatchObject({ status: "confirmed", value: "9.52" });
  });

  it("F6 同比、环比各期口径要一样：一期写着 IFRS、另一期没写，营收改善待核实", () => {
    const fact = (period: string, value: string, quote: string) => ({ key: "revenue_usd", period, value, unit: "usd" as const, asOf: null, quote, method: "models", status: "confirmed" as const, reason: null, accession: "r" });
    const filings = [{ accession: "r", form: "6-K", filedOn: "2026-11-20" }];
    const limits = { couponPlusPct: "1", cashFloorUsd: "-50000000", shareLookbackDays: 31 };
    const improving = (q3: string) => derive([fact("2026-Q3", "100", q3), fact("2026-Q2", "90", "Total revenue for the quarter ended June 30, 2026 was $90"), fact("2025-Q3", "80", "Total revenue for the quarter ended September 30, 2025 was $80")], filings, limits).find((d) => d.key === "revenue_or_margin_improving");
    expect(improving("Total revenue for the quarter ended September 30, 2026 was $100")).toMatchObject({ status: "confirmed", value: "true" });
    expect(improving("Total revenue under IFRS for the quarter ended September 30, 2026 was $100")).toMatchObject({ status: "pending", reason: "basis-mismatch" });
  });
});
