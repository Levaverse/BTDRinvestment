import AxeBuilder from "@axe-core/playwright";
import { test as base, expect, type Page, type TestInfo } from "@playwright/test";
import "./env";
import { makeScope, Run } from "./run";

// 锁定 spec 的公共夹具：
//   run：每个用例一个登记过的运行编号，结束后按编号清理（多个 PR 共用测试库）；
//   pageErrors：收集未捕获的页面错误；
//   浏览器里出现任何发往 Privy 或公链服务商的请求，就让用例失败（plan 3.1"写入型测试只打测试目标"）。
const FORBIDDEN_HOSTS = /(^|\.)(privy\.io|privy\.systems|alchemy\.com|g\.alchemy\.com|infura\.io|binance\.com|sec\.gov|tiingo\.com|alpaca\.markets|anthropic\.com)$/;

type Fixtures = { run: Run; pageErrors: string[]; egressGuard: void };

export const test = base.extend<Fixtures>({
  pageErrors: async ({ page }, provide) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    await provide(errors);
  },
  egressGuard: [
    async ({ page }, provide) => {
      const hits: string[] = [];
      page.on("request", (r) => {
        try {
          const host = new URL(r.url()).hostname;
          if (FORBIDDEN_HOSTS.test(host)) hits.push(host);
        } catch {
          // 非网址请求（data: 等）不管。
        }
      });
      await provide();
      expect(hits, "浏览器发出了发往真实服务商的请求").toEqual([]);
    },
    { auto: true },
  ],
  run: async ({ page }, provide, info) => {
    const run = new Run(page, makeScope(info));
    await run.register();
    await provide(run);
    for (const child of run.children) await child.cleanup();
    await run.cleanup();
  },
});

export { expect };

/** 关键页面统一检查：没有未捕获页面错误；没有横向溢出；axe（wcag2a、wcag2aa）没有严重问题；整页截图进报告。 */
export async function expectHealthyPage(page: Page, info: TestInfo, errors: string[]): Promise<void> {
  expect(errors, "页面有未捕获的错误").toEqual([]);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, "页面横向溢出").toBeLessThanOrEqual(0);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  const serious = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id);
  expect(serious, "有严重的无障碍问题").toEqual([]);
  await info.attach(`page-${info.project.name}`, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
}
