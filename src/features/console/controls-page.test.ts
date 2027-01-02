import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ControlsData } from "./read";

// 暂停恢复页（审查 r3 F4，docs/decisions/console.md C19）：按实际生效的级别显示；暂停指令已生效、后台还没落账时如实说明，
// 不会同时显示"当前暂停级别：正常"和"暂停已生效"；这时也不给恢复。合成状态。
const state = (pauseLevel: "none" | "buy" | "all") => ({
  scope: "e2e-console-r3-controls-page", mode: "watch", pauseLevel, acknowledgedFlags: [], followSwitch: "off", followEverOn: false,
  pauseReasons: pauseLevel === "none" ? [] : [{ level: pauseLevel, reason: "合成原因", at: "2026-12-30T15:00:00.000Z" }],
  updatedAt: "2026-12-30T15:00:00.000Z", updatedBy: "fixture",
}) as unknown as NonNullable<ControlsData["state"]>;
let data: ControlsData;

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("@/lib/auth/session", () => ({ requireOwner: async () => ({ ok: true }), pageGuard: async () => ({}) }));
vi.mock("@/features/console/web", () => ({ readAsOwner: async () => data }));

const render = async () => {
  const { default: ControlsPage } = await import("@/app/controls/page");
  return renderToStaticMarkup(await ControlsPage());
};

describe("暂停恢复页的暂停级别", () => {
  it("正常状态下提交了暂停全部交易、runner 还没处理：显示全停和暂停已生效，说明等后台处理，不显示正常", async () => {
    data = { state: state("none"), pendingPause: true, effective: "all", commands: [], resumeInFlight: false };
    const html = await render();
    expect(html).toContain("当前暂停级别：全停");
    expect(html).toContain("暂停已生效");
    expect(html).toContain("后台还没处理完");
    expect(html).not.toContain("正常");
  });

  it("停买中又有暂停指令待处理：按全停显示，列出原因但不给恢复表单", async () => {
    data = { state: state("buy"), pendingPause: true, effective: "all", commands: [], resumeInFlight: false };
    const html = await render();
    expect(html).toContain("当前暂停级别：全停");
    expect(html).toContain("合成原因");
    expect(html).toContain("处理完再恢复");
    expect(html).not.toMatch(/<input/);
  });

  it("恢复已提交、还没处理：不再给恢复表单", async () => {
    data = { state: state("buy"), pendingPause: false, effective: "buy", commands: [], resumeInFlight: true };
    const html = await render();
    expect(html).toContain("当前暂停级别：停买");
    expect(html).toContain("恢复已提交");
    expect(html).not.toMatch(/<input/);
  });

  it("停买、没有在途指令：给恢复表单", async () => {
    data = { state: state("buy"), pendingPause: false, effective: "buy", commands: [], resumeInFlight: false };
    const html = await render();
    expect(html).toMatch(/<input/);
    expect(html).not.toContain("暂停已生效");
  });
});
