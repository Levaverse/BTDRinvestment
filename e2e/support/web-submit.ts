import { expect, type Locator, type Page, type Response } from "@playwright/test";

// E1b 第二轮返修（l2，G2-g3-05，发起人照推荐批准追加）：控制台的提交按钮经 W-36（POST /api/commands）异步写指令；
// 点击返回时这次请求可能还没提交事务。锁定用例在点击之后要跑场景任务或读表时，先等到这一次 W-36 的成功响应，
// 不让任务或读回抢在指令落库之前（也不让紧接着的页面跳转把还在路上的请求打断）。

/** 是不是 W-36 的提交请求：POST，路径正好是 /api/commands。 */
export function isCommandPost(url: string, method: string): boolean {
  if (method.toUpperCase() !== "POST") return false;
  try {
    return new URL(url).pathname === "/api/commands";
  } catch {
    return false;
  }
}

/** 点一下提交按钮，等这一次 W-36 的响应回来并核对状态码（成功是 202，W-36"成功 202"）再往下走。等待在点击之前挂上，不会漏掉很快回来的响应。 */
export async function clickAndAwaitCommand(page: Page, target: Locator, expected = 202): Promise<Response> {
  const response = page.waitForResponse((r) => isCommandPost(r.url(), r.request().method()));
  await target.click();
  const r = await response;
  expect(r.status(), `W-36 提交返回 ${r.status()}`).toBe(expected);
  return r;
}
