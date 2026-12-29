import AxeBuilder from "@axe-core/playwright";
import { test as base, expect, type Page, type TestInfo } from "@playwright/test";
import "./env";
import { egressMarker, forbiddenHost, forbiddenSocketHost, guardRoute, recordedHits, recordHit } from "./egress";
import { cleanupAll, makeScope, Run } from "./run";

// 锁定 spec 的公共夹具：
//   run：每个用例一个登记过的运行编号，结束后按编号清理并读回确认为空（多个 PR 共用测试库）；
//   pageErrors：收集未捕获的页面错误；
//   egressGuard：浏览器里发往 Privy、公链服务商等真实服务商的请求在发出前就中止，用例失败，并让本轮之后的用例都失败（整轮中止，plan 3.1，./egress.ts）。
type Fixtures = { run: Run; pageErrors: string[]; egressGuard: void };

export const test = base.extend<Fixtures>({
  pageErrors: async ({ page }, provide) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
    await provide(errors);
  },
  egressGuard: [
    async ({ context }, provide) => {
      const marker = egressMarker();
      const earlier = recordedHits(marker);
      if (earlier.length) throw new Error(`整轮中止：本轮前面的用例在浏览器里发出过发往真实服务商的请求（${[...new Set(earlier)].join("、")}）`);
      const hits: string[] = [];
      await context.route((url) => forbiddenHost(url.href) !== null, async (route) => {
        const host = await guardRoute(route, marker);
        if (host) hits.push(host);
      });
      await context.routeWebSocket((url) => forbiddenSocketHost(url.href) !== null, async (ws) => {
        const host = forbiddenSocketHost(ws.url()) ?? "websocket";
        hits.push(host);
        recordHit(marker, host);
        await ws.close();
      });
      await provide();
      expect(hits, "浏览器想发出发往真实服务商的请求（已中止，本轮其余用例也会失败）").toEqual([]);
    },
    { auto: true },
  ],
  run: async ({ page }, provide, info) => {
    const run = new Run(page, makeScope(info));
    await run.register();
    await provide(run);
    // 子运行先清、本运行最后清；清理接口不是 200、读回不空都让用例失败（./run.ts#cleanupAll）。
    await cleanupAll([...run.children, run]);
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
