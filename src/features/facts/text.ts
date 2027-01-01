import * as cheerio from "cheerio";
import Decimal from "decimal.js";
import { datesIn } from "./dates";

// 把披露的 HTML 变成一段一段的文字，并解析出财务表格。送给模型的、核对引用用的都是这份文字（空白折叠后逐字比对）。
// 正文只当数据处理：这里不执行、不跟随任何内容。
export type Block = { text: string; table: number | null; head: boolean };
/** cells：这一行的各个格子（并过 $ 和括号之后）；cols：values 里每个数在 cells 里的位置；usd：这个数的格子里写了美元符号。 */
export type TableRow = { label: string; values: Array<Decimal | null>; decimals: number; text: string; cells: string[]; cols: number[]; usd: boolean[] };
/** 表头写的币种（返修 r4 F4）：usd 只写了美元；foreign 只写了别的币种；mixed 两样都写了；null 没写。 */
export type Currency = "usd" | "foreign" | "mixed" | null;
/** 各数值列的期间长度（月数）：三个月、六个月、九个月、十二个月；认不出的为 null。 */
export type Months = 3 | 6 | 9 | 12 | null;
/**
 * scale：表头写的单位（千、百万）；null 是没写。dates：各数值列对应的日期，对不上列数时为 null（不猜）。
 * months：各数值列的期间长度，表头认不出、或对不上列数时为 null（不猜）。lead：表格前面那一段正文（认现金流量表的标题用）。
 */
export type Table = { scale: Decimal | null; currency: Currency; dates: string[] | null; months: Months[] | null; headDates: string[]; rows: TableRow[]; headText: string; lead: string };
export type Doc = { blocks: Block[]; tables: Table[]; flat: string };

type Node = { type: string; name?: string; data?: string; children?: Node[] };

export const fold = (s: string): string => s.replace(/\s+/g, " ").trim();
const BLOCK = new Set(["p", "div", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "body", "center", "hr", "tr", "td", "th", "caption", "pre", "blockquote"]);
const SCALE = /\bin (thousands|millions|billions)\b/i;
const SCALES: Record<string, string> = { thousand: "1e3", million: "1e6", billion: "1e9" };
export const scaleOf = (word: string): Decimal | null => {
  const s = SCALES[word.toLowerCase().replace(/s$/, "")];
  return s ? new Decimal(s) : null;
};
const scaleIn = (text: string): Decimal | null => {
  const m = SCALE.exec(text);
  return m?.[1] ? scaleOf(m[1]) : null;
};

/** 币种字眼。美元：US$、USD、U.S. dollars，以及前面不紧挨字母的 $（S$、HK$、C$ 不是美元）。 */
const USD_WORDS = /\bUS\$|\bUSD\b|\bU\.S\. dollars?\b|\bUS dollars?\b|(?<![A-Za-z])\$/;
const FOREIGN_WORDS = /\b(EUR|NOK|SEK|DKK|GBP|SGD|RMB|CNY|HKD|CAD|AUD|JPY|CHF|MYR|ETB|BTN)\b|[€£¥]|\b(S|HK|C|A|NT)\$|\beuros?\b|\bkron(?:er|e|or)\b|\byuan\b|\brenminbi\b/i;
export function currencyIn(text: string): Currency {
  const usd = USD_WORDS.test(text);
  const foreign = FOREIGN_WORDS.test(text);
  return usd && foreign ? "mixed" : usd ? "usd" : foreign ? "foreign" : null;
}

const NUMBER_CELL = /^(?:US\$|\$)?\s*(\()?\s*(?:US\$|\$)?\s*(-|−)?\s*(\d[\d,]*(?:\.\d+)?)\s*(\))?\s*%?$/;
const EMPTY_CELL = /^(?:US\$|\$)?\s*[-–—]+$/;
type Cell = { ok: true; value: Decimal | null; decimals: number } | { ok: false };
function numberCell(text: string): Cell {
  if (EMPTY_CELL.test(text)) return { ok: true, value: null, decimals: 0 };
  const m = NUMBER_CELL.exec(text);
  if (!m?.[3]) return { ok: false };
  const value = new Decimal(m[3].replaceAll(",", ""));
  return { ok: true, value: m[1] || m[2] ? value.neg() : value, decimals: m[3].split(".")[1]?.length ?? 0 };
}

/** EDGAR 常把 $、) 和 % 拆成单独的格子：并回相邻的数。 */
const LENGTH = /\b(three|six|nine|twelve) months\b|\bquarters? ended\b|\b(fiscal )?years? ended\b/gi;
const MONTHS: Record<string, Months> = { three: 3, six: 6, nine: 9, twelve: 12 };
/**
 * 表头写的期间长度按顺序对到数值列：只写了一种的，每列都是它；写了几种的（三个月、九个月各两列），列数能平分时按顺序各占一段；
 * 别的情况认不出，返回 null。
 */
export function monthsOf(headText: string, width: number): Months[] | null {
  const found = [...headText.matchAll(LENGTH)].map((m): Months => (m[1] ? (MONTHS[m[1].toLowerCase()] ?? null) : /quarter/i.test(m[0]) ? 3 : 12));
  if (!found.length || width === 0) return null;
  if (found.every((x) => x === found[0])) return Array.from({ length: width }, () => found[0] ?? null);
  if (width % found.length !== 0) return null;
  const span = width / found.length;
  return Array.from({ length: width }, (_, i) => found[Math.floor(i / span)] ?? null);
}

function mergeCells(cells: string[]): string[] {
  const out: string[] = [];
  let prefix = "";
  for (const c of cells) {
    if (/^(US\$|\$|\(|US\$\s*\(|\$\s*\()$/.test(c)) prefix += c;
    else if (/^(\)|%|\)\s*%)$/.test(c) && out.length) out[out.length - 1] += c;
    else {
      out.push(prefix + c);
      prefix = "";
    }
  }
  if (prefix) out.push(prefix);
  return out;
}

export function parseDocument(html: string): Doc {
  const $ = cheerio.load(html);
  $("script, style, head, ix\\:header, [style*='display:none'], [style*='display: none']").remove();
  const blocks: Block[] = [];
  const tables: Table[] = [];
  let buffer = "";
  const flush = () => {
    const text = fold(buffer);
    buffer = "";
    if (text) blocks.push({ text, table: null, head: false });
  };
  const textOf = (n: Node): string => (n.type === "text" ? (n.data ?? "") : n.name === "br" ? " " : (n.children ?? []).map(textOf).join(n.name && BLOCK.has(n.name) ? " " : ""));
  const has = (n: Node, name: string): boolean => (n.children ?? []).some((c) => c.name === name || has(c, name));
  const collect = (n: Node, name: string): Node[] => (n.children ?? []).flatMap((c) => (c.name === name ? [c] : collect(c, name)));

  const readTable = (n: Node) => {
    const index = tables.length;
    const before = blocks.at(-1)?.table === null ? (blocks.at(-1)?.text ?? "") : "";
    const head: string[] = collect(n, "caption").map((c) => fold(textOf(c))).filter(Boolean);
    const rows: TableRow[] = [];
    for (const t of head) blocks.push({ text: t, table: index, head: true });
    for (const tr of collect(n, "tr")) {
      const cells = mergeCells((tr.children ?? []).filter((c) => c.name === "td" || c.name === "th").map((c) => fold(textOf(c))).filter(Boolean));
      if (!cells.length) continue;
      const text = cells.join("\t");
      const label = cells[0] ?? "";
      const parsed = cells.slice(1).map((c, i) => ({ cell: numberCell(c), col: i + 1 })).flatMap((x) => (x.cell.ok ? [{ ...x.cell, col: x.col }] : []));
      const years = parsed.length > 0 && cells.slice(1).every((c) => /^(19|20)\d{2}$/.test(c));
      if (/[A-Za-z]/.test(label) && parsed.length > 0 && !years) {
        rows.push({ label: label.replace(/[:：]$/, ""), values: parsed.map((c) => c.value), decimals: Math.max(...parsed.map((c) => c.decimals)), text, cells, cols: parsed.map((c) => c.col), usd: parsed.map((c) => /\$/.test(cells[c.col] ?? "")) });
        blocks.push({ text, table: index, head: false });
      } else {
        // 没有数值的行：第一行数据之前的是表头；之后的是小节标题（例如 Current liabilities:），加总时从它下面数起。
        if (rows.length) rows.push({ label: label.replace(/[:：]$/, ""), values: [], decimals: 0, text, cells, cols: [], usd: [] });
        else head.push(text);
        blocks.push({ text, table: index, head: true });
      }
    }
    const headText = head.join("\n");
    const headDates = datesIn(headText);
    const width = Math.max(0, ...rows.map((r) => r.values.length));
    // 前面那一段只在它自己写了单位时才当表头用（不拿它的日期，免得把别处的日期认成这张表的）。币种同理：表头没写才看前面那一段。
    const leadScale = scaleIn(headText) === null && scaleIn(before) !== null;
    const currency = currencyIn(headText) ?? (leadScale ? currencyIn(before) : null);
    tables.push({ scale: scaleIn(headText) ?? scaleIn(before), currency, dates: headDates.length === width && width > 0 ? headDates : null, months: monthsOf(headText, width), headDates, rows, headText, lead: before });
  };

  const walk = (n: Node) => {
    if (n.type === "text") {
      buffer += n.data ?? "";
      return;
    }
    if (n.type !== "tag" && n.type !== "root") return;
    if (n.name === "br") {
      buffer += " ";
      return;
    }
    // 套着别的表格的是排版用的外层：只解析最里面那层。
    if (n.name === "table" && !has(n, "table")) {
      flush();
      readTable(n);
      return;
    }
    const block = n.name !== undefined && BLOCK.has(n.name);
    if (block) flush();
    for (const c of n.children ?? []) walk(c);
    if (block) flush();
  };
  const root = $.root().get(0) as unknown as Node | undefined;
  for (const c of root?.children ?? []) walk(c);
  flush();
  return { blocks, tables, flat: fold(blocks.map((b) => b.text).join("\n")) };
}

/** 一份披露的几个附件接在一起（表格序号接着往后排）。 */
export function joinDocuments(docs: Doc[]): Doc {
  const out: Doc = { blocks: [], tables: [], flat: "" };
  for (const d of docs) {
    const base = out.tables.length;
    out.blocks.push(...d.blocks.map((b) => ({ ...b, table: b.table === null ? null : b.table + base })));
    out.tables.push(...d.tables);
  }
  out.flat = fold(out.blocks.map((b) => b.text).join("\n"));
  return out;
}

/**
 * 小计核对（plan 4.3"小计与合计要对得上"）：合计行上面、到小节标题或上一个合计行为止的各项，逐列相加。
 * 容差只给四舍五入（每项半个末位）。上面没有分项的，没法核对，返回 null；有任何一列对不上返回 false。
 */
export function sumMatches(table: Table, totalIndex: number): boolean | null {
  const total = table.rows[totalIndex];
  if (!total) return null;
  const items: TableRow[] = [];
  for (let i = totalIndex - 1; i >= 0; i--) {
    const r = table.rows[i] as TableRow;
    if (r.values.length === 0 || /^total\b/i.test(r.label)) break;
    items.push(r);
  }
  if (!items.length) return null;
  const tolerance = new Decimal(10).pow(-total.decimals).div(2).times(items.length);
  return total.values.every((t, col) => {
    if (t === null) return true;
    const sum = items.reduce((s, r) => s.plus(r.values[col] ?? 0), new Decimal(0));
    return sum.minus(t).abs().lte(tolerance);
  });
}
