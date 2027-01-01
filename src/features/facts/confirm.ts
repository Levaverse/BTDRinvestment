import { datesIn, quarterOf, quartersIn, withoutDates } from "./dates";
import type { ModelKey } from "./keys";
import { fold, type Doc } from "./text";
import { allSentences } from "./unit";

// 确认条件的白名单（plan 2.2–2.4、4.3，docs/wiring.md"事实键"）：每个事实键必须同时满足的几条写在下面的 CONFIRM 表里，
// 这是唯一的数据源。check.ts 按它核对每一家模型的每一条引文；任何一条不满足就"待核实"（条件按不满足），两家一样也不能越过。
// 表里的说法是"要有什么"，不是"不能有什么"：没列到的写法一律不确认。几处"不算"的字眼（否定、将来时、机械完工）
// 只用来在满足了白名单的分句里再排除，不会让本来不确认的变成确认。
//
// 分句：先按句号、分号分句，再在", and"", but"", while"这类带逗号的连接处切开。
// 主体、期次、事件、数值和它的说法都要落在同一个分句里；Tydal 可以写在同一句的别的分句里，前提是这一句没提别的项目。
//
// 返修 r3：核对的对象不是模型给的引文，而是引文在原文里所在的完整句子（unit.ts#locateSentence；表格是整行加表头）。
// 这一句还要"单义"（unitProblem）：只有一个期次、一个债项、一个发行类别、一个期间、一个数；有拿不准的字眼（不实、传言、
// respectively）也不算。否定（false）要否定的对象和键的对象完全一致（deniedCats），全文别处也不能有相反的证据。

export type Subject =
  /** Tydal（挪威）项目：分句里写 Tydal 或挪威，或同一句写了、且这一句没提别的项目。 */
  | "tydal"
  /** Tydal 项目融资的某一笔债：引文写明 Tydal；或写了债项（Notes A、the notes、the project financing），且整份披露只有这一笔债、没提别的项目和公司债。 */
  | "project-debt"
  /** 随市增发：分句里写 at-the-market 或 ATM。 */
  | "atm"
  /** 公司本身，不另核主体。 */
  | "company";

/** 数值形态：amount 是美元金额（正文要带美元符号，表格按表头单位）；percent 要写成百分数；count 是整数个数；date 是写全的日期。 */
export type Form = "bool" | "amount" | "percent" | "count" | "shares" | "date";

/** 来源位置：cash-flow-operating 要在现金流量表经营部分有这一行；class-a-and-v 要写明覆盖 A 类与 V 类。 */
export type Place = "cash-flow-operating" | "class-a-and-v";

/** 期间：three-months 只认三个月（单季）的数；as-of 是某一天的余额，要看得出日期；terms 是条款和是非。 */
export type Span = "three-months" | "as-of" | "terms";

export type Rule = {
  subject: Subject;
  /** 一期、二期：分句里要写出是哪一期。 */
  phase?: 1 | 2;
  form: Form;
  span: Span;
  place?: Place;
  /** 数值键：数所在的分句里都要有的说法（表格里对行名）。 */
  says?: RegExp[];
  /** 数值键：数所在的分句里有它就不算（余额之于变动、实际利率之于票面）。 */
  notSays?: RegExp;
  /** 是非键为 true：分句里要有的事件说法。 */
  yes?: RegExp;
  /** 是非键为 true：同一分句里还要有的对象（发行类别等）。随市增发的字眼先去掉再找，除非主体就是随市增发。 */
  object?: RegExp;
  /** 分句里没有随市增发字眼时，也认的对象（泛泛的"发行股份"）。 */
  orObject?: RegExp;
  /** 事件说法所在的分句里有它就不算（机械完工、验收测试）。 */
  except?: RegExp;
  /** 公告类事件：公告了"拟议的"增发也是公告了，"拟议"不排除。 */
  announcement?: true;
  /**
   * 是非键为 false：直接否定这个事件本身。by 是这个键自己的否定句式；没有 by 的用 DENY 的三种句式（"no … was announced"
   * "did not announce …""there were no …"），被否定的对象按并列的各项拆开（deniedCats），每一项只能是一个发行类别或泛指的增发，
   * 各项合起来要覆盖 need 的每一个类别；generic 为 true 时泛指的增发（"no offering of securities"）也算覆盖。
   */
  deny?: { by?: RegExp; need?: Cat[]; generic?: boolean };
  /** 单元里只许出现这些发行类别（是非键为 false 时不看，否定的对象另按 deny 核对）。 */
  categories?: Cat[];
  /** 单元里有它就说不清是哪件事（开票、押金和收款并列）。 */
  mixed?: RegExp;
};

/** 发行类别。atm-new 是新设或扩大的随市增发（只在否定的对象里用）。 */
export type Cat = "public" | "convertible" | "placement" | "atm" | "atm-new";

const TYDAL = /\b(tydal|norway|norwegian)\b/i;
/** 别的项目、场地：首字母大写的名字加 project/site/data center/campus，或已知的别处场地。只用来排除，不用来确认。 */
const NAMED_SITE = /\b([A-Z][A-Za-z]+) (project|site|data cent(?:er|re)|campus|mine|farm)s?\b/g;
const NOT_A_NAME = new Set(["Tydal", "The", "This", "That", "These", "Our", "Its", "Each", "Such", "Any", "Norway", "Norwegian", "Phase", "Project", "A", "An"]);
const KNOWN_SITES = /\b(texas|rockdale|ohio|massillon|tennessee|knoxville|kentucky|alabama|ethiopia|bhutan|jigmeling|gedu|clarington|ontario|canada|malaysia|sandnessj\w*|molde)\b/i;
export function namesOtherSite(text: string): boolean {
  if (KNOWN_SITES.test(text)) return true;
  return [...text.matchAll(NAMED_SITE)].some((m) => !NOT_A_NAME.has(m[1] ?? ""));
}
/** 公司层面的债：可转债、可交换债、公司优先票据。它们的条款不是 Tydal 项目融资。 */
export const CORPORATE_DEBT = /\b(convertible|exchangeable|corporate (notes?|bonds?|debt)|senior (unsecured |secured )?notes?)\b/i;
const DEBT_ITEM = /\b(notes?|loans?|facilit(y|ies)|financing|bonds?|credit agreement|debt)\b/i;
/** 带编号的债项（Notes A、Tranche B、Facility 2）：同一份披露里有两笔以上时，没写 Tydal 的引文说不清是哪一笔。 */
const LABELLED_DEBT = /\b([Nn]otes|[Ss]eries|[Tt]ranche|[Ff]acility|[Ll]oan) ([A-Z]|\d{1,2})\b/g;
const PHASE = { 1: /\b(phase (1|one|i)|first phase)\b/i, 2: /\b(phase (2|two|ii)|second phase)\b/i } as const;
const ATM = /\b(at-the-market|ATM)\b/i;
const ATM_PHRASES = /\b(at-the-market|ATM)( equity)?( offerings?| programs?| facilit(y|ies)| sales agreements?)?|\b(equity distribution|at-the-market sales|sales) agreements?\b/gi;

export const NEGATION = /\b(not|no|never|none|neither|nor|without|yet to)\b|n['’]t\b/i;
/** 事件（是非）：计划、预期、将来时、条件句都不是"已经发生"；"按计划推进""基本完工"也不算（plan 2.3"一期正式交付"）。 */
const NOT_YET = /\b(will|shall|expect\w*|plan(s|ned)?|intend\w*|anticipat\w*|schedul\w*|target\w*|propos\w*|potential(ly)?|may|might|could|would|should|if|unless|subject to|pending|on track|to be|estimat\w*|forecast\w*|guidance|outlook)\b/i;
/** 增发的公告常写成"公告拟议的公开增发"（a proposed public offering）：公告本身已经发生，"拟议"不排除。 */
const OFFER_NOT_YET = /\b(will|shall|expect\w*|plan(s|ned)?|intend\w*|anticipat\w*|schedul\w*|target\w*|potential(ly)?|may|might|could|would|should|if|unless|subject to|to be|estimat\w*|forecast\w*)\b/i;
/** 条款数字：约定好的条款常写成将来时（"will mature"），不算问题；拟议、意向、条件句、预期不算定下来的条款。 */
const NOT_FINAL = /\b(propos\w*|indicative|non-binding|potential(ly)?|contemplat\w*|preliminary|may|might|could|would|should|if|unless|expect\w*|anticipat\w*|intend\w*|plan(s|ned)?|target\w*)\b/i;
/** 报表数字：预期、指引、目标不是实际数。 */
const NOT_ACTUAL = /\b(will|expect\w*|anticipat\w*|estimat\w*|forecast\w*|guidance|outlook|project(ed|ions?)|target\w*|plan(s|ned)?|may|might|could|would)\b/i;
/** 交付的事件说法里排除的：机械完工、基本完工、验收测试、临时验收、准备交付。 */
const NOT_DELIVERY = /\b(mechanical(ly)? complet\w*|substantial(ly)? complet\w*|acceptance test\w*|accepted for test\w*|provisional(ly)? accept\w*|ready for (delivery|acceptance|handover)|commissioning)\b/i;

// ---- 事件说法（是非键为 true 时，分句里要有的）----
/** plan 2.3：已交付、已验收、已起租；另认投入运营。"accepted"要有助动词（was accepted、has been delivered and accepted）。 */
const DELIVERED = /\b(has|have|had|was|were|been|be|is|are)\b[^.;]{0,25}\b(delivered|handed over|accepted)\b|\b(delivery|handover|final acceptance|customer acceptance)\b[^.;]{0,25}\b(was|were|has been|have been)\s+(completed|achieved|received)\b|\b(lease|rent(al)?)( term| payments?)?\b[^.;]{0,20}\b(commenced|began|started)\b|\bcommencement of (the )?(lease|rent)\b[^.;]{0,20}\b(occurred|was achieved)\b|\bplaced in(to)? (service|operation)\b|\b(began|commenced|started) (commercial )?operations?\b/i;
const OFFER_EVENT = /\b(announc\w*|launch\w*|commenc\w*|priced|pricing|entered into|complet(ed|ion)|closed|closing|agreed to (issue|sell)|issued|filed)\b/i;
const OFFER_LARGE = /\b(public offering|underwritten (public )?offering|registered direct offering|convertible|exchangeable)\b/i;
/** R3 的"其他增发"：随市增发以外的股份或可转债发行。分句里提到随市增发时，只认写明的类别，不认泛泛的"发行股份"。 */
const OFFER_OTHER = /\b(public offering|underwritten|registered direct|private placement|PIPE|convertible|exchangeable)\b/i;
const OFFER_GENERIC = /\b(offering|issuance|sale) of [^.;]{0,40}\b(ordinary shares|shares|notes|securities)\b/i;

// ---- 否定（是非键为 false 时）：直接否定事件本身的三种句式，被否定的对象放在 obj 里 ----
const DENY_VERBS = "announc\\w*|launch\\w*|commenc\\w*|conduct\\w*|complet\\w*|undert\\w*|made|make|filed|file|entered into|enter into|issued|issue|increas\\w*|expand\\w*|upsiz\\w*|amend\\w*|received|receive|collected|collect";
const DENY = [
  new RegExp(`\\b(?:no|not any)\\b(?<obj>[^;]{0,120}?)\\b(?:was|were|has been|have been|had been)\\s+(?:${DENY_VERBS})\\b`, "i"),
  new RegExp(`\\b(?:did not|didn['’]t|has not|hasn['’]t|have not|haven['’]t|had not)\\s+(?:${DENY_VERBS})\\s+(?<obj>[^;]{0,120})`, "i"),
  new RegExp(`\\bthere (?:was|were|has been|have been|had been) no\\b(?<obj>[^;]{0,120})`, "i"),
];

// ---- 否定的对象：按并列的各项拆开，每一项只能由这些词组成，且只是一个发行类别（或泛指的增发）----
const CATS: Array<[Exclude<Cat, "atm-new">, RegExp]> = [
  ["public", /\b(public offerings?|underwritten|registered direct)\b/i],
  ["convertible", /\b(convertible|exchangeable)\b/i],
  ["placement", /\b(private placements?|private offerings?|PIPE)\b/i],
  ["atm", /\b(at-the-market|ATM)\b/i],
];
/** 一段文字里提到的发行类别。 */
export const categoriesIn = (text: string): Set<Cat> => new Set(CATS.filter(([, r]) => r.test(text)).map(([c]) => c));
const NEWER = /\b(new|increas\w*|expan\w*|upsiz\w*|additional|larger)\b/i;
const ITEM_WORDS = new Set(
  ("offering offerings notes note bonds bond debentures debenture shares share ordinary securities equity debt issuance issuances issue issues " +
    "program programs programme programmes expansion expansions agreement agreements sales sale facility public underwritten registered direct " +
    "private placement placements pipe convertible exchangeable senior at-the-market atm new increased increase expanded upsized additional larger " +
    "of other further existing amendment amendments to its our the a an any").split(" "),
);
/** 泛指的增发：没有限定类别的"offering""offering of securities""equity offering"。 */
const GENERIC_ITEM = /^(?:(?:other|further|new) )?(?:(?:equity|debt|securities|share) )?(?:offerings?|issuances?)(?: of (?:(?:equity|debt|ordinary|new) )?(?:securities|shares))?$/i;
const TRAILING_TIME = /\s+(?:during|in|for|since|through|as of|by the company|by us)\b.*$/i;

/**
 * 被否定的对象覆盖了哪些类别；拆不成"每项一个类别"的（"public offering of convertible notes"、"private offering of securities"
 * 以外带限定词的、夹着金额或别的字眼的）返回 null，不算否定了这个键的对象。
 */
export function deniedCats(obj: string): Set<Cat | "generic"> | null {
  const items = obj.replace(TRAILING_TIME, "").split(/\s*,\s*|\s+(?:or|nor|and)\s+/).map((x) => x.trim().replace(/^(?:a|an|the|any|its|our)\s+/i, "")).filter(Boolean);
  if (!items.length) return null;
  const out = new Set<Cat | "generic">();
  for (const item of items) {
    const words = item.toLowerCase().match(/[a-z0-9][a-z0-9$.,-]*/g) ?? [];
    if (!words.length || words.some((w) => !ITEM_WORDS.has(w))) return null;
    if (GENERIC_ITEM.test(item)) {
      out.add("generic");
      continue;
    }
    const cats = [...categoriesIn(item)];
    if (cats.length !== 1) return null;
    out.add(cats[0] === "atm" && NEWER.test(item) ? "atm-new" : (cats[0] as Cat));
  }
  return out;
}

const NEG_STATE = (words: string) => new RegExp(`\\b(?:has|have|had) not (?:yet )?been (?:${words})\\b|\\b(?:was|were|is|are) not (?:yet )?(?:${words})\\b|\\bnot yet (?:been )?(?:${words})\\b`, "i");

const CHANGE = /\b(change[sd]?|increase[sd]?|decrease[sd]?|\(increase\)|\(decrease\))\b/i;
/** 收到租金：收款动词直接落在租金（或租赁付款）上——"rent … was received""received the rent"。 */
const RENT_PAID = /\b(rent|rental payments?|lease payments?)\b(?:\s+[\w-]+){0,4}?\s+(?:was|were|has been|have been|had been)\s+(?:received|collected)\b|\b(?:received|collected)\s+(?:the\s+|all\s+|full\s+)?(?:[\w-]+\s+){0,2}?(?:rent|rental payments?|lease payments?)\b/i;
/** 开票、押金、应收、预收和收款写在同一句：说不清收到的是不是租金。 */
const RENT_MIXED = /\b(deposits?|invoic\w*|bill(ed|ing|s)?|accru\w*|receivables?|prepa\w*|advances?)\b/i;

/**
 * 每个事实键的确认条件。数值键的 says 要和数落在同一个分句里；是非键的 yes、object 要和主体、期次落在同一个分句里。
 * period 由 span 定：three-months 只认写明三个月、单季的引文或表格列；as-of 要有日期。
 */
export const CONFIRM = {
  phase1_delivered: { subject: "tydal", phase: 1, form: "bool", span: "terms", yes: DELIVERED, except: NOT_DELIVERY, deny: { by: NEG_STATE("delivered|handed over|accepted") } },
  phase2_delivered: { subject: "tydal", phase: 2, form: "bool", span: "terms", yes: DELIVERED, except: NOT_DELIVERY, deny: { by: NEG_STATE("delivered|handed over|accepted") } },
  phase1_delay_days: { subject: "tydal", phase: 1, form: "count", span: "terms", says: [/\bdelay\w*\b/i, /\bdays?\b/i] },
  lc_effective: {
    subject: "tydal", form: "bool", span: "terms", object: /\bletters? of credit\b/i,
    yes: /\b(became|become|becomes|is|was|has been|have been|are|were|now)\b[^.;]{0,15}\b(effective|issued|in effect|in place)\b/i,
    deny: { by: NEG_STATE("issued|effective|in effect") },
  },
  rent_full_quarters: { subject: "tydal", form: "count", span: "terms", says: [/\b(full|complete) (fiscal )?quarters?\b/i, /\b(rent|rental|lease)\b/i] },
  tydal_rent_income_usd: { subject: "tydal", form: "amount", span: "three-months", says: [/\b(rental|lease|rent) (income|revenues?)\b/i] },
  tydal_rent_received: {
    subject: "tydal", form: "bool", span: "terms", object: /\b(rent|rental|lease payments?)\b/i, yes: RENT_PAID, mixed: RENT_MIXED,
    deny: { by: NEG_STATE("received|collected") },
  },
  tydal_rent_receivable_increase_usd: { subject: "tydal", form: "amount", span: "three-months", says: [/\brent(al)? receivables?\b/i, CHANGE], notSays: /\bbalances?\b/i },
  financing_disclosed_rate_pct: { subject: "project-debt", form: "percent", span: "terms", says: [/\beffective (annual )?(interest )?(rate|cost|yield)\b/i] },
  financing_coupon_pct: { subject: "project-debt", form: "percent", span: "terms", says: [/\b(interest at|bears? (an )?interest|interest rate|coupon|per annum)\b/i], notSays: /\beffective\b/i },
  financing_issue_price_pct: { subject: "project-debt", form: "percent", span: "terms", says: [/\b(issue price|issued at|offering price)\b/i] },
  financing_fees_usd: { subject: "project-debt", form: "amount", span: "terms", says: [/\b(fees|expenses|discounts?|commissions?)\b/i] },
  financing_principal_usd: { subject: "project-debt", form: "amount", span: "terms", says: [/\bprincipal\b/i] },
  financing_net_proceeds_usd: { subject: "project-debt", form: "amount", span: "terms", says: [/\bnet proceeds\b/i] },
  financing_maturity: { subject: "project-debt", form: "date", span: "terms", says: [/\b(matur\w*|due)\b/i] },
  financing_total_usd: { subject: "project-debt", form: "amount", span: "terms", says: [/\b(financ\w*|loans?|facilit(y|ies)|borrow\w*)\b/i] },
  year10_unpaid_pct: { subject: "project-debt", form: "percent", span: "terms", says: [/\b(balloon|year 10|tenth|10th|unpaid|remaining|outstanding)\b/i] },
  financing_terms_changed: {
    subject: "project-debt", form: "bool", span: "terms",
    yes: /\b(terminat\w*|withdr[ae]wn?|amend\w*|modif\w*|changed|revised|cancel\w*|repriced)\b/i,
    deny: { by: /\b(remain(s|ed)?|are|were|is|was)\s+unchanged\b|\b(has|have|had) not been (amended|modified|changed|terminated|withdrawn|revised|cancel\w*)\b|\b(was|were) not (amended|modified|changed|terminated|withdrawn|revised|cancel\w*)\b|\bthere (were|was|have been|has been) no (amendments?|changes?|modifications?)\b/i },
  },
  large_low_offering: {
    subject: "company", form: "bool", span: "terms", yes: OFFER_EVENT, object: OFFER_LARGE, announcement: true,
    categories: ["public", "convertible"], deny: { need: ["public", "convertible"], generic: true },
  },
  other_offering: {
    subject: "company", form: "bool", span: "terms", yes: OFFER_EVENT, object: OFFER_OTHER, orObject: OFFER_GENERIC, announcement: true,
    categories: ["public", "convertible", "placement"], deny: { need: ["public", "convertible", "placement"], generic: true },
  },
  offering_announced_on: { subject: "company", form: "date", span: "terms", says: [/\b(announc\w*|launch\w*|priced|pricing)\b/i, OFFER_OTHER], categories: ["public", "convertible", "placement"] },
  atm_quarter_net_usd: { subject: "atm", form: "amount", span: "three-months", says: [/\b(net proceeds|raised)\b/i], categories: ["atm"] },
  atm_existing_program_usd: { subject: "atm", form: "amount", span: "terms", says: [/\b(aggregate|up to|program|sales agreement)\b/i], categories: ["atm"] },
  atm_new_or_expanded: {
    subject: "atm", form: "bool", span: "terms",
    yes: /\b(entered into|filed|announced|established|launched|increased|expanded|upsized|amended)\b/i, object: /\b(new|increas\w*|expan\w*|upsiz\w*|additional|larger)\b/i,
    categories: ["atm"], deny: { need: ["atm-new"] },
  },
  current_assets_usd: { subject: "company", form: "amount", span: "as-of", says: [/\btotal current assets\b/i] },
  current_liabilities_usd: { subject: "company", form: "amount", span: "as-of", says: [/\btotal current liabilities\b/i] },
  shares_outstanding: { subject: "company", form: "shares", span: "as-of", place: "class-a-and-v", says: [/\bshares\b/i, /\boutstanding\b/i] },
  unrestricted_cash_usd: { subject: "company", form: "amount", span: "as-of", says: [/\bcash and cash equivalents\b/i], notSays: /\b(and|including|plus) restricted cash\b/i },
  operating_cash_flow_usd: { subject: "company", form: "amount", span: "three-months", says: [/\b(operating activities|operating cash flows?)\b/i] },
  deferred_revenue_change_usd: { subject: "company", form: "amount", span: "three-months", place: "cash-flow-operating", says: [/\bdeferred revenues?\b/i, CHANGE], notSays: /\bbalances?\b/i },
  capex_usd: { subject: "company", form: "amount", span: "three-months", says: [/\b(capital expenditures?|purchases? of (property|plant|equipment|mining (machines|rigs)))\b/i] },
  digital_asset_proceeds_usd: { subject: "company", form: "amount", span: "three-months", says: [/\bproceeds\b/i, /\b(digital assets?|cryptocurrenc\w*|bitcoins?|BTC)\b/i] },
  interest_expense_usd: { subject: "company", form: "amount", span: "three-months", says: [/\binterest expenses?\b/i] },
  maintenance_capex_usd: { subject: "company", form: "amount", span: "three-months", says: [/\bmaintenance\b/i, /\b(capital|capex|expenditures?)\b/i] },
  revenue_usd: { subject: "company", form: "amount", span: "three-months", says: [/\brevenues?\b/i], notSays: /\b(cost of revenues?|deferred revenues?|rental revenues?)\b/i },
  gross_profit_usd: { subject: "company", form: "amount", span: "three-months", says: [/\bgross (profit|loss|\(loss\))/i] },
  ai_cloud_gross_profit_usd: { subject: "company", form: "amount", span: "three-months", says: [/\b(AI cloud|HPC)\b/i, /\bgross (profit|loss|\(loss\))/i] },
} as const satisfies Record<ModelKey, Rule>;

export const ruleOf = (key: ModelKey): Rule => CONFIRM[key];

// ---- 分句 ----
export type Clause = { text: string; words: string; sentence: string };
const SENTENCE = /(?<=[.;!?])\s+(?=[A-Z(“"'])|;\s*/;
const CLAUSE = /,\s*(?:and|but|while|whereas|although|though|however)\s+|\s+(?:while|whereas|although)\s+/i;
export function clausesOf(quote: string): Clause[] {
  return quote.split(SENTENCE).flatMap((sentence) => sentence.split(CLAUSE).filter((t) => t.trim()).map((text) => ({ text, words: withoutDates(text), sentence: withoutDates(sentence) })));
}

// ---- 主体 ----
function tydalBound(c: Clause): boolean {
  return TYDAL.test(c.words) || (TYDAL.test(c.sentence) && !namesOtherSite(c.sentence));
}
/**
 * project-debt，按分句所在的那一句核对：
 *   1. 写明可转债、公司优先票据的，不是项目融资；写了别的项目的，不是 Tydal；写明 Tydal 或挪威的，算。
 *   2. 没写 Tydal 的，整份披露不能提到别的项目（否则说不清是哪个项目的债）。
 *   3. 写明"项目融资"（project financing、project loan）的，算：它不会是公司层面的可转债。
 *   4. 只写了债项（Notes A、the notes）的，整份披露还不能提到公司债、不能有两笔以上带编号的债，才算这一笔。
 * 第 4 条没有要求全文写出 Tydal：锁定场景 facts-rates 的披露只写"Notes A: …"，计划 4.3 要求它得出预期利率（见决策记录）。
 * 返修 r3（债项归集）：一句里写了两笔债（Tranche A 和 Tranche B）的，说不清；整份披露有两笔以上可区分的债（debtIds）时，
 * 这一句要写明是哪一笔，写了 Tydal 也一样。同一份披露里用来算利率的各条款是不是同一笔，由 check.ts#debtGroup 再核。
 */
const PROJECT_DEBT = /\bproject[- ](financ\w*|loans?|facilit(y|ies)|debt|notes?|bonds?)\b/i;
const ORDINAL_DEBT = /\b(first|second|third|initial|additional|term|bridge|revolving|construction|mezzanine|junior|subordinated)\s+(tranches?|series|notes?|loans?|facilit(?:y|ies)|bonds?)\b/gi;
const debtNoun = (w: string) => w.toLowerCase().replace(/ies$/, "y").replace(/(?<!serie)s$/, "");
/** 一段文字里点名的债项：带编号的（Notes A、Tranche 2）和带限定词的（term loan、second tranche）。 */
export function debtIds(text: string): Set<string> {
  return new Set([
    ...[...text.matchAll(LABELLED_DEBT)].map((m) => `${debtNoun(m[1] ?? "")} ${m[2] ?? ""}`),
    ...[...text.matchAll(ORDINAL_DEBT)].map((m) => `${(m[1] ?? "").toLowerCase()} ${debtNoun(m[2] ?? "")}`),
  ]);
}
export function debtProblem(sentence: string, doc: Doc): string | null {
  if (CORPORATE_DEBT.test(sentence)) return "not-project-financing";
  if (namesOtherSite(sentence)) return "other-project";
  const mine = debtIds(sentence);
  const all = debtIds(doc.flat);
  if (mine.size > 1) return "multiple-debts";
  if (TYDAL.test(sentence)) return all.size > 1 && mine.size === 0 ? "debt-unclear" : null;
  if (!DEBT_ITEM.test(sentence) || namesOtherSite(doc.flat)) return "debt-unclear";
  if (all.size > 1) return "debt-unclear";
  if (PROJECT_DEBT.test(sentence)) return null;
  return CORPORATE_DEBT.test(doc.flat) ? "debt-unclear" : null;
}
export function subjectProblem(rule: Rule, c: Clause, doc: Doc): string | null {
  switch (rule.subject) {
    case "tydal":
      return tydalBound(c) ? null : namesOtherSite(c.sentence) ? "other-project" : "subject-unclear";
    case "project-debt":
      return debtProblem(c.sentence, doc);
    case "atm":
      return ATM.test(c.words) ? null : "subject-unclear";
    default:
      return null;
  }
}
const phaseProblem = (rule: Rule, c: Clause): string | null => (rule.phase && !PHASE[rule.phase].test(c.words) ? "phase-mismatch" : null);

/**
 * 数值键：这个分句里的说法、主体、期次、是不是定下来的或实际数。said 是对说法的文字：正文是分句本身，
 * 表格是行名；行名已经按 keys.ts 的 row 对上的传 null，不再对 says。
 */
export function clauseProblem(rule: Rule, c: Clause, doc: Doc, said: string | null): string | null {
  if (said !== null && rule.says && !rule.says.every((r) => r.test(said))) return "not-stated";
  if (rule.notSays?.test(said ?? c.words)) return "not-stated";
  const subject = subjectProblem(rule, c, doc) ?? phaseProblem(rule, c);
  if (subject) return subject;
  if (rule.span === "terms") return NEGATION.test(c.words) ? "negated" : NOT_FINAL.test(c.words) ? "not-final" : null;
  return NOT_ACTUAL.test(c.words) ? "not-actual" : null;
}

// ---- 是非 ----
const objectText = (rule: Rule, words: string) => (rule.subject === "atm" ? words : words.replace(ATM_PHRASES, " "));

/** 一个分句是否肯定地说出了这件事；返回 null 表示是，否则返回卡在哪一步。 */
function affirmProblem(rule: Rule, c: Clause, doc: Doc): string | null {
  if (!rule.yes?.test(c.words) || rule.except?.test(c.words)) return "not-explicit";
  const subject = subjectProblem(rule, c, doc) ?? phaseProblem(rule, c);
  if (subject) return subject;
  if (rule.object) {
    const text = objectText(rule, c.words);
    const loose = !!rule.orObject && !ATM.test(c.words) && rule.orObject.test(text);
    if (!rule.object.test(text) && !loose) return "not-explicit";
  }
  if (NEGATION.test(c.words)) return "negated";
  if ((rule.announcement ? OFFER_NOT_YET : NOT_YET).test(c.words)) return "not-yet";
  return null;
}
const STEPS = ["not-explicit", "subject-unclear", "other-project", "not-project-financing", "debt-unclear", "multiple-debts", "phase-mismatch", "negated", "not-yet"];

/** 否定的对象与键的对象完全一致：各项都是单一类别或泛指的增发，合起来覆盖 need 的每一个类别（r3 F3）。 */
function coversKey(rule: Rule, obj: string): boolean {
  const need = rule.deny?.need ?? [];
  if (!need.length) return true;
  const cats = deniedCats(obj);
  if (!cats) return false;
  return (!!rule.deny?.generic && cats.has("generic")) || need.every((c) => cats.has(c));
}
function denies(rule: Rule, c: Clause, doc: Doc): boolean {
  const deny = rule.deny;
  if (!deny) return false;
  if (deny.by) {
    if (!deny.by.test(c.words)) return false;
    // 自己的否定句式（没交付、没收到）：否定的对象（信用证、租金）也要在这个分句里。
    if (rule.object && !rule.object.test(c.words)) return false;
  } else if (!DENY.some((d) => { const m = d.exec(c.words); return !!m && coversKey(rule, m.groups?.obj ?? ""); })) return false;
  return !(subjectProblem(rule, c, doc) ?? phaseProblem(rule, c));
}

/** 否决键在全文别处被提到（哪怕只是风险提示）：只凭一句"没有"不能确认 false（r3 F3"核对原披露是否有相反证据"）。 */
const CHANGED = /\b(terminat\w*|withdr[ae]wn?|amend\w*|modif\w*|changed|revised|cancel\w*|repriced)\b/i;
const MENTIONS: Partial<Record<ModelKey, (s: string) => boolean>> = {
  large_low_offering: (s) => OFFER_LARGE.test(s),
  other_offering: (s) => OFFER_OTHER.test(s.replace(ATM_PHRASES, " ")),
  atm_new_or_expanded: (s) => ATM.test(s) && (NEWER.test(s) || /\bamend\w*/i.test(s)),
  financing_terms_changed: (s) => DEBT_ITEM.test(s) && CHANGED.test(s),
};

/**
 * 是非键（text 是引文所在的完整句子）：true 要有一个分句肯定地说出这件事；false 要有一个分句直接否定这件事本身，
 * 这一句里没有肯定它的分句，全文别的句子也没有肯定它（contradicted），否决键在别处也没被提到（doc-mentions）。
 */
export function boolProblem(key: ModelKey, value: string, text: string, doc: Doc): string | null {
  const rule = ruleOf(key);
  const cs = clausesOf(text);
  const reasons = cs.map((c) => affirmProblem(rule, c, doc));
  if (value === "true") {
    if (reasons.includes(null)) return null;
    return reasons.reduce<string>((best, r) => (STEPS.indexOf(r ?? "") > STEPS.indexOf(best) ? (r ?? best) : best), "not-explicit");
  }
  if (reasons.includes(null)) return "contradicted";
  if (!cs.some((c) => denies(rule, c, doc))) return "not-denied";
  const unit = fold(text);
  const others = allSentences(doc).filter((x) => fold(x) !== unit);
  if (others.some((x) => clausesOf(x).some((c) => affirmProblem(rule, c, doc) === null))) return "contradicted";
  return others.some((x) => MENTIONS[key]?.(x)) ? "doc-mentions" : null;
}

// ---- 单义（r3）：一个完整单元只说一件事 ----
/** 拿不准的说法：转述、传言、更正、否认、是否、分别（respectively）。 */
const HEDGE = /\b(incorrect(ly)?|inaccurate(ly)?|untrue|false(ly)?|erroneous(ly)?|mistaken(ly)?|rumou?rs?|rumou?red|speculat\w*|alleg\w*|purported(ly)?|reportedly|whether|den(y|ies|ied)|contrary|retract\w*|correct(ed|ion|ions)|(statement|report|claim|suggestion|assertion)s? that|(reported|claimed|stated|suggested) that|is (not )?true that)\b/i;
const LENGTHS = /\b(three|six|nine|twelve) months\b|\bquarters? ended\b|\b(?:fiscal )?years? ended\b|\bfull[- ]year\b|\byear[- ]to[- ]date\b/gi;
const lengthOf = (m: RegExpMatchArray): string => (m[1] ? m[1].toLowerCase().replace("three", "3").replace("six", "6").replace("nine", "9").replace("twelve", "12") : /quarter/i.test(m[0]) ? "3" : /date/i.test(m[0]) ? "ytd" : "12");
const PHASES = [PHASE[1], PHASE[2], /\b(phase (3|three|iii)|third phase)\b/i];

/**
 * 完整单元（正文的一句）里的歧义，任何一条都待核实：拿不准的说法；两个以上的日期、季度或期间长度；Tydal 的键提到两个以上的期次；
 * 项目融资的键点名两笔以上的债；发行类别超出这个键的（false 的否定对象另核）；开票、押金和收款并列。
 * 数值键"一个单元只有一个数"在 check.ts 里核（要用它的数值解析）。
 */
export function unitProblem(key: ModelKey, value: string, unit: string): string | null {
  const rule = ruleOf(key);
  const words = withoutDates(unit);
  if (/\brespectively\b/i.test(unit)) return "respectively";
  if (HEDGE.test(unit)) return "hedged";
  const dates = new Set(datesIn(unit));
  const periods = new Set([...[...dates].map(quarterOf), ...quartersIn(unit)]);
  const lengths = new Set([...unit.matchAll(LENGTHS)].map(lengthOf));
  if (dates.size > 1 || periods.size > 1 || lengths.size > 1) return "multiple-periods";
  if (rule.subject === "tydal" && PHASES.filter((r) => r.test(words)).length > 1) return "multiple-phases";
  if (rule.subject === "project-debt" && debtIds(unit).size > 1) return "multiple-debts";
  if (rule.categories && !(rule.form === "bool" && value === "false")) {
    const allowed = rule.categories;
    if ([...categoriesIn(unit)].some((c) => !allowed.includes(c))) return "mixed-categories";
  }
  if (rule.mixed?.test(words)) return "mixed-events";
  return null;
}

// ---- 数值的写法 ----
const FLOATING = /\b(SOFR|LIBOR|EURIBOR|NIBOR|floating|variable rate|benchmark|base rate|prime rate)\b/i;
const SPREAD_BEFORE = /(\bplus|\+|\bspread of|\bmargin of|\babove)\s*$/i;
const ALL_IN_BEFORE = /\b(all-in( rate)?|currently|initial(ly)?( rate)?|equal(s|ing)? to|equivalent to|total (interest )?rate)\b[^%]{0,25}$/i;
const PERCENT = /(?<![\w.])(\d+(?:\.\d+)?)\s*(%|percent\b|per cent\b)/gi;

/** 分句里写成百分数、等于 value 的那几处是不是这个键要的数（票面要是总利率，不是加点）。 */
export function percentProblem(key: ModelKey, value: string, c: Clause): string | null {
  const hits = [...c.words.matchAll(PERCENT)].filter((m) => Number(m[1]) === Number(value));
  if (!hits.length) return "value-not-in-quote";
  if (key !== "financing_coupon_pct") return null;
  const floating = FLOATING.test(c.words);
  const ok = hits.some((m) => {
    const before = c.words.slice(0, m.index);
    if (SPREAD_BEFORE.test(before)) return false;
    return !floating || ALL_IN_BEFORE.test(before);
  });
  return ok ? null : "floating-rate";
}

/** 总股本要写明 A 类和 V 类（两类合计）；只写一类的不算。 */
export const CLASS_A_AND_V = /\bClass A\b[^.;]{0,40}\b(and|plus|\+)\s+(Class\s+)?V\b/i;
