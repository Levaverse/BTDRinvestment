import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import type { Transport } from "../transport";
import { createChain } from "./index";
import { TRANSFER_TOPIC } from "./parse";

// E1b 返修（l1）：G-g2-05。人工归属与付款凭证核对要按交易编号读"实际"的链、收款方、合约、金额和区块时刻；
// usdcTransfersTo 按预期的收款方与合约过滤，结果里没有实际收款方，分不出地址错误、链错误、币种错误。
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OTHER = getAddress("0x00000000000000000000000000000000000000d1");
const PAYEE = getAddress("0x00000000000000000000000000000000000000c3");
const WRONG = getAddress("0x00000000000000000000000000000000000000c9");
const FROM = getAddress("0x00000000000000000000000000000000000000e1");
const HASH = "0x" + "d7".repeat(32);
const pad = (a: string) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();
const amount = (usdc: number) => "0x" + BigInt(Math.round(usdc * 1_000_000)).toString(16);
const BLOCK_TIME = Date.parse("2027-02-05T15:00:00Z") / 1000;

type Fake = { chainHex?: string; receipt?: unknown; block?: unknown; finalized?: number };
function chainWith(f: Fake) {
  const seen: string[] = [];
  const t: Transport = async (req) => {
    seen.push(req.key);
    let result: unknown = null;
    if (req.key === "rpc eth_chainId") result = f.chainHex ?? "0x2105";
    else if (req.key === `rpc eth_getTransactionReceipt:${HASH}`) result = f.receipt ?? null;
    else if (req.key === "rpc eth_getBlockByNumber") result = { number: "0x" + (f.finalized ?? 200).toString(16) };
    else if (req.key.startsWith("rpc eth_getBlockByNumber:")) result = f.block ?? { number: "0x64", timestamp: "0x" + BLOCK_TIME.toString(16) };
    return { status: 200, headers: {}, text: JSON.stringify({ jsonrpc: "2.0", id: 1, result }) };
  };
  return { chain: createChain(() => t, { real: false }), seen };
}
const log = (contract: string, to: string, value: number, logIndex = 0) => ({ address: contract, topics: [TRANSFER_TOPIC, pad(FROM), pad(to)], data: amount(value), logIndex: "0x" + logIndex.toString(16) });
const receipt = (logs: unknown[], status = "0x1") => ({ status, transactionHash: HASH, blockNumber: "0x64", logs });

describe("transferByHash（W-24 补充）", () => {
  it("读出实际的链编号、收款方、合约、金额、区块时间与是否最终确认", async () => {
    const { chain } = chainWith({ receipt: receipt([log(USDC, PAYEE, 619)]) });
    expect(await chain.transferByHash({ chainId: 8453, txHash: HASH, usdc: USDC })).toEqual({
      ok: true,
      value: {
        found: true, chainId: 8453, txHash: HASH, blockNumber: 100, blockTime: "2027-02-05T15:00:00.000Z", finalized: true, success: true,
        transfers: [{ logIndex: 0, contract: USDC, from: FROM, to: PAYEE, isUsdc: true, value: "619.000000" }],
      },
    });
  });
  it("收款方不对、币种不对都原样交出实际值（调用方据此判 wrong-address、wrong-token）；没最终确认、交易失败也标明", async () => {
    const wrong = await chainWith({ receipt: receipt([log(USDC, WRONG, 619), log(OTHER, PAYEE, 619, 1)]), finalized: 99 }).chain.transferByHash({ chainId: 8453, txHash: HASH, usdc: USDC });
    expect(wrong).toMatchObject({ ok: true, value: { found: true, finalized: false, transfers: [{ to: WRONG, isUsdc: true, value: "619.000000" }, { contract: OTHER, to: PAYEE, isUsdc: false, value: null }] } });
    const failed = await chainWith({ receipt: receipt([], "0x0") }).chain.transferByHash({ chainId: 8453, txHash: HASH, usdc: USDC });
    expect(failed).toMatchObject({ ok: true, value: { found: true, success: false, transfers: [] } });
  });
  it("这条链上没有这笔交易：found = false（在别的链上查得到时，调用方判 wrong-chain）", async () => {
    const r = await chainWith({}).chain.transferByHash({ chainId: 8453, txHash: HASH, usdc: USDC });
    expect(r).toEqual({ ok: true, value: { found: false, chainId: 8453, txHash: HASH } });
  });
  it("读不清就不可用：链编号不对、回执交易编号或块号对不上、区块时间读不出、日志缺字段、交易编号写法不对", async () => {
    expect(await chainWith({ chainHex: "0xa4b1" }).chain.transferByHash({ chainId: 8453, txHash: HASH, usdc: USDC })).toEqual({ ok: false, reason: "wrong-chain" });
    expect(await chainWith({ receipt: { ...receipt([]), transactionHash: "0x" + "00".repeat(32) } }).chain.transferByHash({ chainId: 8453, txHash: HASH, usdc: USDC })).toEqual({ ok: false, reason: "unavailable" });
    expect(await chainWith({ receipt: receipt([]), block: { number: "0x65", timestamp: "0x1" } }).chain.transferByHash({ chainId: 8453, txHash: HASH, usdc: USDC })).toEqual({ ok: false, reason: "unavailable" });
    expect(await chainWith({ receipt: receipt([]), block: { number: "0x64" } }).chain.transferByHash({ chainId: 8453, txHash: HASH, usdc: USDC })).toEqual({ ok: false, reason: "unavailable" });
    expect(await chainWith({ receipt: receipt([{ address: USDC, topics: [TRANSFER_TOPIC, pad(FROM), pad(PAYEE)], data: amount(1) }]) }).chain.transferByHash({ chainId: 8453, txHash: HASH, usdc: USDC })).toEqual({ ok: false, reason: "unavailable" });
    expect(await chainWith({ receipt: receipt([{ ...log(USDC, PAYEE, 1), topics: [TRANSFER_TOPIC, pad(FROM)] }]) }).chain.transferByHash({ chainId: 8453, txHash: HASH, usdc: USDC })).toEqual({ ok: false, reason: "unavailable" });
    expect(await chainWith({}).chain.transferByHash({ chainId: 8453, txHash: "0x12", usdc: USDC })).toEqual({ ok: false, reason: "unavailable" });
  });
});
