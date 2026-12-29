import { describe, expect, it } from "vitest";
import type { Transport } from "../transport";
import { createChain, MAX_TRANSFER_PAGES } from "./index";

// 公链适配器翻页（审查返修 R1-F6/R2-F10）：翻到保护上限仍有 pageKey 时结果不完整，必须返回不可用。
const TO = "0x00000000000000000000000000000000000000b0";
const USDC = "0x00000000000000000000000000000000000000a1";
const q = { chainId: 8453, to: TO, usdc: USDC, windowStart: "2027-01-05T00:00:00Z", windowEnd: "2027-01-06T00:00:00Z" };

function transport(pagesWithNext: number): { t: Transport; calls: () => number } {
  let transferCalls = 0;
  const t: Transport = async (req) => {
    const body = (key: string): unknown => {
      if (key === "rpc eth_chainId") return { result: "0x2105" };
      if (key === "rpc eth_getBlockByNumber") return { result: { number: "0x20" } };
      if (key === "rpc alchemy_getAssetTransfers") {
        transferCalls++;
        return { result: { transfers: [], ...(transferCalls <= pagesWithNext ? { pageKey: `p${transferCalls}` } : {}) } };
      }
      return { result: null };
    };
    return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: 1, ...(body(req.key) as object) }), headers: {}, timedOut: false };
  };
  return { t, calls: () => transferCalls };
}

describe("usdcTransfersTo 翻页", () => {
  it("最后一页没有 pageKey：正常返回", async () => {
    const { t, calls } = transport(3);
    expect(await createChain(() => t, { real: false }).usdcTransfersTo(q)).toEqual({ ok: true, value: [] });
    expect(calls()).toBe(4);
  });
  it("翻到上限还有下一页：不可用（旧实现返回成功）", async () => {
    const { t, calls } = transport(MAX_TRANSFER_PAGES);
    expect(await createChain(() => t, { real: false }).usdcTransfersTo(q)).toEqual({ ok: false, reason: "unavailable" });
    expect(calls()).toBe(MAX_TRANSFER_PAGES);
  });
  it("正好在上限那一页结束：正常返回", async () => {
    const { t } = transport(MAX_TRANSFER_PAGES - 1);
    expect(await createChain(() => t, { real: false }).usdcTransfersTo(q)).toEqual({ ok: true, value: [] });
  });
});
