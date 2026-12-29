import type { Locator } from "@playwright/test";

// 填调试口令、动态码这类不能进报告的值（plan 3.1"口令不进网址和日志"、4.6"日志、调试接口和测试报告里只出现状态，不出现码"）。
// locator.fill 的报告步骤标题是 `Fill "<值>"`（Playwright 1.66 的 protocolMetainfo：Frame.fill 的 title），html 报告会原样列出；
// 改在页面里用原生 setter 写值并发 input、change 事件（React 受控输入照常收到），步骤标题只有 "Evaluate"。
// 参数仍会进 trace 的调用记录，所以 playwright.config.ts 同时关掉了 trace（地基返修 a5 F2）。

/** 在页面里执行：用 value 属性的原生 setter 写值（绕过 React 记的旧值），再冒泡 input、change。 */
export function setInputValue(el: Element, value: string): void {
  const input = el as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

/** 往输入框里填一个不能进报告步骤标题的值。 */
export async function fillSecret(target: Pick<Locator, "evaluate">, value: string): Promise<void> {
  await target.evaluate(setInputValue, value);
}
