import { describe, expect, it } from "vitest";
import { mockTransport, type Transport } from "../transport";
import { createChain, MAX_TRANSFER_PAGES } from "./index";

// 公链适配器：翻页（审查返修 R1-F6/R2-F10）、按区块范围查（第二次审查 F8）、整个窗口是否最终确认（F7）、候选缺字段（F6）。
const TO = "0x00000000000000000000000000000000000000b0";
const USDC = "0x00000000000000000000000000000000000000a1";
const NOW = Date.parse("2027-01-05T16:00:00Z") / 1000;

type Fake = { latest: number; finalized: number; pagesWithNext?: number; transfers?: unknown[]; blockSeconds?: number; age?: (blocksBack: number) => number };
/** 一条假链：块 n 的时间 = NOW −（latest − n）× blockSeconds。记下每次转账查询的参数和探了几个块。 */
function fakeChain(f: Fake) {
  const sec = f.blockSeconds ?? 2;
  const transferParams: Array<Record<string, unknown>> = [];
  let probes = 0;
  const t: Transport = async (req) => {
    const body = JSON.parse(req.body ?? "{}") as { params: unknown[] };
    let result: unknown = null;
    if (req.key === "rpc eth_chainId") result = "0x2105";
    else if (req.key === "rpc eth_getBlockByNumber") result = { number: "0x" + f.finalized.toString(16) };
    else if (req.key.startsWith("rpc eth_getBlockByNumber:")) {
      probes++;
      const tag = String(body.params[0]);
      const n = tag === "latest" ? f.latest : Number.parseInt(tag, 16);
      const back = f.age ? f.age(f.latest - n) : (f.latest - n) * sec;
      result = n > f.latest ? null : { number: "0x" + n.toString(16), timestamp: "0x" + (NOW - back).toString(16) };
    } else if (req.key === "rpc alchemy_getAssetTransfers") {
      transferParams.push(body.params[0] as Record<string, unknown>);
      const i = transferParams.length;
      result = { transfers: i === 1 ? (f.transfers ?? []) : [], ...(i <= (f.pagesWithNext ?? 0) ? { pageKey: `p${i}` } : {}) };
    } else if (req.key.startsWith("rpc eth_getTransactionReceipt:")) result = { status: "0x0", logs: [] };
    return { status: 200, headers: {}, text: JSON.stringify({ jsonrpc: "2.0", id: 1, result }) };
  };
  return { chain: createChain(() => t, { real: false }), transferParams, probes: () => probes };
}
const iso = (s: number) => new Date(s * 1000).toISOString();
const query = (start: number, end: number) => ({ chainId: 8453, to: TO, usdc: USDC, windowStart: iso(start), windowEnd: iso(end) });

describe("usdcTransfersTo 翻页", () => {
  const q = query(NOW - 3600, NOW - 1800);
  it("最后一页没有 pageKey：正常返回", async () => {
    const f = fakeChain({ latest: 1000, finalized: 990, pagesWithNext: 3 });
    expect(await f.chain.usdcTransfersTo(q)).toMatchObject({ ok: true, value: { transfers: [] } });
    expect(f.transferParams).toHaveLength(4);
  });
  it("翻到上限还有下一页：不可用（旧实现返回成功）", async () => {
    const f = fakeChain({ latest: 1_000_000, finalized: 999_990, pagesWithNext: MAX_TRANSFER_PAGES });
    expect(await f.chain.usdcTransfersTo(q)).toEqual({ ok: false, reason: "unavailable" });
    expect(f.transferParams).toHaveLength(MAX_TRANSFER_PAGES);
  });
  it("正好在上限那一页结束：正常返回", async () => {
    const f = fakeChain({ latest: 1_000_000, finalized: 999_990, pagesWithNext: MAX_TRANSFER_PAGES - 1 });
    expect((await f.chain.usdcTransfersTo(q)).ok).toBe(true);
  });
});

describe("按区块范围查（第二次审查 F8，plan 3.1）", () => {
  it("把窗口换成区块范围：第一个不早于开始的块到最后一个不晚于结束的块；不再从创世块查", async () => {
    const f = fakeChain({ latest: 30_000_000, finalized: 29_999_000 });
    const r = await f.chain.usdcTransfersTo(query(NOW - 3600, NOW - 1801));
    expect(r).toMatchObject({ ok: true, value: { fromBlock: 30_000_000 - 1800, toBlock: 30_000_000 - 901 } });
    expect(f.transferParams[0]).toMatchObject({ fromBlock: "0x" + (30_000_000 - 1800).toString(16), toBlock: "0x" + (30_000_000 - 901).toString(16) });
    expect(f.transferParams.every((p) => p.fromBlock !== "0x0")).toBe(true);
    // 插值查找：三千万个块里找两个边界，探的块数远少于二分的约 50 次。
    expect(f.probes()).toBeLessThan(20);
  });
  it("一秒好几个块、几个块同一个时间（Arbitrum 那种）也能收敛到正确的边界", async () => {
    // 每秒 4 个块：往回第 k 个块的时间是 NOW − floor(k / 4)。
    const f = fakeChain({ latest: 5_000_000, finalized: 4_000_000, age: (k) => Math.floor(k / 4) });
    const r = await f.chain.usdcTransfersTo(query(NOW - 7200, NOW - 3600));
    expect(r).toMatchObject({ ok: true, value: { fromBlock: 5_000_000 - 28803, toBlock: 5_000_000 - 14400 } });
  });
  it("窗口还没开始：不查转账，窗口不算确认", async () => {
    const f = fakeChain({ latest: 1000, finalized: 990 });
    expect(await f.chain.usdcTransfersTo(query(NOW + 60, NOW + 3600))).toEqual({ ok: true, value: { transfers: [], windowFinalized: false, fromBlock: null, toBlock: null } });
    expect(f.transferParams).toHaveLength(0);
  });
});

describe("整个窗口是否最终确认（第二次审查 F7）", () => {
  it("窗口结束且窗口里的块都已最终确认：true；最终确认块还没到窗口结束：false；窗口没结束：false", async () => {
    const ended = query(NOW - 3600, NOW - 1800);
    expect(await fakeChain({ latest: 10_000, finalized: 10_000 - 900 }).chain.usdcTransfersTo(ended)).toMatchObject({ ok: true, value: { transfers: [], windowFinalized: true } });
    expect(await fakeChain({ latest: 10_000, finalized: 10_000 - 901 }).chain.usdcTransfersTo(ended)).toMatchObject({ ok: true, value: { transfers: [], windowFinalized: false } });
    expect(await fakeChain({ latest: 10_000, finalized: 10_000 }).chain.usdcTransfersTo(query(NOW - 600, NOW + 600))).toMatchObject({ ok: true, value: { transfers: [], windowFinalized: false } });
  });
});

describe("转账候选缺字段（第二次审查 F6）", () => {
  it("有一条读不出的候选：整次不可用，不当作没有", async () => {
    const f = fakeChain({ latest: 10_000, finalized: 10_000, transfers: [{ to: TO, rawContract: { address: USDC } }] });
    expect(await f.chain.usdcTransfersTo(query(NOW - 3600, NOW - 1800))).toEqual({ ok: false, reason: "unavailable" });
  });
});

describe("Mock 公链的区块时间线", () => {
  it("场景只写了最终确认块时，按场景时钟推出时间线，窗口能换成区块范围", async () => {
    const script = {
      "rpc eth_chainId": { body: { jsonrpc: "2.0", id: 1, result: "0x2105" } },
      "rpc eth_getBlockByNumber": { body: { jsonrpc: "2.0", id: 1, result: { number: "0x40" } } },
      "rpc alchemy_getAssetTransfers": { body: { jsonrpc: "2.0", id: 1, result: { transfers: [] } } },
    };
    const chain = createChain(() => mockTransport(script, () => new Date(NOW * 1000)), { real: false });
    const r = await chain.usdcTransfersTo(query(NOW - 3 * 3600, NOW - 3600));
    expect(r).toMatchObject({ ok: true, value: { transfers: [], windowFinalized: true } });
    expect(r.ok && r.value.fromBlock !== null && r.value.toBlock !== null && r.value.fromBlock <= r.value.toBlock).toBe(true);
  });
});

describe("取不到回执、分页游标形状不对（第三次审查 F3、F4）", () => {
  const candidate = (n: number) => ({
    blockNum: "0x10", hash: "0x" + n.toString(16).padStart(64, "0"), uniqueId: `u${n}`, to: TO,
    rawContract: { address: USDC, value: "0x1dcd6500", decimal: "0x6" }, metadata: { blockTimestamp: new Date((NOW - 2700) * 1000).toISOString() },
  });
  it("同额候选的回执是 null：判不了，整次不可用（旧实现当作核对不过、跳过）", async () => {
    const script = {
      "rpc eth_chainId": { body: { jsonrpc: "2.0", id: 1, result: "0x2105" } },
      "rpc eth_getBlockByNumber": { body: { jsonrpc: "2.0", id: 1, result: { number: "0x40" } } },
      "rpc alchemy_getAssetTransfers": { body: { jsonrpc: "2.0", id: 1, result: { transfers: [candidate(1)] } } },
      [`rpc eth_getTransactionReceipt:${candidate(1).hash}`]: { body: { jsonrpc: "2.0", id: 1, result: null } },
    };
    const chain = createChain(() => mockTransport(script, () => new Date(NOW * 1000)), { real: false });
    expect(await chain.usdcTransfersTo({ ...query(NOW - 3600, NOW - 1800), amount: "500.000000" })).toEqual({ ok: false, reason: "unavailable" });
  });
  it("回执在、但核对不过（交易失败）：照旧跳过这一笔，查询成功", async () => {
    const f = fakeChain({ latest: 10_000, finalized: 10_000, transfers: [candidate(2)] });
    expect(await f.chain.usdcTransfersTo(query(NOW - 3600, NOW - 1800))).toMatchObject({ ok: true, value: { transfers: [] } });
  });
  it("pageKey 不是字符串：整页读不出", async () => {
    const { parseTransfersPage } = await import("./parse");
    expect(parseTransfersPage({ result: { transfers: [], pageKey: 123 } })).toEqual({ ok: false });
    expect(parseTransfersPage({ result: { transfers: [], pageKey: null } })).toMatchObject({ ok: true, pageKey: null });
  });
});
