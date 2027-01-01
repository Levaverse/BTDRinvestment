// facts 板块的事实键（docs/wiring.md"事实键"）：单位、取法、给模型的说明、在原文里的线索词。
// 线索词两个用处：原文太长时挑出要送读的段落；模型读不成时，把原文里明显提到的键记成"待核实"，不让读不成的披露悄悄变成"没提到"。
// 什么样的引文才能确认这个键（主体、事件、数值形态、来源位置、期间长度、否定范围）不在这里，只在 confirm.ts 的 CONFIRM 表里。

export type Unit = "bool" | "pct" | "usd" | "ratio" | "date" | "days" | "quarters" | "shares" | "per_year";
/** flow：一个季度的发生额；instant：某一天的余额；terms：条款与是非，一份披露每个键只有一个，期间写发布那一季。 */
export type Kind = "flow" | "instant" | "terms";

/**
 * 金额的符号口径：signed 按引文解析出的有符号数比（括号、负号、neg 里的字眼算负数）；magnitude 只比大小（费用、资本开支这类，
 * 表格里写成负数也按正数记）；positive 只认写出来的括号和负号，字眼不改符号。
 */
export type Sign = "signed" | "magnitude" | "positive";

export type KeyDef = {
  unit: Unit;
  kind: Kind;
  ask: string;
  hint: RegExp;
  /** 财务报表里这一行的行名：代码解析表格时用它找数，和模型的值核对。 */
  row?: RegExp;
  sign?: Sign;
  /** sign 为 signed 时，正文里表示"负数"的字眼（经营现金"used in"、毛利"loss"）。 */
  neg?: RegExp;
  /** sign 为 signed 时，表示"正数"的字眼（经营现金"provided by"、毛利"profit"）。表格行名只有 neg 的按流出取值，只有 pos 的单元格却是负数算冲突（返修 r4 F3）。 */
  pos?: RegExp;
};

const OFFERING = /\b(public offering|registered direct|private placement|convertible|at-the-market|ATM program|sales agreement|prospectus supplement)\b/i;
const CASH_NEG = /\b(used in|outflows?|negative)\b/i;
const PROFIT_NEG = /\b(loss(es)?|negative)\b/i;
const CHANGE_NEG = /\b(decrease[sd]?|negative)\b/i;
const CASH_POS = /\b(provided by|generated (by|from)|inflows?|positive)\b/i;
const PROFIT_POS = /\b(profit|income)\b/i;
const CHANGE_POS = /\bincrease[sd]?\b/i;
const FINANCING = /\b(financing|notes?|loan|facility|credit agreement|term sheet)\b/i;

export const MODEL_KEYS = {
  phase1_delivered: { unit: "bool", kind: "terms", ask: "true only if the text says phase 1 of the Tydal (Norway) project has been delivered, accepted or its lease has commenced; 'on track', 'substantially complete' or 'mechanical completion' is not delivery; the quote names Tydal, the phase and the event in one sentence", hint: /\b(tydal|norway|norwegian)\b/i },
  phase2_delivered: { unit: "bool", kind: "terms", ask: "same rule for phase 2 of the Tydal project", hint: /\bphase (2|two|ii)\b/i },
  phase1_delay_days: { unit: "days", kind: "terms", ask: "days of delay the company announced for Tydal phase 1", hint: /\bdelay(ed|s)?\b/i },
  lc_effective: { unit: "bool", kind: "terms", ask: "true only if the letter of credit for the Tydal lease is stated to be effective or issued", hint: /\bletters? of credit\b/i },
  rent_full_quarters: { unit: "quarters", kind: "terms", ask: "number of full quarters of Tydal rent recognised so far", hint: /\btydal\b.*\b(rent|lease)|\b(rent|lease)\b.*\btydal\b/i },
  tydal_rent_income_usd: { unit: "usd", kind: "flow", ask: "Tydal rental income recognised in the quarter", hint: /\b(rental|lease) (income|revenue)\b/i },
  tydal_rent_received: { unit: "bool", kind: "terms", ask: "true only if the text says Tydal rent was received in cash", hint: /\brent\b.*\b(received|collected)\b/i },
  tydal_rent_receivable_increase_usd: { unit: "usd", kind: "flow", ask: "increase in Tydal rent receivable in the quarter", hint: /\brent(al)? receivables?\b/i, sign: "signed", neg: CHANGE_NEG, pos: CHANGE_POS },
  financing_disclosed_rate_pct: { unit: "pct", kind: "terms", ask: "effective interest rate of the project financing if stated; if it is only a spread over a named benchmark (EURIBOR plus 3%), give the spread and quote that sentence, never add the benchmark yourself", hint: /\beffective (interest|annual|cost)\b/i },
  financing_coupon_pct: { unit: "pct", kind: "terms", ask: "stated interest rate; for a floating rate give the all-in rate if the text states it; if it is only a spread over a named benchmark (SOFR plus 3%), give the spread and quote that sentence, never add the benchmark yourself; the quote must include the payment frequency if stated", hint: /\b(interest at|interest rate|coupon|per annum)\b/i },
  financing_issue_price_pct: { unit: "pct", kind: "terms", ask: "issue price as a percentage of principal", hint: /\b(issue price|issued at|% of (the )?(principal|par))/i },
  financing_fees_usd: { unit: "usd", kind: "terms", ask: "fees and expenses of the financing", hint: /\b(fees and expenses|underwriting discount|arrangement fee|initial purchasers.? discount)/i, sign: "magnitude" },
  financing_principal_usd: { unit: "usd", kind: "terms", ask: "aggregate principal amount", hint: /\b(principal amount|aggregate principal)\b/i },
  financing_net_proceeds_usd: { unit: "usd", kind: "terms", ask: "net proceeds of the financing", hint: /\bnet proceeds\b/i },
  financing_maturity: { unit: "date", kind: "terms", ask: "maturity date", hint: /\b(matur(e|es|ity)|due 20\d\d)\b/i },
  financing_total_usd: { unit: "usd", kind: "terms", ask: "total amount borrowed for the Tydal project financing", hint: /\bproject financing\b/i },
  year10_unpaid_pct: { unit: "pct", kind: "terms", ask: "unpaid principal at the end of year 10 as a percentage of the original loan", hint: /\b(balloon|amorti[sz]ation schedule|year 10|tenth anniversary)\b/i },
  financing_terms_changed: { unit: "bool", kind: "terms", ask: "true if project financing terms were withdrawn or changed; false only if the text says they are unchanged", hint: /\b(terminat|withdr[ae]w|amend)\w*\b.*\b(financing|facility|loan|notes)\b/i },
  large_low_offering: { unit: "bool", kind: "terms", ask: "true if a public offering of shares or a convertible note issue is announced; false only if the text directly says no public offering or convertible issue was announced", hint: OFFERING },
  other_offering: { unit: "bool", kind: "terms", ask: "true if any share or convertible issue other than the at-the-market program is announced; sales under the at-the-market program are not other offerings; false only if the text directly says no such offering was announced", hint: OFFERING },
  offering_announced_on: { unit: "date", kind: "terms", ask: "date that offering was announced", hint: OFFERING },
  atm_quarter_net_usd: { unit: "usd", kind: "flow", ask: "net proceeds raised by the at-the-market program in the quarter", hint: /\b(at-the-market|ATM)\b/i },
  atm_existing_program_usd: { unit: "usd", kind: "terms", ask: "size of the existing at-the-market program", hint: /\b(at-the-market|ATM)\b/i },
  atm_new_or_expanded: { unit: "bool", kind: "terms", ask: "true if a new or larger at-the-market program is filed; false only if the text says there is none", hint: /\b(at-the-market|ATM)\b/i },
  current_assets_usd: { unit: "usd", kind: "instant", ask: "total current assets", hint: /\btotal current assets\b/i, row: /^total current assets$/i },
  current_liabilities_usd: { unit: "usd", kind: "instant", ask: "total current liabilities", hint: /\btotal current liabilities\b/i, row: /^total current liabilities$/i },
  shares_outstanding: { unit: "shares", kind: "instant", ask: "Class A plus Class V ordinary shares outstanding; the quote must state the total of both classes, never Class A alone; asOf and the date in the quote are mandatory", hint: /\bshares\b.*\b(outstanding|issued)\b|\boutstanding\b.*\bshares\b/i },
  unrestricted_cash_usd: { unit: "usd", kind: "instant", ask: "cash and cash equivalents, excluding restricted cash", hint: /\bcash and cash equivalents\b/i, row: /^cash and cash equivalents$/i },
  operating_cash_flow_usd: { unit: "usd", kind: "flow", ask: "net cash from operating activities for three months (never six, nine or twelve months); negative if used; also each comparison quarter shown", hint: /\b(operating activities|operating cash flow)\b/i, row: /^(net )?cash (flows? )?.*operating activities$/i, sign: "signed", neg: CASH_NEG, pos: CASH_POS },
  deferred_revenue_change_usd: { unit: "usd", kind: "flow", ask: "change in deferred revenue from the operating section of the cash flow statement, three-month column only; never the deferred revenue balance; also each comparison quarter shown", hint: /\bdeferred revenue\b/i, row: /^(change in |changes in |increase in |increase \(decrease\) in )?deferred revenue$/i, sign: "signed", neg: CHANGE_NEG, pos: CHANGE_POS },
  capex_usd: { unit: "usd", kind: "flow", ask: "capital expenditure, positive number", hint: /\b(capital expenditures?|purchases? of property)\b/i, sign: "magnitude" },
  digital_asset_proceeds_usd: { unit: "usd", kind: "flow", ask: "cash proceeds from disposal of digital assets", hint: /\bproceeds\b.*\b(digital assets|cryptocurrenc|bitcoin)/i },
  interest_expense_usd: { unit: "usd", kind: "flow", ask: "interest expense, positive number", hint: /\binterest expenses?\b/i, sign: "magnitude" },
  maintenance_capex_usd: { unit: "usd", kind: "flow", ask: "maintenance capital expenditure, positive number", hint: /\bmaintenance cap/i, sign: "magnitude" },
  revenue_usd: { unit: "usd", kind: "flow", ask: "total revenue; also each comparison quarter shown", hint: /\btotal revenues?\b|\brevenues?\b.*\bquarter\b/i, row: /^(total )?revenues?$/i },
  gross_profit_usd: { unit: "usd", kind: "flow", ask: "total gross profit, negative if a loss; also each comparison quarter shown", hint: /\bgross (profit|loss)\b/i, row: /^(total )?gross (profit|\(loss\)|profit \/ ?\(loss\)|profit ?\(loss\))$/i, sign: "signed", neg: PROFIT_NEG, pos: PROFIT_POS },
  ai_cloud_gross_profit_usd: { unit: "usd", kind: "flow", ask: "gross profit of the AI cloud business, negative if a loss; also each comparison quarter shown", hint: /\b(AI cloud|HPC)\b/i, sign: "signed", neg: PROFIT_NEG, pos: PROFIT_POS },
} as const satisfies Record<string, KeyDef>;

export type ModelKey = keyof typeof MODEL_KEYS;
export const MODEL_KEY_LIST = Object.keys(MODEL_KEYS) as [ModelKey, ...ModelKey[]];
export const defOf = (key: ModelKey): KeyDef => MODEL_KEYS[key];

/** 由代码从上面的键算出来的（plan 2.3），不问模型。 */
export const DERIVED_UNITS = {
  financing_effective_rate_pct: "pct",
  current_ratio: "ratio",
  shares_outstanding_prior_year: "shares",
  share_growth_yoy_pct: "pct",
  operating_cash_ex_prepayments_usd: "usd",
  operating_cash_improved: "bool",
  cash_positive_or_runway: "bool",
  revenue_or_margin_improving: "bool",
  ai_cloud_margin_positive_2q: "bool",
  tydal_rent_collected: "bool",
} as const satisfies Record<string, Unit>;
export type DerivedKey = keyof typeof DERIVED_UNITS;

/**
 * 由代码从原文核出来的原始事实（返修 r4 F7），不问模型：项目融资的付息频率（每年几次）。引文是原文里写明付息频率、
 * 且核得到同一笔债的那一句；披露里没写的不写这一行（推算利率时按每半年）。
 */
export const PAYMENTS_PER_YEAR = "financing_payments_per_year";

/**
 * "没有"才安全的键（plan 2.2 先锋仓、2.4 R3、R4）：送读时有段落放不下、或整份没读成而这些键没读出结论的，记"待核实"——
 * 没读到的部分可能正好有增发、改条款或扩大随市增发额度。
 */
export const VETO_KEYS = ["large_low_offering", "financing_terms_changed", "other_offering", "atm_new_or_expanded"] as const satisfies readonly ModelKey[];
export const isFinancingKey = (key: string): boolean => key.startsWith("financing_") && key !== "financing_terms_changed";
export const FINANCING_HINT = FINANCING;

export type FactStatus = "confirmed" | "pending" | "void";
/** 要写进 facts 的一行（不含披露编号、范围与写入者）。 */
export type FactDraft = { key: string; period: string; value: string | null; unit: Unit; asOf: string | null; quote: string | null; method: string; status: FactStatus; reason: string | null };
