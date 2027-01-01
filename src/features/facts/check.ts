import Decimal from "decimal.js";
import { benchmarkOf, boolProblem, CLASS_A_AND_V, clauseProblem, clausesOf, coverageProblem, debtIds, debtProblem, floatingText, HEDGE, NEGATION, NOT_FINAL, percentProblem, QUALIFIED, ruleOf, unitProblem, type Clause, type Rule } from "./confirm";
import { datesIn, PERIOD, quarterEnd, quarterOf, quartersIn, validDate, withoutDates } from "./dates";
import { defOf, FINANCING_HINT, isFinancingKey, MODEL_KEY_LIST, PAYMENTS_PER_YEAR, VETO_KEYS, type FactDraft, type KeyDef, type ModelKey } from "./keys";
import { currencyIn, fold, scaleOf, sumMatches, type Doc, type Table, type TableRow } from "./text";
import { allSentences, locateSentence } from "./unit";

// 核对模型的输出（plan 4.3）。每家模型的每一条先过引文完整性：引文逐字在原文里、看得出日期或行名、数值在引文里，
// 过不了的作废（void）。再过 confirm.ts 的白名单：主体、事件、数值形态、来源位置、期间长度、否定范围，
// 任何一条不满足就待核实（pending，条件按不满足）。两家都过、值一样才确认；财务数字再和代码解析的表格核对。
// 返修 r3：白名单核对的是引文在原文里所在的完整单元（正文的那一句、表格的整行加表头），不是引文本身；定位不到一句之内、
// 或者这一句不单义（unitProblem、multipleValues）的，都待核实。引文本身只用来核对"逐字在原文里""数在引文里"（作废的两条）。
export type Entry = { key: ModelKey; value: string | null; unit: string | null; period: string | null; asOf: string | null; quote: string | null };
export type Source = { doc: Doc; filedOn: string };
type Checked = { key: ModelKey; period: string; value: string | null; asOf: string | null; quote: string | null; bad: string | null; unit?: string };

/** 引文完整性的问题：引文、数值本身对不上原文，作废。其余原因（白名单不满足）都是待核实。 */
const VOID_REASONS = new Set(["value-format", "quote-not-found", "quote-no-context", "future-date", "value-not-in-quote", "multiple-values"]);
export const isVoidReason = (reason: string): boolean => VOID_REASONS.has(reason);

/** 引用里的一个数：negative 表示带负号或整个括在括号里；usd 是写了美元符号，foreign 是写了别的币种。 */
type Num = { value: Decimal; scaled: boolean; negative: boolean; foreign: boolean; usd: boolean };
const NUM = /(\()?\s*(US\$|\$|USD|NOK|EUR|€|SGD|S\$|RMB|CNY|£|GBP)?\s*(\()?\s*(?<![\w.])([-−])?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(thousand|million|billion)?\s*(\))?/gi;
export function numbersIn(text: string): Num[] {
  return [...withoutDates(text).matchAll(NUM)].map((m) => {
    const scale = m[7] ? scaleOf(m[7]) : null;
    const value = new Decimal((m[5] ?? "0").replaceAll(",", "") + (m[6] ?? "")).times(scale ?? 1);
    const usd = !!m[2] && /^(US\$|\$|USD)$/i.test(m[2]);
    return { value, scaled: scale !== null, negative: !!m[4] || (!!(m[1] || m[3]) && !!m[8]), foreign: !!m[2] && !usd, usd };
  });
}

/** 只有数字和单位的引用不算（CR-007）：去掉数字、币种、量词和单位后，还要剩下一个词（日期里的月份、行名都算）。 */
export function hasContext(quote: string): boolean {
  const rest = quote.replace(/US\$|\b(USD|NOK|EUR|thousands?|millions?|billions?|shares?|percent|per cent)\b/gi, " ");
  return /[A-Za-z]{3,}/.test(rest);
}

/** 引用落在哪一行表格里；引用跨了几行的，取它整行包含的最后一行。落在正文段落里的返回 null。 */
function rowOf(quote: string, doc: Doc): { table: Table; row: TableRow } | null {
  const q = fold(quote);
  const blocks = doc.blocks.filter((b) => b.text && fold(b.text).includes(q));
  if (blocks.some((b) => b.table === null)) return null;
  const within = (r: TableRow) => (blocks.length ? fold(r.text).includes(q) : q.includes(fold(r.text)));
  let found: { table: Table; row: TableRow } | null = null;
  for (const table of doc.tables) for (const row of table.rows) if (row.values.length && within(row)) found = { table, row };
  return found;
}

/** 引文实际覆盖了这一行的哪些格子（F6）：只有行名的引文不覆盖任何数。返回覆盖到的 values 下标，以及行名在不在里面。 */
function coverage(quote: string, row: TableRow): { values: number[]; label: boolean } {
  const q = fold(quote);
  const text = row.cells.join(" ");
  const from = text.indexOf(q);
  if (from < 0) return q.includes(text) ? { values: row.values.map((_, i) => i), label: true } : { values: [], label: false };
  let pos = 0;
  const inside = row.cells.map((c) => {
    const start = pos;
    pos += c.length + 1;
    return start >= from && start + c.length <= from + q.length;
  });
  return { values: row.cols.flatMap((col, i) => (inside[col] ? [i] : [])), label: inside[0] === true };
}

const INTEGER_UNITS = new Set(["shares", "days", "quarters"]);
function normalValue(def: KeyDef, raw: string): string | null {
  const v = raw.trim();
  if (def.unit === "bool") return /^(true|false)$/i.test(v) ? v.toLowerCase() : null;
  if (def.unit === "date") return validDate(v) ? v : null;
  const n = v.replaceAll(",", "").replace(/%$/, "");
  if (!/^-?\d+(\.\d+)?$/.test(n)) return null;
  const d = def.sign === "magnitude" ? new Decimal(n).abs() : new Decimal(n);
  if (INTEGER_UNITS.has(def.unit)) return d.isInteger() && d.gte(0) ? d.toFixed(0) : null;
  return def.unit === "pct" ? d.toFixed(Math.max(2, d.decimalPlaces())) : d.isInteger() ? d.toFixed(0) : d.toFixed(2);
}

/** 正文里表示"是流入、是盈利"的字眼：和 neg 的字眼同时出现时，说不清哪个数是哪个方向。 */
const POSITIVE_WORDS = /\b(provided by|generated (by|from)|inflows?|positive)\b/i;
/** 原因的先后：越靠后越说明"数对上了、卡在白名单的哪一条"，报告时取最靠后的那个。 */
const DEPTH = ["value-not-in-quote", "sign-mismatch", "sign-unclear", "floating-rate", "not-stated", "not-consolidated", "not-total-shares", "subject-unclear", "other-project", "not-project-financing", "debt-unclear", "multiple-debts", "phase-mismatch", "negated", "not-final", "not-actual"];
const deepest = (reasons: string[]): string => reasons.reduce((a, b) => (DEPTH.indexOf(b) > DEPTH.indexOf(a) ? b : a), "value-not-in-quote");

/** 正文分句里有没有这个数（数值形态：美元要写美元符号，百分数要写成百分数，有符号的按字眼定方向）。 */
function numberInClause(key: ModelKey, def: KeyDef, rule: Rule, value: string, c: Clause): string | null {
  if (rule.form === "date") return datesIn(c.text).includes(value) ? null : "value-not-in-quote";
  if (rule.form === "percent") return percentProblem(key, value, c);
  const want = new Decimal(value);
  const magnitude = def.sign === "magnitude";
  const found = numbersIn(c.text).filter((n) => (rule.form === "amount" ? n.usd : !n.foreign && !n.usd));
  const negWord = def.sign === "signed" && !!def.neg?.test(c.words);
  const unclear = negWord && POSITIVE_WORDS.test(c.words);
  const signed = (n: Num): Decimal | null => (n.negative ? n.value.neg() : negWord ? (unclear ? null : n.value.neg()) : n.value);
  const hit = found.some((n) => {
    if (magnitude) return n.value.eq(want.abs());
    const v = signed(n);
    return v !== null && v.eq(want);
  });
  if (hit) return null;
  return found.some((n) => n.value.eq(want.abs())) ? "sign-mismatch" : "value-not-in-quote";
}

/** 数值：这个单元里按这个键的数值形态写出的数不止一个（两个季度、两类股数、两笔债的价格……），说不清是哪一个。 */
const NOT_VALUES = /\bphase \d+\b|\b(?:notes|series|tranche|facility|loan|class)\s+(?:[A-Z]|\d{1,2})\b|\byear 10\b|\b10th\b/gi;
const PERCENTS = /(?<![\w.])(\d+(?:\.\d+)?)\s*(?:%|percent\b|per cent\b)/gi;
function multipleValues(rule: Rule, unit: string): boolean {
  const text = withoutDates(unit).replace(NOT_VALUES, " ");
  if (rule.form === "percent") return new Set([...text.matchAll(PERCENTS)].map((m) => String(Number(m[1])))).size > 1;
  if (rule.form !== "amount" && rule.form !== "shares" && rule.form !== "count") return false;
  const found = numbersIn(text).filter((n) => (rule.form === "amount" ? n.usd : !n.foreign && !n.usd));
  return new Set(found.map((n) => n.value.toString())).size > 1;
}

/**
 * 正文引文：要有一个分句同时满足数值形态和这个键的白名单。浮动利率只写了加点的（floating-spread），别的白名单照样要过，
 * 过了才返回 floating-spread，由 reconcile 用披露时点的基准利率算总利率（返修 r4 F2）。
 */
function paragraphProblem(key: ModelKey, def: KeyDef, rule: Rule, value: string, quote: string, doc: Doc): string | null {
  const reasons: string[] = [];
  let spread = false;
  for (const c of clausesOf(quote)) {
    const num = numberInClause(key, def, rule, value, c);
    const bad = (num === "floating-spread" ? null : num) ?? clauseProblem(rule, c, doc, c.words) ?? (rule.place === "class-a-and-v" && !CLASS_A_AND_V.test(c.words) ? "not-total-shares" : null);
    if (!bad && num !== "floating-spread") return null;
    if (!bad) spread = true;
    else reasons.push(bad);
  }
  return spread ? "floating-spread" : deepest(reasons);
}

/**
 * 表格行名的方向（返修 r4 F3）：有符号的键，行名只有流出、亏损、减少的字眼（used in、loss、decrease）的，单元格不论写没写括号都按负数取；
 * 只有流入、盈利、增加的字眼，单元格却是负数的，说不清（null）；两样都有（provided by (used in)、profit (loss)）或都没有的，按单元格的符号。
 */
export function signedCell(def: KeyDef, label: string, v: Decimal): Decimal | null {
  if (def.sign !== "signed") return v;
  const out = !!def.neg?.test(label);
  const inn = !!def.pos?.test(label);
  if (out && !inn) return v.abs().neg();
  if (inn && !out && v.isNegative()) return null;
  return v;
}

/**
 * 表格数的币种（返修 r4 F4）：表头（或给了单位的前一段）写了币种的按表头；写了别的币种的不是美元（not-usd），美元和别的都写了的说不清；
 * 表头没写的，这几格都要自己带美元符号，否则 currency-unknown。行名写了别的币种的也不是美元。
 */
function currencyProblem(table: Table, row: TableRow, cols: number[]): string | null {
  const label = currencyIn(row.label);
  if (label === "foreign" || label === "mixed" || table.currency === "foreign") return "not-usd";
  if (table.currency === "mixed") return "currency-unclear";
  if (table.currency === "usd") return null;
  return cols.length && cols.every((i) => row.usd[i]) ? null : "currency-unknown";
}
/** 这一格能不能当美元数（代码复核、现金流量表核对用）：表头是美元，或表头没写而格子带美元符号。 */
const usdCell = (table: Table, row: TableRow, i: number): boolean => currencyProblem(table, row, [i]) === null;

/**
 * 表格引文：只用引文实际覆盖的数值格子（F6）；按表头单位算，表头没写单位的美元数不认；列的日期认得出时要在这一期的那一列；
 * 季度发生额只认三个月的列（F7），列的期间长度认不出的也不认。行名按 keys.ts 的 row 对，没有 row 的按白名单的说法对。
 */
function tableProblem(key: ModelKey, def: KeyDef, rule: Rule, value: string, quote: string, at: { table: Table; row: TableRow }, endsOn: string | null, doc: Doc): string | null {
  const { table, row } = at;
  const cover = coverage(quote, row);
  if (!cover.label) return "not-stated";
  const want = new Decimal(value);
  const same = (v: Decimal) => (def.sign === "magnitude" ? v.abs().eq(want.abs()) : v.eq(want));
  if (rule.form === "amount" && table.scale === null) return "scale-unknown";
  const scales = rule.form === "amount" ? [table.scale ?? new Decimal(1)] : rule.form === "shares" ? [new Decimal(1), table.scale ?? new Decimal(1)] : [new Decimal(1)];
  const cells = cover.values.filter((i) => row.values[i] !== null && row.values[i] !== undefined);
  // 返修 r4 F3：先按行名的方向统一符号再取值。
  const signed = (i: number): Decimal | null => (rule.form === "amount" ? signedCell(def, row.label, row.values[i] as Decimal) : (row.values[i] as Decimal));
  let cols = cells.filter((i) => scales.some((s) => { const v = signed(i); return v !== null && same(v.times(s)); }));
  if (!cols.length) {
    const near = cells.filter((i) => scales.some((s) => (row.values[i] as Decimal).times(s).abs().eq(want.abs())));
    if (near.some((i) => signed(i) === null)) return "sign-unclear";
    return near.length ? "sign-mismatch" : "value-not-in-quote";
  }
  if (table.dates && endsOn) {
    cols = cols.filter((i) => table.dates?.[i] === endsOn);
    if (!cols.length) return "period-mismatch";
  }
  if (rule.span === "three-months") {
    if (!table.months) return "period-length-unknown";
    if (!cols.some((i) => table.months?.[i] === 3)) return "not-quarterly";
  }
  if (rule.form === "amount") {
    const bad = currencyProblem(table, row, cols);
    if (bad) return bad;
  }
  // 返修 r4 F2：表格里的利率写着浮动、基准的，说不清含没含基准。F6：分部、重述、调整后的表不是公司合并口径。
  if (floatingText(key, `${table.headText} ${row.text}`)) return "floating-rate";
  if (rule.consolidated && QUALIFIED.test(`${table.headText} ${row.label}`)) return "not-consolidated";
  // 单义（r3）：这一行有几列、表头却对不上各列的日期的，说不清这个数是哪一期；表头写了几个日期而列对不上的也一样。
  if (row.values.length > 1 && !table.dates) return "column-unclear";
  if (!table.dates && new Set(table.headDates).size > 1) return "multiple-periods";
  const c: Clause = { text: row.label, words: withoutDates(row.label), sentence: withoutDates(row.label) };
  const said = def.row ? (def.row.test(row.label) ? null : "") : row.label;
  if (said === "") return "not-stated";
  const bad = clauseProblem(rule, c, doc, said);
  if (bad) return bad;
  return rule.place === "class-a-and-v" && !CLASS_A_AND_V.test(row.label) ? "not-total-shares" : null;
}

const LONGER = /\b(six|nine|twelve) months\b|\b(fiscal )?years? ended\b|\bfull[- ]year\b|\byear[- ]to[- ]date\b/i;
const QUARTERLY = /\bthree months\b|\bquarter(ly)?\b|\bQ[1-4]\b/i;

/**
 * 期间（白名单的"期间长度"），quote 是正文那一句（表格是引文本身，期间按表头）：季度发生额的正文要写明三个月或季度，不能同时写着更长的期间；看得出的日期或季度要和说的期间对得上；
 * 股数一定要看得出是哪一天的（plan 2.3"事实里记下股数的实际日期"）。表格引文的期间长度按列核对（tableProblem）。
 */
function periodProblem(key: ModelKey, rule: Rule, endsOn: string, period: string, quote: string, at: { table: Table } | null): string | null {
  if (rule.span === "terms") return null;
  if (rule.span === "three-months" && !at) {
    if (LONGER.test(quote)) return "not-quarterly";
    if (!QUARTERLY.test(quote)) return "period-length-unknown";
  }
  const dates = datesIn(quote);
  const seen = dates.length ? dates : at ? (at.table.dates ?? at.table.headDates) : [];
  if (seen.length) return seen.includes(endsOn) ? null : "period-mismatch";
  const quarters = quartersIn(quote);
  if (key !== "shares_outstanding" && quarters.length) return quarters.includes(period) ? null : "period-mismatch";
  // 返修 r3：季度数和余额的单元里要看得出是哪一期；看不出的不拿模型说的期间顶替。
  return "quote-no-date";
}

/** 现金流量表经营部分的这一行（plan 2.3"客户预付款"）：认得出是现金流量表、在投资和筹资部分之前、三个月的列里有这个数。 */
const CASH_FLOW_TITLE = /\bcash flows?\b/i;
const NOT_OPERATING = /\b(investing|financing) activities\b/i;
function cashFlowProblem(def: KeyDef, value: string, endsOn: string, doc: Doc): string | null {
  const label = def.row;
  if (!label) return "no-cash-flow-row";
  for (const t of doc.tables) {
    if (!CASH_FLOW_TITLE.test(`${t.headText} ${t.lead}`) && !t.rows.some((r) => /\boperating activities\b/i.test(r.label))) continue;
    if (t.scale === null || !t.months) continue;
    for (const r of t.rows) {
      if (NOT_OPERATING.test(r.label)) break;
      if (!r.values.length || !label.test(r.label)) continue;
      const hit = r.values.some((v, i) => v !== null && usdCell(t, r, i) && signedCell(def, r.label, v)?.times(t.scale ?? 1).eq(value) === true && t.months?.[i] === 3 && (!t.dates || t.dates[i] === endsOn));
      if (hit) return null;
    }
  }
  return "no-cash-flow-row";
}

export function checkEntry(e: Entry, src: Source): Checked | null {
  if (e.value === null) return null;
  const def = defOf(e.key);
  const rule = ruleOf(e.key);
  const filed = quarterOf(src.filedOn);
  const asOf = e.asOf && validDate(e.asOf) ? e.asOf : null;
  const claimed = e.period && PERIOD.test(e.period) ? e.period : null;
  let period = filed;
  if (def.kind === "instant") period = asOf ? quarterOf(asOf) : (claimed ?? filed);
  if (def.kind === "flow") period = claimed ?? (asOf ? quarterOf(asOf) : (quartersIn(e.quote ?? "")[0] ?? filed));
  const endsOn = def.kind === "instant" ? (asOf ?? quarterEnd(period)) : quarterEnd(period);
  const value = normalValue(def, e.value);
  const out: Checked = { key: e.key, period, value, asOf: def.kind === "terms" ? asOf : endsOn, quote: e.quote, bad: null };
  const fail = (bad: string): Checked => ({ ...out, bad });
  if (value === null) return fail("value-format");
  const quote = e.quote ? fold(e.quote) : "";
  if (!quote || !src.doc.flat.includes(quote)) return fail("quote-not-found");
  if (!hasContext(quote)) return fail("quote-no-context");
  if (def.kind !== "terms" && endsOn > src.filedOn) return fail("future-date");
  const at = rowOf(quote, src.doc);
  // 完整单元：表格是整行（白名单按行名、列按表头）；正文是引文所在的那一句，定位不到一句之内的待核实。
  let unit = at?.row.text ?? "";
  if (!at) {
    const loc = locateSentence(quote, src.doc);
    if (!loc.ok) return fail(loc.reason);
    unit = loc.sentence;
  }
  const para = rule.form === "bool" || at ? null : paragraphProblem(e.key, def, rule, value, unit, src.doc);
  const spread = para === "floating-spread";
  const bad =
    (rule.form === "bool"
      ? boolUnitProblem(e.key, value, unit, src)
      : at
        ? tableProblem(e.key, def, rule, value, quote, at, def.kind === "terms" ? null : endsOn, src.doc)
        : paragraphValue(e.key, def, rule, value, quote) ?? (spread ? null : para) ?? unitProblem(e.key, value, unit) ?? (multipleValues(rule, unit) ? "values-in-unit" : null)) ??
    periodProblem(e.key, rule, endsOn, period, at ? quote : unit, at) ??
    (rule.place === "cash-flow-operating" ? cashFlowProblem(def, value, endsOn, src.doc) : null);
  // 只写了加点的浮动利率：别的都过了，才交给 reconcile 按基准利率算（返修 r4 F2）。unit 留着给它找基准。
  return bad ? fail(bad) : spread ? { ...fail("floating-spread"), unit } : out;
}

/**
 * 是非键：白名单（boolProblem）、单义（unitProblem）、否定句的覆盖期（coverageProblem，r4 F5）。事件没落在项目本身上（r4 F1）
 * 排在单义之后报：同一句里两个期次、转述这类整句的歧义更能说明卡在哪。
 */
function boolUnitProblem(key: ModelKey, value: string, unit: string, src: Source): string | null {
  const b = boolProblem(key, value, unit, src.doc);
  const late = b === "not-the-project";
  return (late ? null : b) ?? unitProblem(key, value, unit) ?? (late ? b : null) ?? coverageProblem(key, value, unit, src.filedOn);
}

/** 数要写在引文本身里（引文完整性，作废）：引文的哪个分句都没有这个数（不论符号）。 */
function paragraphValue(key: ModelKey, def: KeyDef, rule: Rule, value: string, quote: string): string | null {
  const reasons = clausesOf(quote).map((c) => numberInClause(key, def, rule, value, c));
  return reasons.length && reasons.every((r) => r === "value-not-in-quote") ? "value-not-in-quote" : null;
}

const same = (a: string | null, b: string | null): boolean => a === b || (a !== null && b !== null && /^-?[\d.]+$/.test(a) && /^-?[\d.]+$/.test(b) && new Decimal(a).eq(b));

/** 一家模型的输出：同一个键、同一期只留一条；说了两个不同的值的作废。同一季里有几个股数日期时用季末那天的。 */
export function checkOutput(fields: Entry[], src: Source): Map<string, Checked> {
  const out = new Map<string, Checked>();
  for (const f of fields) {
    const c = checkEntry(f, src);
    if (!c) continue;
    const id = `${c.key}|${c.period}`;
    const prior = out.get(id);
    if (!prior) out.set(id, c);
    else if (prior.asOf !== c.asOf && defOf(c.key).kind === "instant") {
      const end = quarterEnd(c.period);
      if (c.asOf === end || (prior.asOf !== end && (c.asOf ?? "") > (prior.asOf ?? ""))) out.set(id, c);
    } else if (!same(prior.value, c.value)) out.set(id, { ...prior, bad: "multiple-values" });
    else if (prior.bad && !c.bad) out.set(id, c);
  }
  return out;
}

/**
 * 财务数字和代码解析的表格核对：合计要等于分项之和；模型的数要在同名的行里出现。季度发生额只和三个月的列比，
 * 期间长度认不出的表不拿来比（九个月累计的表里同名的行不是这一季的数）。
 */
function sheetProblem(key: ModelKey, value: string, asOf: string | null, doc: Doc): { status: "pending" | "void"; reason: string } | "checked" | null {
  const label = defOf(key).row;
  if (!label) return null;
  const quarterly = ruleOf(key).span === "three-months";
  let rows = 0;
  let matched = false;
  const def = defOf(key);
  for (const t of doc.tables) {
    if (quarterly && !t.months?.includes(3)) continue;
    // 返修 r4 F4：别的币种的表不和美元事实比，也不拿来加总核对。
    if (t.currency === "foreign" || t.currency === "mixed") continue;
    for (const [i, r] of t.rows.entries()) {
      if (!r.values.length || !label.test(r.label)) continue;
      if (/^total /i.test(r.label) && sumMatches(t, i) === false) return { status: "void", reason: "sum-mismatch" };
      rows += 1;
      const mapped = t.dates !== null && asOf !== null && t.dates.includes(asOf);
      matched ||= t.scale !== null && r.values.some((v, c) => v !== null && usdCell(t, r, c) && signedCell(def, r.label, v)?.times(t.scale ?? 1).eq(value) === true && (!mapped || t.dates?.[c] === asOf) && (!quarterly || t.months?.[c] === 3));
    }
  }
  if (!rows) return null;
  return matched ? "checked" : { status: "pending", reason: "table-mismatch" };
}

/** 两家的结果合成要写的事实。dropped：送读时放不下的段落里提到的键。 */
export function reconcile(claude: Entry[], codex: Entry[], src: Source, dropped: ReadonlySet<string> = new Set()): FactDraft[] {
  const a = checkOutput(claude, src);
  const b = checkOutput(codex, src);
  const out: FactDraft[] = [];
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(id);
    const y = b.get(id);
    const any = (x ?? y) as Checked;
    const draft = (status: FactDraft["status"], reason: string | null, method = "models"): FactDraft => ({
      key: any.key, period: any.period, unit: defOf(any.key).unit, method, status, reason,
      value: status === "confirmed" ? any.value : null, quote: status === "confirmed" ? any.quote : null,
      asOf: status === "confirmed" && x?.asOf !== y?.asOf ? null : any.asOf,
    });
    // 值不一样（含只有一家说有）是"两家不一致"，待核实；值一样、但引用过不了的作废。
    // 值一样、但引文过不了：引文完整性的问题作废，白名单不满足的待核实。
    const bads = [x?.bad, y?.bad].filter((b): b is string => !!b);
    const voided = bads.find(isVoidReason);
    if (!x || !y || !same(x.value, y.value)) out.push(draft("pending", "models-disagree"));
    else if (x.bad === "floating-spread" && y.bad === "floating-spread") out.push(floatingDraft(x, y, src));
    else if (bads.length) out.push(draft(voided ? "void" : "pending", voided ?? bads[0] ?? null));
    else if (defOf(any.key).kind === "instant" && x.asOf !== y.asOf) out.push(draft("pending", "models-disagree"));
    else {
      const t = sheetProblem(any.key, any.value as string, any.asOf, src.doc);
      if (t === null) out.push(draft("confirmed", null));
      else if (t === "checked") out.push(draft("confirmed", null, "code+models"));
      else out.push(draft(t.status, t.reason, "code+models"));
    }
  }
  // 证据不足：放不下、没送读的段落里提到的键，已确认的"没有"降为待核实（没读到的部分可能正好有）；"有"是引文直接支持的，保留。
  for (const d of out) {
    if (dropped.has(d.key) && d.status === "confirmed" && d.unit === "bool" && d.value === "false") Object.assign(d, { status: "pending", reason: "text-too-long", value: null, quote: null, method: "models" });
  }
  debtGroup(out, src.doc);
  const frequency = frequencyDraft(out, src.doc);
  if (frequency) out.push(frequency);
  offeringRule(out, src);
  for (const key of VETO_KEYS) {
    if (dropped.has(key) && !out.some((d) => d.key === key)) out.push(unreadDraft(key, src, "text-too-long"));
  }
  return out;
}

/**
 * 大额低价增发（plan 2.3、2.4 R4）：公告了公开增发或可转债，或一季随市增发净筹超过 1 亿美元，就是"有"，不管模型另外怎么说。
 * R3 的"其他增发"（other_offering）另记，它只在自己已确认的引文也过得了 large_low_offering 的白名单（公告了公开增发或可转债）时
 * 才算这一类；普通股私募不算。
 */
const LARGE_ATM_USD = "100000000";
/** 这条引文按 large_low_offering 的白名单（同一套完整单元、单义核对）肯定地说出了公开增发或可转债。 */
const affirmsLarge = (quote: string, src: Source): boolean => checkEntry({ key: "large_low_offering", value: "true", unit: null, period: null, asOf: null, quote }, src)?.bad === null;
function offeringRule(drafts: FactDraft[], src: Source): void {
  const proof = drafts.find(
    (d) => d.status === "confirmed" && ((d.key === "other_offering" && d.value === "true" && affirmsLarge(d.quote ?? "", src)) || (d.key === "atm_quarter_net_usd" && new Decimal(d.value ?? 0).gt(LARGE_ATM_USD))),
  );
  const unsure = drafts.find((d) => d.status !== "confirmed" && (d.key === "other_offering" || d.key === "atm_quarter_net_usd"));
  const source = proof ?? unsure;
  if (!source) return;
  const at = drafts.findIndex((d) => d.key === "large_low_offering");
  const stated = drafts[at];
  if (!proof && stated?.value === "true") return;
  const next: FactDraft = { ...source, key: "large_low_offering", unit: "bool", period: stated?.period ?? source.period, value: proof ? "true" : null, method: "code" };
  if (at >= 0) drafts[at] = next;
  else drafts.push(next);
}

/**
 * 债项归集（r3 F2，plan 2.3 实际利率）：同一份披露里已确认的融资条款要是同一笔债。各条款所在的单元点名了不同的债项
 * （Tranche A 的票面配 Tranche B 的发行价）时，说不清，这份披露的融资条款全部降为待核实，利率随之待核实，不跨债项混算。
 */
function debtGroup(drafts: FactDraft[], doc: Doc): void {
  const terms = drafts.filter((d) => d.status === "confirmed" && isFinancingKey(d.key));
  const ids = new Set<string>();
  for (const d of terms) for (const id of debtIds(unitOf(d.quote, doc))) ids.add(id);
  if (ids.size <= 1) return;
  for (const d of terms) Object.assign(d, { status: "pending", reason: "debt-mixed", value: null, quote: null, method: "models" });
}

/** 已确认事实的引文所在的完整单元（表格整行、正文那一句）。引文有几行的（浮动利率加上基准那一句）按第一行。 */
function unitOf(quote: string | null, doc: Doc): string {
  const first = (quote ?? "").split("\n")[0] ?? "";
  const at = rowOf(first, doc);
  if (at) return at.row.text;
  const loc = locateSentence(first, doc);
  return loc.ok ? loc.sentence : "";
}

/**
 * 浮动利率只写了加点（返修 r4 F2，plan 2.3"浮动利率按公布时的基准利率"）：两家都报了同一个加点、这一句别的白名单都过了，
 * 再找披露时点的基准利率（confirm.ts#benchmarkOf），总利率 = 基准 + 加点，引文是加点那一句和基准那一句各一行。找不到基准、几个基准对不上的待核实。
 */
function floatingDraft(x: Checked, y: Checked, src: Source): FactDraft {
  const a = benchmarkOf(x.unit ?? "", src.doc, src.filedOn);
  const b = benchmarkOf(y.unit ?? "", src.doc, src.filedOn);
  const base = { key: x.key, period: x.period, unit: defOf(x.key).unit, asOf: x.asOf };
  if (!a.ok || !b.ok || !a.pct.eq(b.pct) || a.sentence !== b.sentence) {
    return { ...base, value: null, quote: null, method: "models", status: "pending", reason: !a.ok ? a.reason : !b.ok ? b.reason : "benchmark-unclear" };
  }
  const total = new Decimal(x.value ?? "0").plus(a.pct);
  return { ...base, value: total.toFixed(Math.max(2, total.decimalPlaces())), quote: `${x.quote ?? ""}\n${a.sentence}`, method: "code+models", status: "confirmed", reason: null };
}

/** 付息频率的写法（半年要先认，免得 semi-annually 里的 annually 当成每年）。 */
const FREQUENCIES: Array<[number, RegExp]> = [
  [2, /\bsemi-?\s?annual(?:ly)?\b|\bhalf-?year(?:ly)?\b|\btwice (?:a|per|each) year\b|\bevery six months\b/gi],
  [4, /\bquarterly\b|\bevery three months\b/gi],
  [12, /\bmonthly\b|\bevery month\b/gi],
  [1, /\bannually\b|\byearly\b|\bannual (?:installments?|payments?|basis)\b|\bonce (?:a|per|each) year\b/gi],
];
function frequenciesIn(text: string): Set<number> {
  const out = new Set<number>();
  let t = text;
  for (const [n, r] of FREQUENCIES) {
    const next = t.replace(r, " ");
    if (next !== t) out.add(n);
    t = next;
  }
  return out;
}
const INTEREST = /\b(interest|coupons?)\b/i;
const PAYABLE = /\b(payable|paid|pay|payments?)\b/i;

/**
 * 付息频率按同一笔债归集（返修 r4 F7，plan 2.3"付息频率按披露，没写按每半年"）：全文每一句写了利息按什么频率付的，
 * 先核对是不是这笔项目融资（confirm.ts#debtProblem；写明公司债、别的项目的不算它的；点名了别的债项的也不算），
 * 再看是不是单义（只有一种频率，没有否定、拟议、转述）。核得到的只有一种频率时写一行已确认的 financing_payments_per_year，
 * 引文是那几句；有对不上的两种，或者有一句说不清是不是这笔债、说不清是哪种，待核实，利率随之待核实；一句都没有的不写，推算时按每半年。
 * 只在这份披露的票面已确认时做（票面没确认就算不出到期收益率，用不到频率）。
 */
function frequencyDraft(drafts: FactDraft[], doc: Doc): FactDraft | null {
  const coupon = drafts.find((d) => d.key === "financing_coupon_pct" && d.status === "confirmed");
  if (!coupon) return null;
  const ids = new Set(drafts.filter((d) => d.status === "confirmed" && isFinancingKey(d.key)).flatMap((d) => [...debtIds(unitOf(d.quote, doc))]));
  const hits = new Map<number, string[]>();
  // 整份披露有几笔债、已确认的条款却没点名是哪一笔：频率归不到这一笔上。
  let unclear = ids.size === 0 && debtIds(doc.flat).size > 1;
  for (const s of allSentences(doc)) {
    const words = withoutDates(s);
    if (!INTEREST.test(words) || !PAYABLE.test(words)) continue;
    const found = frequenciesIn(words);
    if (!found.size) continue;
    const problem = debtProblem(s, doc);
    if (problem === "not-project-financing" || problem === "other-project") continue;
    const mine = debtIds(s);
    if (mine.size && ids.size && [...mine].some((id) => !ids.has(id))) continue;
    const [n] = [...found];
    if (problem || found.size > 1 || n === undefined || NEGATION.test(words) || NOT_FINAL.test(words) || HEDGE.test(s)) {
      unclear = true;
      continue;
    }
    hits.set(n, [...(hits.get(n) ?? []), s]);
  }
  const base = { key: PAYMENTS_PER_YEAR, period: coupon.period, unit: "per_year" as const, asOf: null };
  if (unclear || hits.size > 1) return { ...base, value: null, quote: null, method: "code", status: "pending", reason: unclear ? "frequency-unclear" : "frequency-conflict" };
  const [hit] = [...hits.entries()];
  if (!hit) return null;
  return { ...base, value: String(hit[0]), quote: [...new Set(hit[1])].join("\n"), method: "code", status: "confirmed", reason: null };
}

const unreadDraft = (key: ModelKey, src: Source, reason: string): FactDraft => {
  const def = defOf(key);
  const ends = datesIn(src.doc.flat).filter((d) => d <= src.filedOn && quarterEnd(quarterOf(d)) === d).sort().at(-1);
  return { key, period: def.kind === "terms" || !ends ? quarterOf(src.filedOn) : quarterOf(ends), value: null, unit: def.unit, asOf: null, quote: null, method: "models", status: "pending", reason };
};

/** 用满次数仍没读成：原文里提到的键都记"待核实"；另外两个否决键一律记，读不成的披露不能当作"没有增发、没改条款"。 */
export function unreadFacts(src: Source): FactDraft[] {
  const lines = src.doc.blocks.map((b) => b.text);
  return MODEL_KEY_LIST.filter((k) => (VETO_KEYS as readonly string[]).includes(k) || lines.some((l) => defOf(k).hint.test(l) && (!isFinancingKey(k) || FINANCING_HINT.test(src.doc.flat)))).map((k) => unreadDraft(k, src, "unread"));
}
