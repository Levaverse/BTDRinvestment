import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdapters } from "./index";
import { createExchange, MainnetBlockedError } from "./exchange";
import { testGate } from "./exchange/test-gate";
import { egressAttemptsSince, egressSnapshot, EgressBlockedError, guardEgress, request } from "./http";
import { createChain } from "./chain";
import { mockTransport } from "./transport";
import { TRANSFER_TOPIC } from "./chain/parse";

afterEach(() => vi.unstubAllEnvs());
const order = { side: "BUY" as const, price: "3.06", quantity: "32", clientOrderId: "scout-1-1-0123456789abcdef0123456789" };

describe("交易闸 ALLOW_MAINNET（plan 3.2）", () => {
  it("没有 ALLOW_MAINNET 时真实下单抛错，一个请求都不发", async () => {
    let called = 0;
    const ex = createExchange(async () => { called += 1; return { status: 200, headers: {}, text: "{}" }; }, { real: true, keys: { tradeKey: "k", tradeSecret: "s" } });
    vi.stubEnv("ALLOW_MAINNET", "");
    await expect(ex.placeOrder(order, testGate({ mode: "live" }))).rejects.toBeInstanceOf(MainnetBlockedError);
    vi.stubEnv("ALLOW_MAINNET", "true");
    vi.stubEnv("TRADING_MODE", "shadow");
    await expect(ex.placeOrder(order, testGate({ mode: "shadow" }))).rejects.toBeInstanceOf(MainnetBlockedError);
    vi.stubEnv("TRADING_MODE", "trial");
    await expect(ex.placeOrder(order, testGate({ mode: "live" }))).rejects.toThrow(/不一致/);
    expect(called).toBe(0);
  });
  it("ALLOW_MAINNET=true、模式 live 且与 runner 配置一致才发出", async () => {
    vi.stubEnv("ALLOW_MAINNET", "true");
    vi.stubEnv("TRADING_MODE", "live");
    let body = "";
    const ex = createExchange(async (r) => { body = r.body ?? ""; return { status: 200, headers: {}, text: JSON.stringify({ status: "S", orderId: "o1" }) }; }, { real: true, keys: { tradeKey: "k", tradeSecret: "s" } });
    expect(await ex.placeOrder(order, testGate({ mode: "live" }))).toEqual({ ok: true, value: { status: "accepted", orderId: "o1" } });
    expect(body).toMatch(/symbol=BTDR&type=LIMIT&timeInForce=DAY&tradingSession=RTH&quoteAsset=USDC&walletType=CARD&tokenize=false/);
  });
});

describe("真实外呼为零（foundation:no-egress 的单元部分）", () => {
  it("Mock 模式下任何真实外呼都抛错并计数，没有真的发出去", async () => {
    vi.stubEnv("ADAPTER_MODE", "mock");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const before = egressSnapshot();
    await expect(request("exchange", { method: "GET", url: "https://api.binance.com/api/v3/ping" })).rejects.toBeInstanceOf(EgressBlockedError);
    expect(() => guardEgress("llm", "spawn")).toThrow(EgressBlockedError);
    expect(egressAttemptsSince(before)).toEqual({ real: 0, blocked: 2, spawns: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it("默认的适配器集合全是 Mock；ADAPTER_MODE=real 只在 runner 上生效", () => {
    const a = createAdapters({ env: {} });
    expect([a.exchange.real, a.edgar.real, a.market.real, a.llm.real, a.mailer.real, a.privy.real, a.chain.real, a.inbox.real]).toEqual(Array(8).fill(false));
    expect(createAdapters({ env: { ADAPTER_MODE: "real" } }).exchange.real).toBe(false);
    expect(createAdapters({ env: { ADAPTER_MODE: "real", RUNNER_ENV: "production" } }).exchange.real).toBe(true);
    const sandbox = createAdapters({ env: { ADAPTER_MODE: "sandbox" } });
    expect([sandbox.edgar.real, sandbox.exchange.real, sandbox.llm.real]).toEqual([true, false, false]);
  });
});

describe("Mock 交易所能模拟的情形（plan 3.1）", () => {
  const ex = (script: Parameters<typeof mockTransport>[0]) => createExchange(mockTransport(script, () => new Date("2027-01-05T15:00:00Z")), { real: false });
  it("超时但其实成交：下单结果不明，按同一编号查单得到成交", async () => {
    const e = ex({ "POST /sapi/v1/equity/order/place": { timeout: true }, "GET /sapi/v1/equity/order/detail": { body: { orderId: "o", status: "FILLED", filledQty: "32", avgFilledPrice: "3.05", fee: "0.17" } } });
    expect(await e.placeOrder(order, testGate({ mode: "live" }))).toMatchObject({ ok: false, failure: { kind: "unknown" } });
    expect(await e.orderDetail(order.clientOrderId)).toMatchObject({ ok: true, value: { status: "FILLED", terminal: true } });
  });
  it("部分成交、拒单、查不到订单、返回代币、余额与账本不符", async () => {
    const e = ex({
      "GET /sapi/v1/equity/order/detail": [{ body: { orderId: "o", status: "PARTIALLY_FILLED", filledQty: "10", avgFilledPrice: "3.05" } }, { body: { orderId: "o", status: "REJECTED", filledQty: "0" } }, { http: 400, body: { code: -2013, msg: "synthetic order does not exist" } }],
      "POST /sapi/v1/asset/get-funding-asset": [{ body: [{ asset: "USDC", free: "900.00", locked: "0" }, { asset: "BTDRon", free: "1" }] }, { body: [{ asset: "USDC", free: "850.00", locked: "0" }] }],
    });
    expect(await e.orderDetail("x")).toMatchObject({ ok: true, value: { status: "PARTIALLY_FILLED", terminal: false, filledQty: "10" } });
    expect(await e.orderDetail("x")).toMatchObject({ ok: true, value: { status: "REJECTED", terminal: true } });
    expect(await e.orderDetail("x")).toMatchObject({ ok: false, failure: { kind: "error", code: -2013 } });
    expect(await e.balances()).toMatchObject({ ok: true, value: { tokens: ["BTDRon"] } });
    expect(await e.balances()).toMatchObject({ ok: true, value: { usdcFree: "850.00" } });
  });
  it("充值待确认、要求补填汇款人信息、站内转账", async () => {
    const e = ex({ "GET /sapi/v1/capital/deposit/hisrec": { body: [
      { id: "d1", amount: "100", coin: "USDC", network: "BASE", status: 0, txId: "0x01", travelRuleStatus: 0 },
      { id: "d2", amount: "100", coin: "USDC", network: "BASE", status: 1, txId: "0x02", travelRuleStatus: 1 },
      { id: "d3", amount: "100", coin: "USDC", network: "BASE", status: 1, txId: "Off-chain transfer 1", travelRuleStatus: 0 },
    ] } });
    const r = await e.depositHistory(0, 1);
    expect(r.ok && r.value.map((d) => d.verdict)).toEqual(["wait", "review", "ignore"]);
  });
});

describe("Mock 公链能模拟的情形（plan 3.1）", () => {
  const usdc = "0x00000000000000000000000000000000000000a1";
  const to = "0x00000000000000000000000000000000000000b0";
  const pad = (a: string) => "0x" + a.slice(2).padStart(64, "0");
  const t = (hash: string, time: string, contract = usdc) => ({ blockNum: "0x10", hash, uniqueId: `${hash}:log:0`, rawContract: { address: contract, value: "0x1dcd6500", decimal: "0x6" }, metadata: { blockTimestamp: time } });
  // 回执按真实形状写（交易编号、区块号、日志序号）：Mock 也按严格规则核（a2 返修 F26，地基返修收尾）。
  const receipt = (recipient: string, hash: string) => ({ body: { jsonrpc: "2.0", id: 1, result: { status: "0x1", transactionHash: hash, blockNumber: "0x10", logs: [{ address: usdc, topics: [TRANSFER_TOPIC, pad(to), pad(recipient)], data: "0x" + "1dcd6500".padStart(64, "0"), logIndex: "0x0" }] } } });
  it("认领窗口之外的转账、转到别的地址、不是原生 USDC 都不返回", async () => {
    const h = (n: number) => "0x" + n.toString(16).padStart(64, "0");
    const script = {
      "rpc eth_chainId": { body: { jsonrpc: "2.0", id: 1, result: "0x2105" } },
      "rpc alchemy_getAssetTransfers": { body: { jsonrpc: "2.0", id: 1, result: { transfers: [t(h(1), "2027-01-05T14:00:00Z"), t(h(2), "2027-01-05T15:00:00Z"), t(h(3), "2027-01-05T15:10:00Z", "0x00000000000000000000000000000000000000ff"), t(h(4), "2027-01-05T15:20:00Z")] } } },
      "rpc eth_getBlockByNumber": { body: { jsonrpc: "2.0", id: 1, result: { number: "0x20" } } },
      [`rpc eth_getTransactionReceipt:${h(2)}`]: receipt("0x00000000000000000000000000000000000000c9", h(2)),
      [`rpc eth_getTransactionReceipt:${h(4)}`]: receipt(to, h(4)),
    };
    const chain = createChain(() => mockTransport(script, () => new Date("2027-01-05T16:00:00Z")), { real: false });
    const r = await chain.usdcTransfersTo({ chainId: 8453, to, usdc, windowStart: "2027-01-05T14:40:00Z", windowEnd: "2027-01-05T16:00:00Z", amount: "500.000000" });
    expect(r).toMatchObject({ ok: true, value: { transfers: [expect.objectContaining({ txHash: h(4), finalized: true })] } });
    expect(r.ok && r.value.transfers).toHaveLength(1);
  });
});
