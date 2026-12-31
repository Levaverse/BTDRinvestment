import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isShareOf, shareItemText } from "../../../e2e/support/follow";
import { labels } from "../../../e2e/support/labels";

// follow:approved-view（e2e/acceptance/follow.spec.ts）的份额断言在假的 page、expect、ui 上实跑，不跑浏览器（全量 e2e 只由 CI 跑）。
// 来历：最终审查 r15 F3（份额不限写法）、r16 F4（按数值比）、r17 F3（负号不算）、独立审查 r1 F2（按标签"份额"取那一项）；
// 独立审查 r2 F1 起，只认名称表 invest.share（文字正好是"份额"）的那个元素，从它相邻的值元素或它所在的行读出文字，
// 只认 500 / 1800 的等值分数和按计划精度（FollowLock 份额 12 位小数，即百分数至多 10 位小数）四舍五入或截断的百分数；负号、别的数都失败。
const SPEC = readFileSync(join(process.cwd(), "e2e/acceptance/follow.spec.ts"), "utf8");
const body = SPEC.split('test("follow:approved-view ')[1]!.split("async ({ page, run }) => {")[1]!.split("\n});")[0]!;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<void>;
const exec = new AsyncFunction("page", "run", "expect", "ui", "shareItemText", "isShareOf", body);
const SHARE = labels["invest.share"].name.zh;

/** 假的元素：行内元素的文字直接连起来，块级元素的子元素之间按 innerText 那样隔一个换行。 */
class El {
  parentElement: El | null = null;
  nextElementSibling: El | null = null;
  constructor(readonly parts: Array<string | El>, readonly block = false) {
    const els = parts.filter((p): p is El => p instanceof El);
    els.forEach((e, i) => {
      e.parentElement = this;
      e.nextElementSibling = els[i + 1] ?? null;
    });
  }
  get innerText(): string {
    return this.parts.map((p) => (typeof p === "string" ? p : p.innerText)).join(this.block ? "\n" : "");
  }
  get textContent(): string {
    return this.innerText;
  }
  descendants(): El[] {
    return this.parts.flatMap((p) => (p instanceof El ? [p, ...p.descendants()] : []));
  }
}
/** 一个页面元素：字符串是一段文字；{ el } 是行内的一个元素（例如 <span>份额</span>）；{ dl } 是 <dl>，每对是 <dt>、<dd>。 */
type Part = string | { el: string };
type Item = string | Part[] | { dl: Array<[string, string]> };
const build = (item: Item): El => {
  if (typeof item === "string") return new El([item]);
  if (Array.isArray(item)) return new El(item.map((p) => (typeof p === "string" ? p : new El([p.el]))));
  return new El(item.dl.flatMap(([dt, dd]) => [new El([dt]), new El([dd])]), true);
};

class FakeLocator {
  constructor(readonly els: El[]) {}
  filter(): FakeLocator {
    return this;
  }
  async evaluate<T>(fn: (el: El) => T): Promise<T> {
    if (this.els.length !== 1) throw new Error(`strict mode: ${this.els.length} elements`);
    return fn(this.els[0]!);
  }
}
type Matcher = { toBe(v: unknown): void; toBeVisible(): void; toHaveCount(n: number): void; toContainText(v: string | RegExp): void; not: { toContainText(v: string | RegExp): void } };
const has = (text: string, v: string | RegExp) => (typeof v === "string" ? text.includes(v) : v.test(text));
/** page.locator("main") 的替身：innerText() 是方法（Playwright 的 Locator），文字取自假的 <main>。 */
class Root {
  constructor(readonly el: El) {}
  innerText = async () => this.el.innerText;
}
const textOf = (x: unknown) => (x instanceof Root ? x.el.innerText : String(x));

const viewPasses = async (items: Item[]) => {
  const main = new El(items.map(build), true);
  const root = new Root(main);
  // 文字正好等于名称的最里层元素（getByText 的 exact）。别的名称照旧只看页面有字。
  const ui = (_root: unknown, key: keyof typeof labels) => {
    if (key !== "invest.share") return main.innerText;
    const exact = (e: El) => e.innerText.trim() === SHARE;
    return new FakeLocator(main.descendants().filter((e) => exact(e) && !e.descendants().some(exact)));
  };
  const expectFn = (x: unknown): Matcher => ({
    toBe(v) { if (x !== v) throw new Error(`expected ${String(v)}`); },
    toBeVisible() { if (!textOf(x)) throw new Error("not visible"); },
    toHaveCount(n) { if (!(x instanceof FakeLocator) || x.els.length !== n) throw new Error(`count != ${n}`); },
    toContainText(v) { if (!has(textOf(x), v)) throw new Error(`missing ${String(v)}`); },
    not: { toContainText(v) { if (has(textOf(x), v)) throw new Error(`unexpected ${String(v)}`); } },
  });
  try {
    await exec({ goto() {}, locator() { return root; } }, { scenario() {}, login() {} }, expectFn, ui, shareItemText, isShareOf);
    return true;
  } catch {
    return false;
  }
};
/** 本金、份额、股数、估算各占一行；份额那一行是 <p><span>份额</span>…</p>。 */
const rows = (share: string): Item[] => ["本金 500.00", [{ el: SHARE }, share], "33 股", "估算 99.00", "估算，以卖出成交为准"];
/** 份额的标签和值是相邻的两个元素：<p><span>份额</span><span>…</span></p>。 */
const pair = (share: string): Item[] => ["本金 500.00", [{ el: SHARE }, { el: share }], "33 股", "估算 99.00", "估算，以卖出成交为准"];
/** 各项都在一个 <dl> 里（<dt>份额</dt><dd>…</dd>），没有每项一层的包裹。 */
const list = (share: string): Item[] => [{ dl: [["本金", "500.00"], [SHARE, share], ["名下股数", "33"], ["估算价值", "99.00"]] }, "估算，以卖出成交为准"];
const OTHERS = ["本金 500.00", "33 股", "估算 99.00", "估算，以卖出成交为准"];

describe("follow:approved-view 的份额断言", () => {
  it("名称表有 invest.share，文字正好是份额（审查 r2 F1）", () => {
    expect(labels["invest.share"]).toEqual({ role: "text", name: { zh: "份额" } });
  });
  // 审查 r2 F1 回执的人工核对：r1 F2 的写法（页面文字里第一个后面隔不超过 4 个非数字字符就是数的"份额"）对这两页都判错，改后都判对。
  it("审查 r2 F1 回执的复现：依次显示「参考份额 27.78%」「实际份额 -27.78%」失败", async () => {
    expect(await viewPasses([OTHERS[0]!, "参考份额 27.78%", "实际份额 -27.78%", ...OTHERS.slice(1)])).toBe(false);
  });
  it("审查 r2 F1 回执的复现：只显示「份额（占总本金）：27.78%」通过", async () => {
    expect(await viewPasses(rows("（占总本金）：27.78%"))).toBe(true);
  });
  it("审查 r2 F1：标签旁边写说明、页面别处有「参考份额」等文字，都只看份额那一项", async () => {
    expect(await viewPasses([...rows("：27.78%"), "参考份额 33.33%", "实际份额 -27.78%"])).toBe(true);
    expect(await viewPasses([...rows("（占总本金）：33.33%"), "参考份额 27.78%"])).toBe(false);
    expect(await viewPasses([...rows("：33.33%"), "例：500 ÷ 1800 ≈ 27.78%"])).toBe(false);
  });
  it("等值分数、按精度四舍五入或截断的百分数都通过；行内、相邻元素、<dl> 三种排法都认", async () => {
    const good = ["500 / 1800", "500.00 / 1,800.00", "500.000000／1800.000000", "5/18", "5 ／ 18", "1,000 / 3,600", "27.78%", "27.8%", "27.7%", "27.77%", "27.778%", "27.7778 %", "27.78％", "27.7800%", "+27.78%", "＋5/18", "27.7777777778%", "27.7777777777%"];
    for (const share of good) {
      for (const layout of [rows, pair, list]) expect(await viewPasses(layout(share)), `${layout.name} ${share}`).toBe(true);
    }
    for (const share of ["：27.78%", " — 27.78%", "约 27.78%", "≈ 5/18", "（500 / 1800）", "（占总本金）27.78%"]) {
      expect(await viewPasses(rows(share)), share).toBe(true);
    }
  });
  it("负号、别的数都失败（行内、相邻元素、<dl> 都一样）", async () => {
    const bad = [
      "", "-27.78%", "−27.78%", "－27.78%", "﹣27.78%", "‐27.78%", "–27.78%", "±27.78%", "- 27.78%", "-500 / 1800", "500 / -1800", "−5/18", "5/−18",
      "27.85%", "27.9%", "27.6%", "27.79%", "27.76%", "28%", "28.0%", "27.78", "0.2778", "2,778%", "27.78‰", "5/18%", "500 / 1800 / 2", "0.2778.1",
      "300 / 1800", "1500 / 18000", "500 / 18000", "5/180", "1000 / 36000", "500 / 0", "127.78%", "72.22%", "1/3", "33.33%", "500", "1800", "33 股",
      "27.78%（另 33 股）", "27.78% 或 5/18",
    ];
    for (const share of bad) {
      for (const layout of [rows, pair, list]) expect(await viewPasses(layout(share)), `${layout.name} ${share || "（没写）"}`).toBe(false);
    }
  });
  it("百分数超过计划精度（份额 12 位小数，即百分数 10 位小数）的不认", async () => {
    expect(await viewPasses(rows("27.77777777778%"))).toBe(false);
    expect(await viewPasses(rows("27.777777777780%"))).toBe(false);
    expect(await viewPasses(rows("27.77777777780%"))).toBe(true);
  });
  it("标签不是正好「份额」、没有、或不止一个，都失败", async () => {
    expect(await viewPasses(["本金 500.00", [{ el: "比例" }, "27.78%"], ...OTHERS.slice(1)])).toBe(false);
    expect(await viewPasses(["本金 500.00", [{ el: "份额：" }, "27.78%"], ...OTHERS.slice(1)])).toBe(false);
    expect(await viewPasses(["本金 500.00", [{ el: "实际份额" }, "27.78%"], ...OTHERS.slice(1)])).toBe(false);
    expect(await viewPasses(["本金 500.00", "份额 27.78%", ...OTHERS.slice(1)])).toBe(false);
    expect(await viewPasses([...rows("27.78%"), [{ el: SHARE }, "-27.78%"]])).toBe(false);
  });
  it("原有断言没动：本金、股数、估算价值、只看得到自己名下的数", async () => {
    expect(await viewPasses(["本金 500.00", [{ el: SHARE }, "27.78%"], "33 股", "估算 98.00"])).toBe(false);
    expect(await viewPasses([...rows("27.78%"), "B 的本金 300.00"])).toBe(false);
    expect(await viewPasses([[{ el: SHARE }, "27.78%"], "33 股", "估算 99.00"])).toBe(false);
  });
});
