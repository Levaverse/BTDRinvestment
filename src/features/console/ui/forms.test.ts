import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApproveSellForm, ReaddressForm, rejectionText, ResumeForm, SettleForm } from "./forms";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
const html = (el: ReactElement) => renderToStaticMarkup(el);
const inputs = (s: string) => s.match(/<input[^>]*>/g) ?? [];

describe("控制台表单的初始状态", () => {
  it("人工结清的原因不预填，两样都没填时不能提交（plan 2.9，C7）", () => {
    const s = html(createElement(SettleForm, { payoutId: "p" }));
    expect(s).toContain("结清原因");
    for (const i of inputs(s)) expect(i).toContain('value=""');
    expect(s).toMatch(/<button[^>]*disabled=""/);
  });

  it("动态码框遮住内容，但仍是文本框（C12 F5）", () => {
    for (const el of [createElement(ApproveSellForm, { proposalId: "p" }), createElement(ResumeForm, { pauseSnapshot: "s" }), createElement(ReaddressForm, { payoutId: "p" }), createElement(SettleForm, { payoutId: "p" })]) {
      const code = inputs(html(el)).find((i) => i.includes('name="code"'));
      expect(code).toMatch(/class="[^"]*masked/);
      expect(code).not.toContain("type=");
    }
  });

  it("每种要发起人重新看过或稍等的拒绝都有自己的提示", () => {
    const generic = rejectionText("whatever");
    for (const r of ["floor-changed", "pause-changed", "tx-in-flight", "tx-already-used", "too-many-requests"]) expect(rejectionText(r), r).not.toBe(generic);
  });
});
