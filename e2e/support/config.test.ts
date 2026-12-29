import { describe, expect, it } from "vitest";
import config from "../../playwright.config";

// 地基返修（a5 F2、F5）：Playwright 配置里两处护栏。
describe("playwright.config.ts", () => {
  it("不录 trace：trace 会记下调试接口请求头里的 DEBUG_TOKEN 和填进页面的动态码（plan 3.1、4.6）", () => {
    expect(config.use?.trace).toBe("off");
    for (const p of config.projects ?? []) expect(p.use?.trace ?? "off", p.name).toBe("off");
  });
  it("禁用 Service Worker：BrowserContext.route 看不到 Service Worker 接管的请求，浏览器外呼护栏会漏（plan 3.1）", () => {
    expect(config.use?.serviceWorkers).toBe("block");
    for (const p of config.projects ?? []) expect(p.use?.serviceWorkers ?? "block", p.name).toBe("block");
  });
  it("桌面、手机两个项目照旧", () => {
    expect((config.projects ?? []).map((p) => p.name)).toEqual(["desktop", "mobile"]);
  });
});
