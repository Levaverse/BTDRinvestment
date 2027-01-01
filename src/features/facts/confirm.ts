import Decimal from "decimal.js";
import { addTradingDays } from "@/lib/calendar";
import { datesIn, markDates, plusDays, quarterOf, quartersIn, withoutDates } from "./dates";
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
  deny?: { by?: RegExp; need?: Cat[]; generic?: boolean; covers: Covers };
  /**
   * 返修 r4 F1：事件（交付、验收、起租、投入运营）落在谁身上，要确为这个键的项目与期次本身（ITSELF 的字眼），
   * 设备、材料、变压器送抵工地之类不算；false 的否定句同样要否定项目本身。
   */
  itself?: true;
  /** 返修 r4 F6：只认公司合并口径的这个指标（营收、毛利）；前面带分部、业务名，或后面跟"来自某业务"的都不算。 */
  consolidated?: RegExp;
  /** 单元里只许出现这些发行类别（是非键为 false 时不看，否定的对象另按 deny 核对）。 */
  categories?: Cat[];
  /** 单元里有它就说不清是哪件事（开票、押金和收款并列）。 */
  mixed?: RegExp;
};

/**
 * 返修 r4 F5：false 的否定句要覆盖规则看的时段。state 是"到披露日为止的状态"（没交付、条款没改），覆盖要到披露日；
 * trading-60 是披露日前 60 个交易日到披露日（plan 2.3"大额低价增发"、2.4 R4）；prior-quarter 是上一个完整季度的第一天到披露日（R3 的"该季"）。
 */
export type Covers = "state" | "trading-60" | "prior-quarter";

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
export const NOT_FINAL = /\b(propos\w*|indicative|non-binding|potential(ly)?|contemplat\w*|preliminary|may|might|could|would|should|if|unless|expect\w*|anticipat\w*|intend\w*|plan(s|ned)?|target\w*)\b/i;
/** 报表数字：预期、指引、目标不是实际数。 */
const NOT_ACTUAL = /\b(will|expect\w*|anticipat\w*|estimat\w*|forecast\w*|guidance|outlook|project(ed|ions?)|target\w*|plan(s|ned)?|may|might|could|would)\b/i;
/** 交付的事件说法里排除的：机械完工、基本完工、验收测试、临时验收、准备交付。 */
const NOT_DELIVERY = /\b(mechanical(ly)? complet\w*|substantial(ly)? complet\w*|acceptance test\w*|accepted for test\w*|provisional(ly)? accept\w*|ready for (delivery|acceptance|handover)|commissioning)\b|\bdelivered (?:to|at|on) (?:the )?(?:[\w-]+ ){0,2}(?:site|location|yard|port|warehouse|premises)\b/i;

// ---- 事件落在谁身上（返修 r4 F1）----
// 交付、验收、起租、投入运营的几种句式，obj 是事件前面（到上一个逗号为止）的名词短语，of 是"delivery of …""lease for …"后面的。
// 两段合起来只能由 ITSELF 的字眼组成，而且要写出这个键的期次：Phase 1 of the Tydal project、Tydal Phase 1、the Tydal project's Phase 1。
const AUX = "(?:has|have|had|was|were|is|are)(?:\\s+been)?(?:\\s+(?:formally|officially|fully|successfully))?";
const EVENT_FORMS = [
  new RegExp(`(?<obj>[^,]*?)\\s+${AUX}\\s+(?:delivered|handed over|accepted)\\b`, "i"),
  new RegExp(`(?<obj>[^,]*?)\\s+${AUX}\\s+placed in(?:to)? (?:service|operation)\\b`, "i"),
  /(?<obj>[^,]*?)\b(?:delivery|handover|final acceptance|customer acceptance)(?:\s+of\s+(?<of>[^,]*?))?\s+(?:was|were|has been|have been)\s+(?:completed|achieved|received)\b/i,
  /(?<obj>[^,]*?)\b(?:lease|rent(?:al)?)(?:\s+term|\s+payments?)?(?:\s+(?:for|of|on|at)\s+(?<of>[^,]*?))?\s+(?:has\s+|have\s+)?(?:commenced|began|begun|started)\b/i,
  /(?<obj>[^,]*?)\bcommencement of (?:the )?(?:lease|rent)(?:\s+(?:for|of|on|at)\s+(?<of>[^,]*?))?\s+(?:occurred|was achieved)\b/i,
  /(?<obj>[^,]*?)\s+(?:has\s+|have\s+)?(?:began|begun|commenced|started)\s+(?:commercial\s+)?operations?\b/i,
];
const ITSELF = new Set("the our its tydal tydal's norway norway's norwegian project project's data center centre campus site phase 1 one i first 2 two ii second of in at".split(" "));
/** 一段名词短语是不是这个键的项目与期次本身。 */
function isItself(text: string, phase: 1 | 2 | undefined): boolean {
  const words = text.toLowerCase().replace(/[()]/g, " ").replace(/’/g, "'").match(/[a-z0-9']+/g) ?? [];
  if (!words.length || words.some((w) => !ITSELF.has(w))) return false;
  return phase ? PHASE[phase].test(text) : true;
}
/** 分句里肯定说出的事件，落在项目本身上（返修 r4 F1）。 */
function affirmsItself(words: string, phase: 1 | 2 | undefined): boolean {
  return EVENT_FORMS.some((r) => {
    const m = r.exec(words);
    if (!m?.groups) return false;
    return isItself(`${m.groups.obj ?? ""} ${m.groups.of ?? ""}`, phase);
  });
}
/** 否定句（not been delivered）否定的是项目本身：否定句式前面到上一个逗号为止的名词短语。 */
function deniesItself(by: RegExp, words: string, phase: 1 | 2 | undefined): boolean {
  const m = by.exec(words);
  if (!m) return false;
  const before = words.slice(0, m.index);
  return isItself(before.slice(before.lastIndexOf(",") + 1), phase);
}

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
  phase1_delivered: { subject: "tydal", phase: 1, form: "bool", span: "terms", yes: DELIVERED, except: NOT_DELIVERY, itself: true, deny: { by: NEG_STATE("delivered|handed over|accepted"), covers: "state" } },
  phase2_delivered: { subject: "tydal", phase: 2, form: "bool", span: "terms", yes: DELIVERED, except: NOT_DELIVERY, itself: true, deny: { by: NEG_STATE("delivered|handed over|accepted"), covers: "state" } },
  phase1_delay_days: { subject: "tydal", phase: 1, form: "count", span: "terms", says: [/\bdelay\w*\b/i, /\bdays?\b/i] },
  lc_effective: {
    subject: "tydal", form: "bool", span: "terms", object: /\bletters? of credit\b/i,
    yes: /\b(became|become|becomes|is|was|has been|have been|are|were|now)\b[^.;]{0,15}\b(effective|issued|in effect|in place)\b/i,
    deny: { by: NEG_STATE("issued|effective|in effect"), covers: "state" },
  },
  rent_full_quarters: { subject: "tydal", form: "count", span: "terms", says: [/\b(full|complete) (fiscal )?quarters?\b/i, /\b(rent|rental|lease)\b/i] },
  tydal_rent_income_usd: { subject: "tydal", form: "amount", span: "three-months", says: [/\b(rental|lease|rent) (income|revenues?)\b/i] },
  tydal_rent_received: {
    subject: "tydal", form: "bool", span: "terms", object: /\b(rent|rental|lease payments?)\b/i, yes: RENT_PAID, mixed: RENT_MIXED,
    deny: { by: NEG_STATE("received|collected"), covers: "state" },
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
    deny: { by: /\b(remain(s|ed)?|are|were|is|was)\s+unchanged\b|\b(has|have|had) not been (amended|modified|changed|terminated|withdrawn|revised|cancel\w*)\b|\b(was|were) not (amended|modified|changed|terminated|withdrawn|revised|cancel\w*)\b|\bthere (were|was|have been|has been) no (amendments?|changes?|modifications?)\b/i, covers: "state" },
  },
  large_low_offering: {
    subject: "company", form: "bool", span: "terms", yes: OFFER_EVENT, object: OFFER_LARGE, announcement: true,
    categories: ["public", "convertible"], deny: { need: ["public", "convertible"], generic: true, covers: "trading-60" },
  },
  other_offering: {
    subject: "company", form: "bool", span: "terms", yes: OFFER_EVENT, object: OFFER_OTHER, orObject: OFFER_GENERIC, announcement: true,
    categories: ["public", "convertible", "placement"], deny: { need: ["public", "convertible", "placement"], generic: true, covers: "prior-quarter" },
  },
  offering_announced_on: { subject: "company", form: "date", span: "terms", says: [/\b(announc\w*|launch\w*|priced|pricing)\b/i, OFFER_OTHER], categories: ["public", "convertible", "placement"] },
  atm_quarter_net_usd: { subject: "atm", form: "amount", span: "three-months", says: [/\b(net proceeds|raised)\b/i], categories: ["atm"] },
  atm_existing_program_usd: { subject: "atm", form: "amount", span: "terms", says: [/\b(aggregate|up to|program|sales agreement)\b/i], categories: ["atm"] },
  atm_new_or_expanded: {
    subject: "atm", form: "bool", span: "terms",
    yes: /\b(entered into|filed|announced|established|launched|increased|expanded|upsized|amended)\b/i, object: /\b(new|increas\w*|expan\w*|upsiz\w*|additional|larger)\b/i,
    categories: ["atm"], deny: { need: ["atm-new"], covers: "trading-60" },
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
  revenue_usd: { subject: "company", form: "amount", span: "three-months", says: [/\brevenues?\b/i], notSays: /\b(cost of revenues?|deferred revenues?|rental revenues?)\b/i, consolidated: /\brevenues?\b/gi },
  gross_profit_usd: { subject: "company", form: "amount", span: "three-months", says: [/\bgross (profit|loss|\(loss\))/i], consolidated: /\bgross (?:profit|loss|\(loss\))/gi },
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
  if (rule.consolidated && said !== null && !isConsolidated(rule.consolidated, c.words)) return "not-consolidated";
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
  if (rule.itself && !affirmsItself(c.words, rule.phase)) return "not-the-project";
  return null;
}
const STEPS = ["not-explicit", "subject-unclear", "other-project", "not-project-financing", "debt-unclear", "multiple-debts", "phase-mismatch", "negated", "not-yet", "not-the-project"];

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
    // 自己的否定句式（没交付、没收到）：否定的对象（信用证、租金）也要在这个分句里；交付要否定的是项目本身（r4 F1）。
    if (rule.object && !rule.object.test(c.words)) return false;
    if (rule.itself && !deniesItself(deny.by, c.words, rule.phase)) return false;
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
export const HEDGE = /\b(incorrect(ly)?|inaccurate(ly)?|untrue|false(ly)?|erroneous(ly)?|mistaken(ly)?|rumou?rs?|rumou?red|speculat\w*|alleg\w*|purported(ly)?|reportedly|whether|den(y|ies|ied)|contrary|retract\w*|correct(ed|ion|ions)|(statement|report|claim|suggestion|assertion)s? that|(reported|claimed|stated|suggested) that|is (not )?true that)\b/i;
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
  if (rule.consolidated && QUALIFIED.test(unit)) return "not-consolidated";
  return null;
}

// ---- 公司合并口径（返修 r4 F6）----
/** 不是公司合并的报告口径：分部、重述、备考、调整后、非公认准则、持续经营部分、剔除某项、固定汇率、重分类。 */
export const QUALIFIED = /\b(segments?|restated|as restated|pro forma|adjusted|non-GAAP|non-IFRS|continuing operations|discontinued operations|excluding|constant currency|recast|reclassified|attributable to)\b/i;
/** 指标前面（到上一个逗号为止）只许有这些字眼：合计、合并、公司本身，以及期间说法。 */
const COMPANY_WORDS = new Set("total consolidated group group's the our its company company's bitdeer bitdeer's for in during three months month ended quarter fiscal period".split(" "));
/** 指标后面紧跟着"来自某业务""某业务的"的，是分部或业务线的数。"revenue of US$170 million"的 of 后面是数，不算。 */
const SEGMENT_AFTER = /^\s*(?:from|in|attributable|generated|derived|related|by|excluding|net of|of\s+(?!(?:US\$|\$|USD|approximately|about|around|\d))|for\s+(?!(?:the\s+|our\s+)?(?:three|six|nine|twelve|quarter|year|fiscal|period|first|second|third|fourth)\b)[a-z])/i;
/** 分句里这个指标的每一处，都是公司合并口径的写法（Total revenue、Revenue、Gross profit），不是"Bitcoin mining revenues"这类业务线。 */
export function isConsolidated(metric: RegExp, words: string): boolean {
  const hits = [...words.matchAll(metric)];
  if (!hits.length) return false;
  return hits.every((m) => {
    const before = words.slice(0, m.index);
    const lead = before.slice(before.lastIndexOf(",") + 1).toLowerCase().replace(/’/g, "'").match(/[a-z0-9']+/g) ?? [];
    if (lead.some((w) => !COMPANY_WORDS.has(w))) return false;
    return !SEGMENT_AFTER.test(words.slice(m.index + m[0].length));
  });
}

// ---- 否定句的覆盖期（返修 r4 F5）----
export type Covered = { from: string | null; to: string };
const MONTHS_N: Record<string, number> = { three: 3, six: 6, nine: 9, twelve: 12 };
const ORD = ["first", "second", "third", "fourth"];
const endOfMonth = (y: number, m: number): string => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
const quarterRange = (y: number, q: number): Covered => ({ from: `${y}-${String(q * 3 - 2).padStart(2, "0")}-01`, to: endOfMonth(y, q * 3) });
/** 从 to 往前数 n 个月的那一期的第一天（截至 9 月 30 日的三个月从 7 月 1 日起）。 */
const monthsBack = (to: string, n: number): string => plusDays(new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - n, 0)).toISOString().slice(0, 10), 1);
/** 期间说法前面的介词（during the three months ended …），连同说法一起去掉。 */
const LEAD = "(?:\\b(?:during|in|for|throughout|over)\\s+(?:the\\s+)?)?";
/** 剩下这些字眼的，是没认出来的时间说法。 */
const TIME_LEFT = /@D|\b(?:19|20)\d{2}\b|\b(?:quarters?|years?|months?|weeks?|periods?|days?|recent(?:ly)?|previous(?:ly)?|prior|last|past|since|until|through|during|ended|ending|so far|to date|today|yesterday)\b/i;

/**
 * 否定句说的是哪一段时间：认得出的说法只有一处时返回它；没有任何时间说法的，按"截至披露日"（from 为 null 表示不限起点）；
 * 有没认出来的时间说法（in the quarter、recently），或者不止一处，返回 null。
 */
export function coverageOf(unit: string, filedOn: string): Covered | null {
  const date = datesIn(unit);
  if (date.length > 1) return null;
  const d = date[0] ?? "";
  let t = ` ${markDates(unit)} `;
  const found: Covered[] = [];
  const take = (r: RegExp, f: (m: RegExpExecArray) => Covered | null) => {
    for (let m = r.exec(t); m; m = r.exec(t)) {
      const span = f(m);
      if (!span) return;
      found.push(span);
      t = t.slice(0, m.index) + " " + t.slice(m.index + m[0].length);
    }
  };
  take(/\byear[- ]to[- ]date\b/i, () => ({ from: `${filedOn.slice(0, 4)}-01-01`, to: filedOn }));
  take(/\b(?:to date|so far|as of (?:today|the date (?:hereof|of this (?:report|announcement|release|press release|filing))))\b/i, () => ({ from: null, to: filedOn }));
  take(new RegExp(`${LEAD}\\b(three|six|nine|twelve)[- ]months?(?: period)? end(?:ed|ing) @D`, "i"), (m) => ({ from: monthsBack(d, MONTHS_N[(m[1] ?? "").toLowerCase()] ?? 0), to: d }));
  take(new RegExp(`${LEAD}\\bquarter end(?:ed|ing) @D`, "i"), () => ({ from: monthsBack(d, 3), to: d }));
  take(new RegExp(`${LEAD}\\b(?:fiscal )?year end(?:ed|ing) @D`, "i"), () => ({ from: monthsBack(d, 12), to: d }));
  take(/\bsince @D/i, () => ({ from: d, to: filedOn }));
  take(/\b(?:as of|as at|through|until|up to|to) @D/i, () => ({ from: null, to: d }));
  take(/\bon @D/i, () => ({ from: d, to: d }));
  take(new RegExp(`${LEAD}\\b(first|second|third|fourth) quarter(?: of)?(?: fiscal(?: year)?)? ((?:19|20)\\d{2})\\b`, "i"), (m) => quarterRange(Number(m[2]), ORD.indexOf((m[1] ?? "").toLowerCase()) + 1));
  take(new RegExp(`${LEAD}\\bQ([1-4]) ((?:19|20)\\d{2})\\b`, "i"), (m) => quarterRange(Number(m[2]), Number(m[1])));
  take(/\b(?:in|during|for|throughout|over) (?:the )?(?:fiscal )?(?:year )?((?:19|20)\d{2})\b/i, (m) => ({ from: `${m[1]}-01-01`, to: `${m[1]}-12-31` }));
  if (found.length > 1 || TIME_LEFT.test(t)) return null;
  return found[0] ?? { from: null, to: filedOn };
}

/** 规则要的时段的起点（到披露日为止）；state 不要求起点。 */
function neededFrom(covers: Covers, filedOn: string): string | null {
  if (covers === "state") return null;
  if (covers === "trading-60") return addTradingDays(filedOn, -60);
  const q = Number(quarterOf(filedOn).slice(-1));
  const y = Number(filedOn.slice(0, 4));
  return q === 1 ? `${y - 1}-10-01` : `${y}-${String((q - 2) * 3 + 1).padStart(2, "0")}-01`;
}

/** false 的否定句覆盖了规则看的时段没有（返修 r4 F5）：覆盖期认不出的 coverage-unknown，覆盖不足的 coverage-short。 */
export function coverageProblem(key: ModelKey, value: string, unit: string, filedOn: string): string | null {
  const covers = ruleOf(key).deny?.covers;
  if (value !== "false" || !covers) return null;
  const span = coverageOf(unit, filedOn);
  if (!span) return "coverage-unknown";
  let from: string | null;
  try {
    from = neededFrom(covers, filedOn);
  } catch {
    return "coverage-unknown";
  }
  if (span.to < filedOn) return "coverage-short";
  return from !== null && span.from !== null && span.from > from ? "coverage-short" : null;
}

// ---- 数值的写法 ----
const FLOATING = /\b(SOFR|LIBOR|EURIBOR|NIBOR|floating|variable rate|benchmark|base rate|prime rate)\b/i;
const SPREAD_BEFORE = /(\bplus|\+|\bspread of|\bmargin of|\babove)\s*$/i;
const ALL_IN_BEFORE = /\b(all-in( rate)?|currently|initial(ly)?( rate)?|equal(s|ing)? to|equivalent to|total (interest )?rate)\b[^%]{0,25}$/i;
const PERCENT = /(?<![\w.])(\d+(?:\.\d+)?)\s*(%|percent\b|per cent\b)/gi;

/** 具名的基准利率。只写了"浮动利率""基准利率"、没写是哪一个的，算不出。 */
const BENCHMARK = /\b(SOFR|EURIBOR|NIBOR|STIBOR|CIBOR|SONIA|LIBOR|ESTR|prime rate)\b/gi;
const TENOR = /\b(overnight|one|1|three|3|six|6|twelve|12)[- ]months?\b/i;
const tenorOf = (text: string): string | null => {
  const m = TENOR.exec(text);
  return m ? String({ one: 1, three: 3, six: 6, twelve: 12, overnight: 0 }[(m[1] ?? "").toLowerCase()] ?? m[1]) : null;
};
const benchmarksIn = (text: string): Set<string> => new Set([...text.matchAll(BENCHMARK)].map((m) => (m[1] ?? "").toUpperCase()));
const RATE_KEYS = new Set<ModelKey>(["financing_coupon_pct", "financing_disclosed_rate_pct"]);
/** 表格里的利率：写着浮动、基准的，说不清含没含基准（返修 r4 F2）。 */
export const floatingText = (key: ModelKey, text: string): boolean => RATE_KEYS.has(key) && FLOATING.test(text);

/**
 * 分句里写成百分数、等于 value 的那几处是不是这个键要的数。返修 r4 F2：票面和实际利率都要是含基准的总利率。
 * 前面紧挨着 plus、spread、margin 的是加点：分句里只有这一个百分数、写明了是哪一个基准的，返回 floating-spread，
 * 由 check.ts 用披露时点的基准利率算出总利率（benchmarkOf）；别的浮动写法 floating-rate。
 */
export function percentProblem(key: ModelKey, value: string, c: Clause): string | null {
  const hits = [...c.words.matchAll(PERCENT)].filter((m) => Number(m[1]) === Number(value));
  if (!hits.length) return "value-not-in-quote";
  if (!RATE_KEYS.has(key)) return null;
  const floating = FLOATING.test(c.words);
  const kinds = hits.map((m) => {
    const before = c.words.slice(0, m.index);
    if (SPREAD_BEFORE.test(before)) return "spread";
    return !floating || ALL_IN_BEFORE.test(before) ? "all-in" : "unclear";
  });
  if (kinds.includes("all-in")) return null;
  const single = [...c.words.matchAll(PERCENT)].length === 1;
  return kinds.includes("spread") && single && benchmarksIn(c.words).size === 1 ? "floating-spread" : "floating-rate";
}

/** 基准利率的取值多早还算"披露时点"（返修 r4 F2）：披露日前 7 天之内（含披露日）。 */
export const BENCHMARK_DAYS = 7;
const SPREAD_WORDS = /\b(plus|spread|margin|above)\b|\+/i;
/**
 * 加点句（unit）用的基准在披露时点的利率：全文别的句子里写明这个基准（期限写了的要一样）、只有一个百分数、
 * 日期在披露日前 7 天之内、不是预期或转述、不带加点，而且这样的句子说的是同一个数。找不到 benchmark-missing，几个数对不上 benchmark-unclear。
 */
export function benchmarkOf(unit: string, doc: Doc, filedOn: string): { ok: true; pct: Decimal; sentence: string } | { ok: false; reason: string } {
  const names = benchmarksIn(withoutDates(unit));
  const [name] = [...names];
  if (names.size !== 1 || !name) return { ok: false, reason: "benchmark-unclear" };
  const tenor = tenorOf(unit);
  const earliest = plusDays(filedOn, -BENCHMARK_DAYS);
  const found = new Map<string, string>();
  for (const s of allSentences(doc)) {
    if (fold(s) === fold(unit)) continue;
    const words = withoutDates(s);
    const here = benchmarksIn(words);
    if (here.size !== 1 || !here.has(name)) continue;
    if (tenor !== null && tenorOf(s) !== tenor) continue;
    const pcts = [...words.matchAll(PERCENT)];
    const dates = datesIn(s);
    if (pcts.length !== 1 || dates.length !== 1 || SPREAD_WORDS.test(words)) continue;
    const day = dates[0] ?? "";
    if (day > filedOn || day < earliest) continue;
    if (NEGATION.test(words) || HEDGE.test(s) || NOT_ACTUAL.test(words) || NOT_FINAL.test(words)) continue;
    const m = pcts[0];
    if (!m?.[1] || /(?:[-−]|\bnegative|\bminus)\s*$/i.test(words.slice(0, m.index))) return { ok: false, reason: "benchmark-unclear" };
    found.set(new Decimal(m[1]).toString(), s);
  }
  if (found.size > 1) return { ok: false, reason: "benchmark-unclear" };
  const [hit] = [...found.entries()];
  return hit ? { ok: true, pct: new Decimal(hit[0]), sentence: hit[1] } : { ok: false, reason: "benchmark-missing" };
}

/** 总股本要写明 A 类和 V 类（两类合计）；只写一类的不算。 */
export const CLASS_A_AND_V = /\bClass A\b[^.;]{0,40}\b(and|plus|\+)\s+(Class\s+)?V\b/i;
