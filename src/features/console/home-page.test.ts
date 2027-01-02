import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

// 首页有一项读不到时，不能替下单入口担保"不会下单"（docs/decisions/console.md C14 F5）。
vi.mock("@/lib/auth/session", () => ({ requireOwner: async () => ({ ok: true }), pageGuard: async () => ({}) }));
vi.mock("@/features/console/web", () => ({
  readAsOwner: async () => {
    throw new Error("notifications unreadable");
  },
}));

it("状态读不全：显示无法判断，不说不会下单、已停", async () => {
  const { default: HomePage } = await import("@/app/page");
  const html = renderToStaticMarkup(await HomePage());
  expect(html).toContain("无法判断");
  expect(html).not.toMatch(/不会下单|已停|全停/);
});
