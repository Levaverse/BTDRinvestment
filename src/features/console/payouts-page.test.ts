import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Payout } from "@/lib/contracts/payout";

// 付款单页（审查 r2 F1，docs/decisions/console.md C18）：凭证没核销的"金额不符"、没被换版的，列在待付里并给"提交付款凭证"表单；
// 少付（已核销，差额走补付单）和已被新版本取代的不给。合成编号、合成地址。
const base = {
  scope: "e2e-console-r2-page", version: 1, previousId: null, voidReason: null, kind: "redemption", redemptionId: "00000000-0000-4000-8000-0000000000f0",
  refundDepositId: null, refundClaimId: null, payoutAddress: "0x" + "c3".repeat(20), chainId: 8453, usdcContract: "0x" + "a1".repeat(20), createdAt: "2026-12-30T15:00:00.000Z",
} as const;
const payout = (id: string, over: Partial<Payout>): Payout => ({ ...base, id, amount: "120", status: "pending", mismatchReason: null, txHash: null, ...over });
const ids = { wrong: "00000000-0000-4000-8000-0000000000a1", short: "00000000-0000-4000-8000-0000000000a2", old: "00000000-0000-4000-8000-0000000000a3", next: "00000000-0000-4000-8000-0000000000a4" };
const payouts = [
  payout(ids.wrong, { amount: "111.11", status: "mismatch", mismatchReason: "wrong-address" }),
  payout(ids.short, { amount: "222.22", status: "mismatch", mismatchReason: "short", txHash: "0x" + "c2".repeat(32) }),
  payout(ids.old, { amount: "333.33", status: "mismatch", mismatchReason: "wrong-chain" }),
  payout(ids.next, { amount: "444.44", status: "frozen", previousId: ids.old, version: 2 }),
];
let inFlight: unknown[] = [];

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("@/lib/auth/session", () => ({ requireOwner: async () => ({ ok: true }), pageGuard: async () => ({}) }));
vi.mock("@/features/console/web", () => ({
  readAsOwner: async () => ({ open: payouts, history: payouts, commands: [], inFlight, occupied: { used: ["8453:" + "0x" + "c2".repeat(32)], inFlight: [] } }),
}));

const itemOf = (html: string, amount: string) => html.split("<li").find((li) => li.includes(amount)) ?? "";

describe("付款单页的更正凭证入口", () => {
  it("凭证没核销、没换版的金额不符在待付里有提交付款凭证；少付、已换版的没有", async () => {
    inFlight = [];
    const { default: PayoutsPage } = await import("@/app/payouts/page");
    const html = renderToStaticMarkup(await PayoutsPage());
    const [open, history] = html.split("历史");
    expect(open).toContain("111.11");
    expect(itemOf(html, "111.11")).toContain("提交付款凭证");
    expect(itemOf(html, "222.22")).not.toContain("提交付款凭证");
    expect(itemOf(html, "333.33")).not.toContain("提交付款凭证");
    expect(history).toContain("222.22");
    expect(history).toContain("333.33");
  });

  it("更正凭证提交后、处理完之前：显示等待链上核对，不再给表单", async () => {
    inFlight = [{ kind: "payout-proof", target: ids.wrong, payload: {}, verifyStatus: "pending", execStatus: "pending" }];
    const { default: PayoutsPage } = await import("@/app/payouts/page");
    const item = itemOf(renderToStaticMarkup(await PayoutsPage()), "111.11");
    expect(item).toContain("等待链上核对");
    expect(item).not.toContain("提交付款凭证");
  });
});
