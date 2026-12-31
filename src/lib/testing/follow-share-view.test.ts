import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 最终审查 r15 F3：follow:approved-view（e2e/acceptance/follow.spec.ts）原来强制页面写出"500 / 1800"。
// 计划 2.9 规定的是份额怎么存（"份额按本金原值存，分子分母都存"），4.8 只要求"看到……份额"，没有规定写法；
// 正确写出 27.78% 的页面被锁定用例拒绝，会误导 follow 板块。这里把那条用例的正文在假的 page、expect 上实跑：
// 份额的各种正确写法都要通过，写错的份额、没写份额都要失败。不跑浏览器（全量 e2e 只由 CI 跑）。
const SPEC = readFileSync(join(process.cwd(), "e2e/acceptance/follow.spec.ts"), "utf8");
const body = SPEC.split('test("follow:approved-view ')[1]!.split("async ({ page, run }) => {")[1]!.split("\n});")[0]!;
type Matcher = { toBe(v: unknown): void; toBeVisible(): void; toContainText(v: string | RegExp): void; not: { toContainText(v: string | RegExp): void } };
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<void>;
const run = new AsyncFunction("page", "run", "expect", "ui", body);
const has = (text: string, v: string | RegExp) => (typeof v === "string" ? text.includes(v) : v.test(text));
const viewPasses = async (text: string) => {
  // r16 F4 起用例还会读 main.innerText()、用 expect(…).toBe：假的 main 是带 innerText 的字符串。
  const main = Object.assign(new String(text), { innerText: async () => text });
  const expectFn = (x: unknown): Matcher => ({
    toBe(v) { if (x !== v) throw new Error(`expected ${String(v)}`); },
    toBeVisible() { if (!String(x)) throw new Error("not visible"); },
    toContainText(v) { if (!has(String(x), v)) throw new Error(`missing ${String(v)}`); },
    not: { toContainText(v) { if (has(String(x), v)) throw new Error(`unexpected ${String(v)}`); } },
  });
  try {
    await run({ goto() {}, locator() { return main; } }, { scenario() {}, login() {} }, expectFn, () => text);
    return true;
  } catch {
    return false;
  }
};
const page = (share: string) => `本金 500.00，份额 ${share}，33 股，估算 99.00，以卖出成交为准`;

describe("follow:approved-view 的份额断言（最终审查 r15 F3）", () => {
  it("最终审查 r16 F4 回执的复现：写 27.7800% 的页面通过（和 27.78% 等值）", async () => {
    expect(await viewPasses("本金 500.00，持有份额 27.7800%，33 股，估算 99.00，以卖出成交为准")).toBe(true);
  });
  it("最终审查 r16 F4：按数值与 500 ÷ 1800 比较，补零、等值分数都通过；超出约 0.08 个百分点的都失败", async () => {
    for (const share of ["27.7800%", "27.780 %", "0.277800", "1,000 / 3,600", "27.85%", "（27.78%）"]) {
      expect(await viewPasses(page(share)), share).toBe(true);
    }
    for (const share of ["27.9%", "27.6%", "0.279", "0.2768", "27.78", "2,778%", "27.78‰", "1000 / 36000"]) {
      expect(await viewPasses(page(share)), share).toBe(false);
    }
  });
  it("审查回执的复现：写 27.78% 的页面通过", async () => {
    expect(await viewPasses("本金 500.00，份额 27.78%，33 股，估算 99.00，以卖出成交为准")).toBe(true);
  });
  it("份额的正确写法都通过：分子分母（含约分、小数位、全角斜杠、千分位）、百分数（四舍五入或截断，至少一位小数）、小数", async () => {
    for (const share of ["500 / 1800", "500.00 / 1,800.00", "500.000000／1800.000000", "5/18", "5 ／ 18", "27.78%", "27.8%", "27.7%", "27.77%", "27.778%", "27.7778 %", "27.78％", "0.2778", "0.27777777", "27.7800%"]) {
      expect(await viewPasses(page(share)), share).toBe(true);
    }
  });
  it("写错的份额、没写份额都失败（不放松：别的跟投人的数、别的比例、只写到整数的百分数）", async () => {
    for (const share of ["", "300 / 1800", "1500 / 18000", "500 / 18000", "5/180", "27.5%", "127.78%", "72.22%", "28%", "0.28", "0.2", "1/3", "33.33%"]) {
      expect(await viewPasses(page(share)), share || "（没写）").toBe(false);
    }
  });
  it("最终审查 r17 F3 回执的复现：写 -27.78% 的页面失败（份额是正数 500 ÷ 1800）", async () => {
    expect(await viewPasses("本金 500.00，份额 -27.78%，33 股，估算 99.00，以卖出成交为准")).toBe(false);
  });
  it("最终审查 r17 F3：数前带正负号、减号、连字符、破折号（可隔空白）的都失败；不带符号的照旧通过", async () => {
    for (const share of ["-27.78%", "−27.78%", "－27.78%", "﹣27.78%", "‐0.2778", "–27.78%", "—27.78%", "+27.78%", "＋27.78%", "±27.78%", "- 27.78%", "− 0.2778", "-500 / 1800", "500 / -1800", "−5/18", "5/−18"]) {
      expect(await viewPasses(page(share)), share).toBe(false);
    }
    for (const share of ["27.78%", "0.2778", "500 / 1800", "5/18", "（27.78%）"]) {
      expect(await viewPasses(page(share)), share).toBe(true);
    }
  });
  it("原有断言没动：本金、股数、估算价值、只看得到自己名下的数", async () => {
    expect(await viewPasses("本金 500.00，份额 27.78%，33 股，估算 98.00，以卖出成交为准")).toBe(false);
    expect(await viewPasses("本金 500.00，份额 27.78%，33 股，估算 99.00，B 的本金 300.00")).toBe(false);
    expect(await viewPasses("份额 27.78%，33 股，估算 99.00")).toBe(false);
  });
});
