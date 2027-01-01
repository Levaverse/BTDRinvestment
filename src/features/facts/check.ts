import Decimal from "decimal.js";
import { datesIn, PERIOD, quarterEnd, quarterOf, quartersIn, validDate, withoutDates } from "./dates";
import { claimProblem } from "./claims";
import { defOf, FINANCING_HINT, isFinancingKey, LARGE_OFFERING, MODEL_KEY_LIST, VETO_KEYS, type FactDraft, type KeyDef, type ModelKey } from "./keys";
import { fold, scaleOf, sumMatches, type Doc, type Table, type TableRow } from "./text";

// 核对模型的输出（plan 4.3）：引用逐字在原文里、看得出日期或行名、数值（连符号）在引用里，引用说的是这个键的主体、期次，
// 肯定地说出了这个值（claims.ts），两家一致才算"确认"；财务数字再和代码解析的表格核对。
export type Entry = { key: ModelKey; value: string | null; unit: string | null; period: string | null; asOf: string | null; quote: string | null };
export type Source = { doc: Doc; filedOn: string };
type Checked = { key: ModelKey; period: string; value: string | null; asOf: string | null; quote: string | null; bad: string | null };

/** 引用里的一个数：sign 为负表示带负号或整个括在括号里；currency 是写明的币种。 */
type Num = { value: Decimal; scaled: boolean; negative: boolean; foreign: boolean };
const NUM = /(\()?\s*(US\$|\$|USD|NOK|EUR|€|SGD|S\$|RMB|CNY|£|GBP)?\s*(\()?\s*(?<![\w.])([-−])?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(thousand|million|billion)?\s*(\))?/gi;
export function numbersIn(text: string): Num[] {
  return [...withoutDates(text).matchAll(NUM)].map((m) => {
    const scale = m[7] ? scaleOf(m[7]) : null;
    const value = new Decimal((m[5] ?? "0").replaceAll(",", "") + (m[6] ?? "")).times(scale ?? 1);
    return { value, scaled: scale !== null, negative: !!m[4] || (!!(m[1] || m[3]) && !!m[8]), foreign: !!m[2] && !/^(US\$|\$|USD)$/i.test(m[2]) };
  });
}

/** 只有数字和单位的引用不算（CR-007）：去掉数字、币种、量词和单位后，还要剩下一个词（日期里的月份、行名都算）。 */
export function hasContext(quote: string): boolean {
  const rest = quote.replace(/US\$|\b(USD|NOK|EUR|thousands?|millions?|billions?|shares?|percent|per cent)\b/gi, " ");
  return /[A-Za-z]{3,}/.test(rest);
}

const dateMatches = (table: Table, col: number, date: string) => table.dates?.[col] === date;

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

/**
 * 值在引用里：正文里按写明的量词算；表格里按表头的单位算，表头没写单位的美元数不认。
 * 先把引用里的数解析成有符号数再比：括号、负号一律是负数；signed 的键再看 neg 里的字眼（"used in""loss"），
 * 和流入的字眼同时出现的说不清方向，不认。magnitude 的键只比大小。大小对、符号不对的记 sign-mismatch。
 */
function valueInQuote(def: KeyDef, value: string, quote: string, at: { table: Table; row: TableRow } | null, endsOn: string | null): string | null {
  if (def.unit === "date") return datesIn(quote).includes(value) ? null : "value-not-in-quote";
  const want = new Decimal(value);
  const magnitude = def.sign === "magnitude";
  const same = (v: Decimal) => (magnitude ? v.abs().eq(want.abs()) : v.eq(want));
  if (at) {
    const scales = def.unit === "usd" ? [at.table.scale] : def.unit === "shares" ? [new Decimal(1), at.table.scale] : [new Decimal(1)];
    if (def.unit === "usd" && at.table.scale === null) return "scale-unknown";
    const cols = at.row.values.flatMap((v, i) => (v !== null && scales.some((s) => s !== null && same(v.times(s))) ? [i] : []));
    if (!cols.length) return "value-not-in-quote";
    // 列的日期认得出来时，数要在这一期的那一列里。
    return at.table.dates && endsOn && !cols.some((c) => dateMatches(at.table, c, endsOn)) ? "period-mismatch" : null;
  }
  const found = numbersIn(quote).filter((n) => !(def.unit === "usd" && n.foreign));
  const words = withoutDates(quote);
  const negWord = def.sign === "signed" && !!def.neg?.test(words);
  const unclear = negWord && POSITIVE_WORDS.test(words);
  const signed = (n: Num): Decimal | null => (n.negative ? n.value.neg() : negWord ? (unclear ? null : n.value.neg()) : n.value);
  const hit = found.some((n) => {
    if (magnitude) return n.value.eq(want.abs());
    const v = signed(n);
    return v !== null && v.eq(want);
  });
  if (hit) return null;
  return found.some((n) => n.value.eq(want.abs())) ? "sign-mismatch" : "value-not-in-quote";
}

const LONGER = /\b(six|nine|twelve) months\b|\b(fiscal )?year(s)? ended\b|\bfull[- ]year\b/i;
const QUARTERLY = /\bthree months\b|\bquarter\b/i;

/** 引用看得出的期间要和说的期间对得上；股数一定要看得出是哪一天的（plan 2.3"事实里记下股数的实际日期"）。 */
function periodProblem(key: ModelKey, def: KeyDef, endsOn: string, period: string, quote: string, at: { table: Table } | null): string | null {
  if (def.kind === "terms") return null;
  if (def.kind === "flow" && LONGER.test(quote) && !QUARTERLY.test(quote)) return "not-quarterly";
  const dates = datesIn(quote);
  const seen = dates.length ? dates : at ? (at.table.dates ?? at.table.headDates) : [];
  if (seen.length) return seen.includes(endsOn) ? null : "period-mismatch";
  const quarters = quartersIn(quote);
  if (key !== "shares_outstanding" && quarters.length) return quarters.includes(period) ? null : "period-mismatch";
  return key === "shares_outstanding" ? "quote-no-date" : null;
}

const FLOATING = /\b(SOFR|LIBOR|EURIBOR|NIBOR|floating|variable rate|benchmark)\b/i;
const ALL_IN = /\b(all-in|initial(ly)?|currently|equal(s|ing)? to|equivalent to)\b/i;

/** 条款的写法核对（plan 2.3）：浮动利率没写出总利率的不用。交付、增发这类是非在 claims.ts 里核对。 */
function wordingProblem(key: ModelKey, quote: string): string | null {
  if (key === "financing_coupon_pct" && FLOATING.test(quote) && !ALL_IN.test(quote)) return "floating-rate";
  return null;
}

export function checkEntry(e: Entry, src: Source): Checked | null {
  if (e.value === null) return null;
  const def = defOf(e.key);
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
  const bad =
    periodProblem(e.key, def, endsOn, period, quote, at) ??
    (def.unit === "bool" ? null : valueInQuote(def, value, quote, at, def.kind === "terms" ? null : endsOn)) ??
    claimProblem(def, value, quote, src.doc) ??
    wordingProblem(e.key, quote);
  return bad ? fail(bad) : out;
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

/** 财务数字和代码解析的表格核对：合计要等于分项之和；模型的数要在同名的行里出现。 */
function tableProblem(key: ModelKey, value: string, asOf: string | null, doc: Doc): { status: "pending" | "void"; reason: string } | "checked" | null {
  const label = defOf(key).row;
  if (!label) return null;
  let rows = 0;
  let matched = false;
  for (const t of doc.tables) {
    for (const [i, r] of t.rows.entries()) {
      if (!r.values.length || !label.test(r.label)) continue;
      if (/^total /i.test(r.label) && sumMatches(t, i) === false) return { status: "void", reason: "sum-mismatch" };
      rows += 1;
      const mapped = t.dates !== null && asOf !== null && t.dates.includes(asOf);
      matched ||= t.scale !== null && r.values.some((v, c) => v !== null && v.times(t.scale ?? 1).eq(value) && (!mapped || dateMatches(t, c, asOf)));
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
    if (!x || !y || !same(x.value, y.value)) out.push(draft("pending", "models-disagree"));
    else if (x.bad || y.bad) out.push(draft("void", x.bad ?? y.bad));
    else if (defOf(any.key).kind === "instant" && x.asOf !== y.asOf) out.push(draft("pending", "models-disagree"));
    else {
      const t = tableProblem(any.key, any.value as string, any.asOf, src.doc);
      if (t === null) out.push(draft("confirmed", null));
      else if (t === "checked") out.push(draft("confirmed", null, "code+models"));
      else out.push(draft(t.status, t.reason, "code+models"));
    }
  }
  // 证据不足：放不下、没送读的段落里提到的键，已确认的"没有"降为待核实（没读到的部分可能正好有）；"有"是引文直接支持的，保留。
  for (const d of out) {
    if (dropped.has(d.key) && d.status === "confirmed" && d.unit === "bool" && d.value === "false") Object.assign(d, { status: "pending", reason: "text-too-long", value: null, quote: null, method: "models" });
  }
  offeringRule(out);
  for (const key of VETO_KEYS) {
    if (dropped.has(key) && !out.some((d) => d.key === key)) out.push(unreadDraft(key, src, "text-too-long"));
  }
  return out;
}

/**
 * 大额低价增发（plan 2.3、2.4 R4）：公告了公开增发或可转债，或一季随市增发净筹超过 1 亿美元，就是"有"，不管模型另外怎么说。
 * R3 的"其他增发"（other_offering）另记，它只在自己已确认的引文写明公开增发或可转债时才算这一类；普通股私募不算。
 */
const LARGE_ATM_USD = "100000000";
function offeringRule(drafts: FactDraft[]): void {
  const proof = drafts.find(
    (d) => d.status === "confirmed" && ((d.key === "other_offering" && d.value === "true" && LARGE_OFFERING.test(d.quote ?? "")) || (d.key === "atm_quarter_net_usd" && new Decimal(d.value ?? 0).gt(LARGE_ATM_USD))),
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
