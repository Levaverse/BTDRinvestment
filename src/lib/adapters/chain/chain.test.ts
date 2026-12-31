import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Deferred } from "@/lib/runner/types";
import { EgressBlockedError } from "../http";
import { mockTransport, type Transport } from "../transport";
import { createChain, MAX_TRANSFER_PAGES } from "./index";
import { checkReceipt, judgePayoutDetail, receiptConfirms, TRANSFER_TOPIC as TRANSFER_TOPIC_FOR_TEST } from "./parse";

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
    } else if (req.key.startsWith("rpc eth_getTransactionReceipt:")) {
      // 回执按真实形状写：交易编号、区块号对得上候选（Mock 也按严格规则核，地基返修收尾）；交易失败，所以这一笔不算。
      const hash = req.key.slice("rpc eth_getTransactionReceipt:".length);
      const c = (f.transfers ?? []).find((x) => (x as { hash?: string }).hash === hash) as { blockNum?: string } | undefined;
      result = { status: "0x0", transactionHash: hash, blockNumber: c?.blockNum, logs: [] };
    }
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
    // uniqueId 按 CH-01 的写法"交易编号:log:序号"（第四次审查 F26 起要按它绑定日志序号）。
    blockNum: "0x10", hash: "0x" + n.toString(16).padStart(64, "0"), uniqueId: `0x${n.toString(16).padStart(64, "0")}:log:0`, to: TO,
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

// ---- 第四次审查 F25、F26、F27、F28（plan 2.9、CR-004、CH-01、W-24） ----
describe("回执核对：读得清的对不上与读不清分开（F25、F26）", () => {
  const H = "0x" + "22".repeat(32);
  const candidate = { hash: H, uniqueId: `${H}:log:1`, blockNum: "0x3c", to: TO, rawContract: { address: USDC, value: "0xf4240", decimal: "0x6" }, metadata: { blockTimestamp: new Date((NOW - 2700) * 1000).toISOString() } };
  const pad = (a: string) => "0x" + a.slice(2).padStart(64, "0");
  const log = (over: Record<string, unknown> = {}) => ({ address: USDC, topics: [TRANSFER_TOPIC_FOR_TEST, pad("0x00000000000000000000000000000000000000e1"), pad(TO)], data: "0x" + "f4240".padStart(64, "0"), logIndex: "0x1", ...over });
  const receipt = (over: Record<string, unknown> = {}) => ({ status: "0x1", transactionHash: H, blockNumber: "0x3c", logs: [log()], ...over });
  const search = (r: unknown, real = false) => {
    const t: Transport = async (req) => {
      const body = JSON.parse(req.body ?? "{}") as { params: unknown[] };
      let result: unknown = null;
      if (req.key === "rpc eth_chainId") result = "0x2105";
      else if (req.key === "rpc eth_getBlockByNumber") result = { number: "0x40" };
      else if (req.key.startsWith("rpc eth_getBlockByNumber:")) {
        const tag = String(body.params[0]);
        const n = tag === "latest" ? 0x40 : Number.parseInt(tag, 16);
        result = { number: "0x" + n.toString(16), timestamp: "0x" + (NOW - (0x40 - n) * 60).toString(16) };
      } else if (req.key === "rpc alchemy_getAssetTransfers") result = { transfers: [candidate] };
      else if (req.key.startsWith("rpc eth_getTransactionReceipt:")) result = r;
      return { status: 200, headers: {}, text: JSON.stringify({ jsonrpc: "2.0", id: 1, result }) };
    };
    return createChain(() => t, { real, endpoints: { "8453": "https://rpc.invalid" } }).usdcTransfersTo({ ...query(NOW - 3600, NOW - 1800), amount: "1.000000" });
  };
  it("成功状态却缺日志、日志不是数组、日志里有 null、status 不认得：判不了，整次不可用（旧实现跳过这一笔、返回成功）", async () => {
    for (const r of [{ status: "0x1" }, receipt({ logs: undefined }), receipt({ logs: {} }), receipt({ logs: [null] }), receipt({ status: "0x2" }), receipt({ status: undefined })]) {
      expect(await search(r), JSON.stringify(r)).toEqual({ ok: false, reason: "unavailable" });
    }
  });
  it("回执的交易编号或区块号对不上候选：判不了，整次不可用", async () => {
    expect(await search(receipt({ transactionHash: "0x" + "33".repeat(32) }))).toEqual({ ok: false, reason: "unavailable" });
    expect(await search(receipt({ blockNumber: "0x3d" }))).toEqual({ ok: false, reason: "unavailable" });
  });
  it("按 uniqueId 的序号绑定日志：另一条同额同收款人的日志不能核实这笔候选", async () => {
    expect(await search(receipt({ logs: [log({ logIndex: "0x0" })] }))).toMatchObject({ ok: true, value: { transfers: [] } });
    expect(await search(receipt({ logs: [log({ logIndex: "0x0" }), log({ logIndex: "0x1", data: "0x" + "1".padStart(64, "0") })] }))).toMatchObject({ ok: true, value: { transfers: [] } });
    expect(await search(receipt({ logs: [log({ logIndex: "0x0", data: "0x" + "1".padStart(64, "0") }), log()] }))).toMatchObject({ ok: true, value: { transfers: [{ txHash: H }] } });
  });
  it("第七轮审查 F2 举一反三：候选那条日志缺合约地址、topics 或 data（或读不出）：判不了，整次不可用（原来当作对不上、跳过这一笔）", async () => {
    for (const over of [{ address: undefined }, { address: "usdc" }, { topics: undefined }, { topics: "0x" }, { topics: [TRANSFER_TOPIC_FOR_TEST, null, pad(TO)] }, { data: undefined }, { data: "1.000000" }]) {
      expect(await search(receipt({ logs: [log(over)] })), JSON.stringify(over)).toEqual({ ok: false, reason: "unavailable" });
    }
    // 别的序号的日志缺字段不影响：只看候选那一条。
    expect(await search(receipt({ logs: [log({ logIndex: "0x0", data: undefined }), log()] }))).toMatchObject({ ok: true, value: { transfers: [{ txHash: H }] } });
  });
  it("交易失败（0x0）、日志读得清但对不上：这一笔不算，查询照常成功", async () => {
    expect(await search(receipt({ status: "0x0" }))).toMatchObject({ ok: true, value: { transfers: [] } });
    expect(await search(receipt({ logs: [] }))).toMatchObject({ ok: true, value: { transfers: [] } });
  });
  it("回执缺交易编号、区块号或日志序号，判不了：真实模式和 Mock 一样（地基返修收尾：场景里的合成回执已补齐，Mock 不再放宽）", async () => {
    for (const real of [true, false]) {
      expect(await search(receipt({ transactionHash: undefined }), real), String(real)).toEqual({ ok: false, reason: "unavailable" });
      expect(await search(receipt({ blockNumber: undefined }), real), String(real)).toEqual({ ok: false, reason: "unavailable" });
      expect(await search(receipt({ logs: [log({ logIndex: undefined })] }), real), String(real)).toEqual({ ok: false, reason: "unavailable" });
      expect(await search(receipt({ logs: [log(), log({ logIndex: undefined })] }), real), String(real)).toEqual({ ok: false, reason: "unavailable" });
      expect(await search(receipt(), real), String(real)).toMatchObject({ ok: true, value: { transfers: [{ txHash: H }] } });
    }
    // 旧的放宽：Mock 下只写 status 和 logs 的回执照样算数。现在一律判不了。
    expect(await search({ status: "0x1", logs: [log({ logIndex: undefined })] })).toEqual({ ok: false, reason: "unavailable" });
    expect(await search({ status: "0x0", logs: [] })).toEqual({ ok: false, reason: "unavailable" });
  });
});

describe("原生 USDC 的精度与 uniqueId（F27）", () => {
  const H = "0x" + "11".repeat(32);
  const t = (over: Record<string, unknown>, raw: Record<string, unknown> = {}) => ({ hash: H, uniqueId: `${H}:log:0`, blockNum: "0x1", to: TO, rawContract: { address: USDC, decimal: "0x6", value: "0x1", ...raw }, metadata: { blockTimestamp: "2027-01-05T15:00:00Z" }, ...over });
  it("精度缺失或不是 0x6：整页读不出，不按错误精度换算后把候选筛掉", async () => {
    const { parseTransfersPage } = await import("./parse");
    expect(parseTransfersPage({ result: { transfers: [t({}, { decimal: "0x7" })] } })).toEqual({ ok: false });
    expect(parseTransfersPage({ result: { transfers: [t({}, { decimal: undefined })] } })).toEqual({ ok: false });
    expect(parseTransfersPage({ result: { transfers: [t({}, { decimal: "0x12" })] } })).toEqual({ ok: false });
    expect(parseTransfersPage({ result: { transfers: [t({})] } })).toMatchObject({ ok: true, transfers: [{ value: "0.000001", logIndex: 0 }] });
  });
  it("uniqueId 不是「交易编号:log:序号」、或编号和 hash 对不上：整页读不出", async () => {
    const { parseTransfersPage } = await import("./parse");
    expect(parseTransfersPage({ result: { transfers: [t({ uniqueId: "u1" })] } })).toEqual({ ok: false });
    expect(parseTransfersPage({ result: { transfers: [t({ uniqueId: "0x" + "33".repeat(32) + ":log:0" })] } })).toEqual({ ok: false });
  });
});

describe("RPC 的 null 与传输异常（F28）", () => {
  it("HTTP 200 的 JSON null、数组、缺 result：不可用，不抛异常", async () => {
    for (const text of ["null", "[]", JSON.stringify({ jsonrpc: "2.0", id: 1 })]) {
      expect(await createChain(() => async () => ({ status: 200, headers: {}, text }), { real: false }).chainId(1), text).toEqual({ ok: false, reason: "unavailable" });
    }
  });
  it("DNS、断连等传输异常：不可用；429 的推迟与 Mock 的外呼拦截照样抛出", async () => {
    expect(await createChain(() => async () => { throw new TypeError("synthetic fetch failed"); }, { real: false }).chainId(1)).toEqual({ ok: false, reason: "unavailable" });
    await expect(createChain(() => async () => { throw new Deferred("chain rate-limited"); }, { real: false }).chainId(1)).rejects.toBeInstanceOf(Deferred);
    await expect(createChain(() => async () => { throw new EgressBlockedError("chain"); }, { real: false }).chainId(1)).rejects.toBeInstanceOf(EgressBlockedError);
  });
});

describe("金额写法（审查建议 R2-F19）", () => {
  const H = "0x" + "44".repeat(32);
  const script = {
    "rpc eth_chainId": { body: { jsonrpc: "2.0", id: 1, result: "0x2105" } },
    "rpc eth_getBlockByNumber": { body: { jsonrpc: "2.0", id: 1, result: { number: "0x40" } } },
    "rpc alchemy_getAssetTransfers": { body: { jsonrpc: "2.0", id: 1, result: { transfers: [{ hash: H, uniqueId: `${H}:log:0`, blockNum: "0x3c", to: TO, rawContract: { address: USDC, value: "0x1dcd6500", decimal: "0x6" }, metadata: { blockTimestamp: new Date((NOW - 2700) * 1000).toISOString() } }] } } },
    [`rpc eth_getTransactionReceipt:${H}`]: { body: { jsonrpc: "2.0", id: 1, result: { status: "0x1", transactionHash: H, blockNumber: "0x3c", logs: [{ address: USDC, topics: [TRANSFER_TOPIC_FOR_TEST, "0x" + "0".repeat(64), "0x" + TO.slice(2).padStart(64, "0")], data: "0x" + "1dcd6500".padStart(64, "0"), logIndex: "0x0" }] } } },
  };
  const find = (amount: string) => createChain(() => mockTransport(script, () => new Date(NOW * 1000)), { real: false }).usdcTransfersTo({ ...query(NOW - 3600, NOW - 1800), amount });
  it("500、500.00、500.000000 是同一个金额", async () => {
    for (const amount of ["500", "500.00", "500.000000"]) {
      const r = await find(amount);
      expect(r.ok && r.value.transfers, amount).toHaveLength(1);
    }
  });
  it("写法不对或超过六位小数：不查，不可用", async () => {
    for (const amount of ["500.0000001", "-1", "5e2", ""]) expect(await find(amount), amount).toEqual({ ok: false, reason: "unavailable" });
  });

  // R2-F19 举一反三（审查欠账一轮）：同一适配器里另外几处金额比较——回执核对按调用方给的金额比、付款核对的应付金额——也按六位小数规范化，
  // 写法不对或超过六位小数的明确拒绝（回执判"读不清"/不确认，付款核对判 unreadable），不因写法不同得到不同结果。
  const receipt = script[`rpc eth_getTransactionReceipt:${H}`]?.body.result;
  const expected = (value: string) => ({ usdc: USDC, to: TO, value, hash: H, blockNumber: 0x3c, logIndex: 0 });
  it("回执核对：500、500.00、500.000000 都对得上；超过六位小数或写法不对判读不清", () => {
    for (const value of ["500", "500.00", "500.000000"]) {
      expect(checkReceipt(receipt, expected(value)), value).toBe("match");
      expect(receiptConfirms(receipt, { usdc: USDC, to: TO, value }), value).toBe(true);
    }
    expect(checkReceipt(receipt, expected("500.5")), "金额不同").toBe("mismatch");
    for (const value of ["500.0000001", "-500", "5e2", " 500", ""]) {
      expect(checkReceipt(receipt, expected(value)), value).toBe("unverifiable");
      expect(receiptConfirms(receipt, { usdc: USDC, to: TO, value }), value).toBe(false);
    }
  });
  it("付款核对：应付金额超过六位小数判 unreadable，不按少付生成付不出去的补付单", () => {
    const side = { to: TO, chainId: 8453, usdc: USDC };
    const payout = (amount: string) => ({ ...side, amount, createdAt: "2027-01-05T15:00:00Z" });
    const transfer = { ...side, value: "500.000000", blockTime: "2027-01-05T15:10:00Z" };
    for (const amount of ["500", "500.00", "500.000000"]) expect(judgePayoutDetail(payout(amount), transfer).verdict, amount).toBe("paid");
    expect(judgePayoutDetail(payout("500.0000001"), transfer)).toEqual({ verdict: "mismatch", reason: "unreadable", applies: false, topup: null });
  });
});

// ---- 地基返修收尾（a2 返修报告"需要别的线配合"第 4 项）：场景里的合成回执按严格规则写，Mock 不再放宽 ----
describe("场景里的合成回执带交易编号、区块号和日志序号", () => {
  const dir = join(process.cwd(), "e2e/fixtures/scenarios");
  const walk = (o: unknown, cb: (k: string, v: unknown) => void) => {
    if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { cb(k, v); walk(v, cb); }
  };
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  it.each(files)("%s", (file) => {
    const s = JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown;
    const candidates = new Map<string, { blockNum: string; logIndex: number }>();
    walk(s, (k, v) => {
      if (k !== "transfers" || !Array.isArray(v)) return;
      for (const t of v as Array<{ uniqueId?: string; blockNum: string }>) if (t?.uniqueId) {
        const [hash, , idx] = t.uniqueId.split(":");
        candidates.set(String(hash).toLowerCase(), { blockNum: t.blockNum, logIndex: Number(idx) });
      }
    });
    walk(s, (k, v) => {
      if (!k.startsWith("rpc eth_getTransactionReceipt:")) return;
      const result = (v as { body?: { result?: unknown } }).body?.result as { transactionHash?: string; blockNumber?: string; logs?: Array<{ logIndex?: string }> } | null | undefined;
      if (result === null || result === undefined) return; // RPC 返回 null：回执还没有，适配器按不可用处理
      const hash = k.slice("rpc eth_getTransactionReceipt:".length);
      const c = candidates.get(hash.toLowerCase());
      expect(c, `${file} ${hash}`).toBeDefined();
      expect(result.transactionHash, `${file} ${hash}`).toBe(hash);
      expect(result.blockNumber, `${file} ${hash}`).toBe(c?.blockNum);
      for (const log of result.logs ?? []) expect(Number.parseInt(String(log.logIndex), 16), `${file} ${hash}`).toBe(c?.logIndex);
    });
  });
});

// ---- 第 12 轮审查 F1（计划 2.9 Q8"转账时间晚于付款单生成时间"）：不存在的日历日不能被归一化成另一天再拿来比 ----
describe("时间写法必须是真实的日历日（第 12 轮审查 F1）", () => {
  const side = { to: "0x0000000000000000000000000000000000000001", usdc: "0x0000000000000000000000000000000000000002", chainId: 8453 };
  const unreadable = { verdict: "mismatch", reason: "unreadable", applies: false, topup: null };
  it("付款核对：转账时间是 2027-02-29（2027 年不是闰年）——读不出，不核销，不判已付", async () => {
    const { judgePayoutDetail } = await import("./parse");
    // 审查给的复现：原来 2027-02-29 被当作 2027-03-01，晚于付款单，判已付并核销。
    expect(judgePayoutDetail({ ...side, amount: "1", createdAt: "2027-02-28T15:00:00Z" }, { ...side, value: "1.000000", blockTime: "2027-02-29T15:00:00Z" })).toEqual(unreadable);
    // 举一反三：付款单生成时间同样；4 月 31 日、13 月、25 点、60 分、只有日期、没有时区都读不出。
    for (const bad of ["2027-02-29T15:00:00Z", "2027-04-31T00:00:00Z", "2027-13-01T00:00:00Z", "2027-01-01T25:00:00Z", "2027-01-01T00:60:00Z", "2027-01-01", "2027-01-01T00:00:00"]) {
      expect(judgePayoutDetail({ ...side, amount: "1", createdAt: bad }, { ...side, value: "1.000000", blockTime: "2027-06-01T00:00:00Z" }), `createdAt ${bad}`).toEqual(unreadable);
      expect(judgePayoutDetail({ ...side, amount: "1", createdAt: "2027-01-01T00:00:00Z" }, { ...side, value: "1.000000", blockTime: bad }), `blockTime ${bad}`).toEqual(unreadable);
    }
    // 真实的闰日、带毫秒、带时区偏移都照常读。
    expect(judgePayoutDetail({ ...side, amount: "1", createdAt: "2028-02-28T15:00:00Z" }, { ...side, value: "1.000000", blockTime: "2028-02-29T15:00:00.000Z" })).toMatchObject({ verdict: "paid", applies: true });
    expect(judgePayoutDetail({ ...side, amount: "1", createdAt: "2027-01-01T00:00:00+08:00" }, { ...side, value: "1.000000", blockTime: "2026-12-31T16:00:01Z" })).toMatchObject({ verdict: "paid", applies: true });
  });
  it("转账候选的区块时间是不存在的日历日：整页读不出，不当作另一天的候选", async () => {
    const { parseTransfersPage } = await import("./parse");
    const H = "0x" + "55".repeat(32);
    const t = (blockTimestamp: string) => ({ hash: H, uniqueId: `${H}:log:0`, blockNum: "0x1", to: TO, rawContract: { address: USDC, decimal: "0x6", value: "0x1" }, metadata: { blockTimestamp } });
    for (const bad of ["2027-02-29T15:00:00.000Z", "2027-02-30T00:00:00Z", "2027-01-05"]) expect(parseTransfersPage({ result: { transfers: [t(bad)] } }), bad).toEqual({ ok: false });
    expect(parseTransfersPage({ result: { transfers: [t("2028-02-29T15:00:00.000Z")] } })).toMatchObject({ ok: true, transfers: [{ blockTime: "2028-02-29T15:00:00.000Z" }] });
  });
  it("认领窗口的开始、结束是不存在的日历日：不查，不可用", async () => {
    const f = fakeChain({ latest: 10_000, finalized: 10_000 });
    const ok = query(NOW - 3600, NOW - 1800);
    expect(await f.chain.usdcTransfersTo({ ...ok, windowStart: "2027-02-29T00:00:00Z" })).toEqual({ ok: false, reason: "unavailable" });
    expect(await f.chain.usdcTransfersTo({ ...ok, windowEnd: "2027-02-30T00:00:00Z" })).toEqual({ ok: false, reason: "unavailable" });
    expect(f.transferParams).toHaveLength(0);
    expect((await f.chain.usdcTransfersTo(ok)).ok).toBe(true);
  });
});
