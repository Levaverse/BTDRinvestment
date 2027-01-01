import { withoutDates } from "./dates";
import type { KeyDef } from "./keys";
import type { Doc } from "./text";

// 每一条要确认的事实都过的同一套核对（plan 2.3、2.4、4.3，docs/wiring.md"事实键"）：主体、期次、肯否。
// 有符号金额在 check.ts 的 valueInQuote 里按键的 sign 口径比。两家模型说得一样也要过这一套；过不了就不确认。

const TYDAL = /\b(tydal|norway|norwegian)\b/i;
const PROJECT = /\b(tydal|norway|norwegian|project[- ](financ\w*|loans?|facilit(y|ies)|debt|notes?|bonds?))\b/i;
/** 公司层面的债：可转债、可交换债、公司优先票据。它们的条款不是 Tydal 项目融资（plan 2.3"实际利率"说的是项目融资）。 */
export const CORPORATE_DEBT = /\b(convertible|exchangeable|corporate (notes?|bonds?|debt)|senior (unsecured )?notes?)\b/i;
const OFFER_WORDS = /\b(offerings?|placements?|convertible|prospectus|sales agreement|issu(e|ed|ance) of (ordinary )?(shares|notes))\b/i;
const ATM = /\b(at-the-market|ATM)\b/i;
const PHASE = { 1: /\b(phase (1|one|i)|first phase)\b/i, 2: /\b(phase (2|two|ii)|second phase)\b/i } as const;

const NEGATION = /\b(not|no|never|none|neither|nor|without|yet to)\b|n['’]t\b/i;
/** 事件（是非）：计划、预期、将来时、条件句都不是"已经发生"；"按计划推进""基本完工"也不算（plan 2.3"一期正式交付"）。 */
const NOT_YET = /\b(will|shall|expect\w*|plan(s|ned)?|intend\w*|anticipat\w*|schedul\w*|target\w*|propos\w*|potential(ly)?|may|might|could|would|should|if|unless|subject to|pending|on track|substantially complete|to be|estimat\w*|forecast\w*|guidance|outlook)\b/i;
/**
 * 条款数字：约定好的条款常写成将来时（"will mature""will bear interest"），将来时本身不算问题；
 * 拟议、意向、条件句、预期不算定下来的条款。"estimated net proceeds"是定价公告的常见写法（plan 2.3 的例子），不算。
 */
const NOT_FINAL = /\b(propos\w*|indicative|non-binding|potential(ly)?|contemplat\w*|preliminary|may|might|could|would|should|if|unless|expect\w*|anticipat\w*|intend\w*|plan(s|ned)?|target\w*)\b/i;
/** 报表数字：预期、指引、目标不是实际数。 */
const NOT_ACTUAL = /\b(will|expect\w*|anticipat\w*|estimat\w*|forecast\w*|guidance|outlook|project(ed|ions?)|target\w*|plan(s|ned)?|may|might|could|would)\b/i;

function subjectProblem(def: KeyDef, quote: string, doc: Doc): string | null {
  switch (def.about) {
    case "tydal":
      return TYDAL.test(quote) ? null : "subject-unclear";
    case "project-financing":
      // 引文自己写明是公司债的，不算；写明 Tydal 或项目融资的，算；两样都没写（"the notes"）的，只有整份披露没提公司债时才算，
      // 否则说不清是哪一笔债（指代不清按不满足）。
      if (CORPORATE_DEBT.test(quote)) return "not-project-financing";
      if (PROJECT.test(quote)) return null;
      return CORPORATE_DEBT.test(doc.flat) ? "debt-unclear" : null;
    case "offering":
      return OFFER_WORDS.test(quote) ? null : "subject-unclear";
    case "atm":
      return ATM.test(quote) ? null : "subject-unclear";
    default:
      return null;
  }
}

/** 引文有没有肯定地说出这个值：主体、期次、肯否。返回原因代码，过得了返回 null。value 是已规范过的值。 */
export function claimProblem(def: KeyDef, value: string, raw: string, doc: Doc): string | null {
  // 日期先去掉：五月（May 1, 2027）不是"may"。
  const quote = withoutDates(raw);
  const subject = subjectProblem(def, quote, doc);
  if (subject) return subject;
  if (def.phase && !PHASE[def.phase].test(quote)) return "phase-mismatch";
  if (def.unit === "bool") {
    if (value === "true") {
      if (def.yes && !def.yes.test(quote)) return "not-explicit";
      if (NEGATION.test(quote)) return "negated";
    } else if (!NEGATION.test(quote) && !def.no?.test(quote)) return "not-denied";
    return NOT_YET.test(quote) ? "not-yet" : null;
  }
  if (def.kind === "terms") return NEGATION.test(quote) ? "negated" : NOT_FINAL.test(quote) ? "not-final" : null;
  return NOT_ACTUAL.test(quote) ? "not-actual" : null;
}
