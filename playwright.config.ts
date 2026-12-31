import { defineConfig, devices } from "@playwright/test";
import "./e2e/support/env";

// 附录 B.4：BASE_URL 指向预览；没有就自动起本机开发服务器（端口读 PORT，不借用别人的服务）。
const port = Number(process.env.PORT ?? "3000");
const baseURL = process.env.BASE_URL ?? `http://127.0.0.1:${port}`;
const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;

export default defineConfig({
  testDir: "./e2e",
  testMatch: ["acceptance/**/*.spec.ts", "features/**/*.spec.ts"],
  globalSetup: "./e2e/support/global-setup.ts",
  fullyParallel: true,
  forbidOnly: true,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [
    ["html", { outputFolder: "playwright-report", open: "never" }],
    ["json", { outputFile: "test-results/results.json" }],
    ["list"],
  ],
  use: {
    baseURL,
    // 地基返修（a5 F2）：不录 trace。trace 会记下每次调用的参数和网络活动：调试接口请求头里的 DEBUG_TOKEN、填进页面的动态码都会进去，
    // 而 e2e 工作流会上传报告目录；plan 3.1"口令不进网址和日志"、4.6"测试报告里只出现状态，不出现码"。
    // 这与手册 B.4"trace 只在失败时保留"冲突，取计划（偏差写在 docs/stage0-fixes/a5.md）。失败时靠截图、报告里的错误和 /debug 读回排查。
    trace: "off",
    screenshot: "on",
    // 地基返修（a5 F5）：BrowserContext.route 看不到 Service Worker 接管的请求（Playwright 文档），
    // 不让页面注册 Service Worker，浏览器外呼护栏（./e2e/support/egress.ts）才拦得全。
    serviceWorkers: "block",
    extraHTTPHeaders: bypass ? { "x-vercel-protection-bypass": bypass, "x-vercel-set-bypass-cookie": "true" } : {},
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "mobile", use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
  webServer: process.env.BASE_URL
    ? undefined
    : {
        command: `corepack pnpm exec next dev --port ${port} --hostname 127.0.0.1`,
        url: `${baseURL}/api/health`,
        reuseExistingServer: false,
        timeout: 180_000,
      },
});
