import { fold, type Doc } from "./text";

// 返修 r3：确认只看原文里的完整单元，不看模型给的引文片段。
// 正文引文要在原文的某一段里定位到它所在的那一句（完整的句子）；跨了两句、跨了段落、或者同样的片段落在几个不同的句子里，
// 都说不清是哪一句，按待核实。表格引文的单元是整行加表头（check.ts#rowOf、tableProblem），不在这里。

export type Sentence = { start: number; end: number; text: string };

/** 句号后面跟着这些缩写的不是句末（Inc. Ltd. U.S. 这类）。切少了只会让单元更大、更容易待核实，不会切掉否定语境。 */
const ABBREV = /(?:^|[\s(])(?:inc|ltd|co|corp|no|nos|approx|e\.g|i\.e|mr|ms|mrs|dr|vs|etc|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|u\.s|s\.a|n\.v|plc|l\.p|llc|fig|art|sec)\.$/i;
/** 单个大写字母加句号（U.S.、Notes A.）：不当句末。 */
const INITIAL = /(?:^|[\s.(])[A-Z]\.$/;
const BOUNDARY = /[.!?。]["”’)]*\s+(?=["“'(]?[A-Z0-9])|。/g;

/** 一段文字按句子切开，带每一句在原文里的起止位置（end 含句末标点）。 */
export function sentencesOf(text: string): Sentence[] {
  const out: Sentence[] = [];
  let start = 0;
  for (const m of text.matchAll(BOUNDARY)) {
    const punct = m[0].trimEnd();
    const end = m.index + punct.length;
    const head = text.slice(start, end);
    if (ABBREV.test(head) || INITIAL.test(head)) continue;
    if (head.trim()) out.push({ start, end, text: head.trim() });
    start = m.index + m[0].length;
  }
  if (text.slice(start).trim()) out.push({ start, end: text.length, text: text.slice(start).trim() });
  return out;
}

/** 正文的各段（段落与表头；表格的数据行不算）。没有分段的文档（单测里只给了 flat）按一整段算。 */
export function paragraphsOf(doc: Doc): string[] {
  return doc.blocks.length ? doc.blocks.filter((b) => b.table === null || b.head).map((b) => b.text) : [doc.flat];
}

/** 全文的每一句（查别处有没有相反证据时用）。 */
export const allSentences = (doc: Doc): string[] => paragraphsOf(doc).flatMap((p) => sentencesOf(p).map((s) => s.text));

export type Located = { ok: true; sentence: string } | { ok: false; reason: "unit-not-found" | "multi-sentence" | "unit-ambiguous" };

/**
 * 引文所在的完整句子。引文的每一处出现都要落在一句之内，而且都是同一句（同样的文字反复出现的套话算同一句）。
 * 引文在全文里找得到、却不在任何一段之内的（跨了段落），算跨句。
 */
export function locateSentence(quote: string, doc: Doc): Located {
  const q = fold(quote);
  if (!q) return { ok: false, reason: "unit-not-found" };
  const found = new Set<string>();
  let multi = false;
  for (const p of paragraphsOf(doc)) {
    const sentences = sentencesOf(p);
    for (let i = p.indexOf(q); i >= 0; i = p.indexOf(q, i + 1)) {
      const hit = sentences.filter((s) => s.start < i + q.length && s.end > i);
      if (hit.length === 1 && hit[0]) found.add(hit[0].text);
      else multi = true;
    }
  }
  if (found.size > 1 || (found.size === 1 && multi)) return { ok: false, reason: "unit-ambiguous" };
  const [sentence] = [...found];
  if (sentence !== undefined) return { ok: true, sentence };
  return { ok: false, reason: multi || doc.flat.includes(q) ? "multi-sentence" : "unit-not-found" };
}
