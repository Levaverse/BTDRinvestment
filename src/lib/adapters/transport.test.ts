import { describe, expect, it } from "vitest";
import { createChain } from "./chain";
import { MOCK_CHAIN_BLOCK_SECONDS, mockTransport, type Script } from "./transport";

// Mock 公链的合成时间线（地基返修收尾，a6 返修报告 F24）：场景可以声明一个高于最终确认块的链头，
// 用来表达"区块已经出了、还没最终确认"。原来链头恒等于最终确认块，高于它的块一律不存在。
const NOW = new Date("2027-02-03T15:00:00Z");
const nowSec = NOW.getTime() / 1000;
const rpcBody = (result: unknown) => ({ body: { jsonrpc: "2.0", id: 1, result } });
const ask = async (script: Script, key: string) => {
  const r = await mockTransport(script, () => NOW)({ method: "POST", url: "https://rpc.invalid", key });
  return (JSON.parse(r.text) as { result: { number: string; timestamp: string } | null }).result;
};

describe("Mock 公链：声明链头", () => {
  const finalizedOnly: Script = { "rpc eth_getBlockByNumber": rpcBody({ number: "0x20" }) };
  const withHead: Script = { ...finalizedOnly, "rpc eth_getBlockByNumber:latest": rpcBody({ number: "0x34" }) };

  it("没声明：链头就是最终确认块，高于它的块不存在（原来的行为）", async () => {
    expect(await ask(finalizedOnly, "rpc eth_getBlockByNumber:latest")).toEqual({ number: "0x20", timestamp: "0x" + nowSec.toString(16) });
    expect(await ask(finalizedOnly, "rpc eth_getBlockByNumber:0x30")).toBeNull();
  });
  it("声明了链头 0x34：latest 按合成时间线回答（时间是此刻），0x30 存在且早 4 块；高于链头的不存在；最终确认块不变", async () => {
    expect(await ask(withHead, "rpc eth_getBlockByNumber:latest")).toEqual({ number: "0x34", timestamp: "0x" + nowSec.toString(16) });
    expect(await ask(withHead, "rpc eth_getBlockByNumber:0x30")).toEqual({ number: "0x30", timestamp: "0x" + (nowSec - 4 * MOCK_CHAIN_BLOCK_SECONDS).toString(16) });
    expect(await ask(withHead, "rpc eth_getBlockByNumber:0x35")).toBeNull();
    expect(await ask(withHead, "rpc eth_getBlockByNumber")).toEqual({ number: "0x20" });
  });
  it("明确写了 timestamp 的 latest 照原样返回；链头低于最终确认块是场景写错，报错", async () => {
    const explicit: Script = { ...finalizedOnly, "rpc eth_getBlockByNumber:latest": rpcBody({ number: "0x21", timestamp: "0x1" }) };
    expect(await ask(explicit, "rpc eth_getBlockByNumber:latest")).toEqual({ number: "0x21", timestamp: "0x1" });
    const below: Script = { ...finalizedOnly, "rpc eth_getBlockByNumber:latest": rpcBody({ number: "0x10" }) };
    await expect(ask(below, "rpc eth_getBlockByNumber:0x5")).rejects.toThrow(/低于最终确认块/);
  });
  it("公链适配器：链头之下、最终确认块之上的转账在查询范围里，标为没确认（已看到）", async () => {
    const H = "0x" + "e1ff".padStart(64, "0");
    const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const TO = "0x00000000000000000000000000000000000000b0";
    const pad = (a: string) => "0x" + a.slice(2).padStart(64, "0");
    const script: Script = {
      ...withHead,
      "rpc eth_chainId": rpcBody("0x2105"),
      "rpc alchemy_getAssetTransfers": rpcBody({ transfers: [{ hash: H, uniqueId: `${H}:log:0`, blockNum: "0x30", to: TO, rawContract: { address: USDC, value: "0x1dcd6500", decimal: "0x6" }, metadata: { blockTimestamp: new Date((nowSec - 4 * MOCK_CHAIN_BLOCK_SECONDS) * 1000).toISOString() } }] }),
      [`rpc eth_getTransactionReceipt:${H}`]: rpcBody({ status: "0x1", transactionHash: H, blockNumber: "0x30", logs: [{ address: USDC, topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad("0x00000000000000000000000000000000000000e9"), pad(TO)], data: "0x" + "1dcd6500".padStart(64, "0"), logIndex: "0x0" }] }),
    };
    const chain = createChain(() => mockTransport(script, () => NOW), { real: false });
    const r = await chain.usdcTransfersTo({ chainId: 8453, to: TO, usdc: USDC, windowStart: new Date(NOW.getTime() - 75 * 60_000).toISOString(), windowEnd: new Date(NOW.getTime() + 5 * 60_000).toISOString(), amount: "500.00" });
    expect(r).toMatchObject({ ok: true, value: { transfers: [{ txHash: H, blockNumber: 0x30, finalized: false }], windowFinalized: false, toBlock: 0x34 } });
    expect(r.ok && (r.value.fromBlock ?? Infinity) <= 0x30).toBe(true);
  });
});
