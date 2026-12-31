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

describe("Mock 公链：固定时间线（发起人 2026-12-29 定，报告第 6 条）", () => {
  const GENESIS = "2027-02-03T03:45:00Z";
  const g = new Date(GENESIS).getTime() / 1000;
  const transfer = (blockNum: string, blockTimestamp: string) => ({ blockNum, hash: "0x" + blockNum.slice(2).padStart(64, "0"), metadata: { blockTimestamp } });
  const fixed = (extra: Script = {}): Script => ({
    "mock timeline": { body: { genesis: GENESIS } },
    "rpc eth_getBlockByNumber": rpcBody({ number: "0x2e" }),
    "rpc eth_getBlockByNumber:latest": rpcBody({ number: "0x30" }),
    ...extra,
  });
  const at = async (script: Script, now: Date, key: string, body?: string) => {
    const r = await mockTransport(script, () => now)({ method: "POST", url: "https://rpc.invalid", key, body });
    return JSON.parse(r.text) as { result: { number: string; timestamp: string; transfers?: Array<{ blockNum: string }> } | null };
  };
  it("各块时间是创世时刻 + 块号 × 15 分钟，不随步骤时钟变（创世块也是合成的）", async () => {
    for (const now of [new Date("2027-02-03T15:50:00Z"), new Date("2027-02-03T15:59:00Z")]) {
      expect((await at(fixed(), now, "rpc eth_getBlockByNumber:0x30")).result).toEqual({ number: "0x30", timestamp: "0x" + (g + 48 * MOCK_CHAIN_BLOCK_SECONDS).toString(16) });
      expect((await at(fixed(), now, "rpc eth_getBlockByNumber:latest")).result?.number).toBe("0x30");
      expect((await at(fixed(), now, "rpc eth_getBlockByNumber:0x0")).result).toEqual({ number: "0x0", timestamp: "0x" + g.toString(16) });
      expect((await at(fixed(), now, "rpc eth_getBlockByNumber:0x31")).result).toBeNull();
    }
  });
  it("链头的时间晚于这一步的时钟是场景写错，报错", async () => {
    await expect(at(fixed(), new Date("2027-02-03T15:44:59Z"), "rpc eth_getBlockByNumber:latest")).rejects.toThrow("晚于这一步的时钟");
  });
  it("转账只回应请求的块范围、且不高于链头；转账时间和所在块对不上就报错", async () => {
    const script = fixed({ "rpc alchemy_getAssetTransfers": rpcBody({ transfers: [transfer("0x2b", "2027-02-03T14:30:00Z"), transfer("0x30", "2027-02-03T15:45:00.000Z"), transfer("0x32", "2027-02-03T16:15:00Z")] }) });
    const now = new Date("2027-02-03T15:55:00Z");
    const ask = (fromBlock: string, toBlock?: string) => at(script, now, "rpc alchemy_getAssetTransfers", JSON.stringify({ params: [{ fromBlock, ...(toBlock ? { toBlock } : {}) }] }));
    expect((await ask("0x2c", "0x31")).result?.transfers?.map((t) => t.blockNum)).toEqual(["0x30"]);
    expect((await ask("0x0")).result?.transfers?.map((t) => t.blockNum)).toEqual(["0x2b", "0x30"]);
    const wrong = fixed({ "rpc alchemy_getAssetTransfers": rpcBody({ transfers: [transfer("0x30", "2027-02-03T15:50:00Z")] }) });
    await expect(at(wrong, now, "rpc alchemy_getAssetTransfers", JSON.stringify({ params: [{ fromBlock: "0x0" }] }))).rejects.toThrow("对不上");
  });
  it("第五轮审查 F3：写了 blockMinutes 时块 n = 创世 + n × blockMinutes 分钟；转账时间按新间隔核对；不是 1 到 60 的整数报错", async () => {
    const five = (extra: Script = {}): Script => ({ ...fixed(extra), "mock timeline": { body: { genesis: GENESIS, blockMinutes: 5 } } });
    const now = new Date("2027-02-03T15:55:00Z");
    expect((await at(five(), now, "rpc eth_getBlockByNumber:0x30")).result).toEqual({ number: "0x30", timestamp: "0x" + (g + 48 * 300).toString(16) });
    const ok = five({ "rpc alchemy_getAssetTransfers": rpcBody({ transfers: [transfer("0x30", "2027-02-03T07:45:00Z")] }) });
    expect((await at(ok, now, "rpc alchemy_getAssetTransfers", JSON.stringify({ params: [{ fromBlock: "0x0" }] }))).result?.transfers).toHaveLength(1);
    const stale = five({ "rpc alchemy_getAssetTransfers": rpcBody({ transfers: [transfer("0x30", "2027-02-03T15:45:00Z")] }) });
    await expect(at(stale, now, "rpc alchemy_getAssetTransfers", JSON.stringify({ params: [{ fromBlock: "0x0" }] }))).rejects.toThrow("对不上");
    for (const bad of [0, 61, 2.5, "5"]) {
      const script: Script = { ...fixed(), "mock timeline": { body: { genesis: GENESIS, blockMinutes: bad } } };
      await expect(at(script, now, "rpc eth_getBlockByNumber:0x10"), String(bad)).rejects.toThrow("blockMinutes");
    }
  });
  it("没写 mock timeline 时照旧：转账原样返回，块时间跟着步骤时钟（明确写了 :0x0 的场景也一样，例如 chain-sample）", async () => {
    const script: Script = { "rpc eth_getBlockByNumber": rpcBody({ number: "0x20" }), "rpc alchemy_getAssetTransfers": rpcBody({ transfers: [transfer("0x10", "2027-01-01T00:00:00Z")] }) };
    expect((await at(script, NOW, "rpc alchemy_getAssetTransfers", JSON.stringify({ params: [{ fromBlock: "0x18" }] }))).result?.transfers).toHaveLength(1);
  });
});
