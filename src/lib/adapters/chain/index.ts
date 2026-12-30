import Decimal from "decimal.js";
import { getAddress, isAddress } from "viem";
import { isoInstant } from "@/lib/contracts/common";
import { Deferred } from "@/lib/runner/types";
import { EgressBlockedError } from "../http";
import type { Transport } from "../transport";
import { parseJson, UnscriptedRequestError } from "../transport";
import { checkReceipt, hexToNumber, hexToUsdc, mergePages, parseChainId, parseTransfersPage, TRANSFER_TOPIC, type TransferCandidate } from "./parse";

// 公链适配器（W-24）：每条链只用一家服务商（Alchemy，CR-004）。
// 找转账（plan 3.1）：先把认领窗口换成区块范围——按区块时间做插值查找（每两步夹一步二分，保证收敛）：
//   fromBlock = 时间不早于窗口开始的第一个块，toBlock = 时间不晚于窗口结束的最后一个块（窗口还没结束就到最新块）；
// 再用 alchemy_getAssetTransfers 只查这个范围，按 pageKey 翻到最后一页；每笔候选再用标准的 eth_getTransactionReceipt 核对回执。
// 返回每笔候选是否最终确认，以及整个窗口是否已经结束并且全部最终确认（CR-005：窗口结束、窗口内的区块都最终确认后，才能判"一笔都没有"）。
// 服务商报错或超时、链编号不对、区块时间读不出、查找没收敛、翻页没翻完、候选缺字段，都返回"不可用"，不计入。
// 不用 eth_getLogs 扫窗口（免费档一次只许查 10 个区块）。
export type ChainTransfer = { txHash: string; blockNumber: number; blockTime: string; value: string; finalized: boolean };
export type ChainResult<T> = { ok: true; value: T } | { ok: false; reason: "unavailable" | "wrong-chain" | "no-endpoint" };
export type TransferSearch = {
  transfers: ChainTransfer[];
  /** 窗口已经结束（最新块的时间不早于窗口结束），窗口里的块都已最终确认，窗口里的候选也都已最终确认。 */
  windowFinalized: boolean;
  /** 实际查询的区块范围；窗口还没有任何块（窗口在未来、或早于链的第一个块）时两个都是 null。 */
  fromBlock: number | null;
  toBlock: number | null;
};

export type ChainAdapter = {
  readonly real: boolean;
  chainId(chainId: number): Promise<ChainResult<number>>;
  usdcTransfersTo(q: { chainId: number; to: string; usdc: string; windowStart: string; windowEnd: string; amount?: string }): Promise<ChainResult<TransferSearch>>;
  /** E1b 返修（l1，G-g2-05）：按交易编号读这一笔在这条链上的实际情况（W-24 补充，人工归属与付款凭证核对用）。 */
  transferByHash(q: { chainId: number; txHash: string; usdc: string }): Promise<ChainResult<TxLookup>>;
};

/** 一笔交易里的一条 ERC-20 Transfer 日志：实际的合约、转出方、收款方；金额只对配置的 USDC 合约按 6 位小数给出，别的代币为 null。 */
export type TxTransferLog = { logIndex: number; contract: string; from: string; to: string; isUsdc: boolean; value: string | null };
/**
 * 按交易编号读到的结果（E1b 返修 l1，G-g2-05）：
 * - found = false：这条链上没有这笔交易的回执（编号不在这条链上，或还没上链）；
 * - found = true：chainId 是节点 eth_chainId 实际回的链编号，blockTime 是回执所在块的区块时间（ISO），finalized 是不晚于最终确认块，
 *   success 是回执 status 0x1；transfers 列出回执里全部 Transfer 日志（实际的收款方、合约、金额），调用方自己和付款单或登记比对。
 */
export type TxLookup =
  | { found: false; chainId: number; txHash: string }
  | { found: true; chainId: number; txHash: string; blockNumber: number; blockTime: string; finalized: boolean; success: boolean; transfers: TxTransferLog[] };

/** 一次查找最多翻多少页（每页最多 1000 条）；超过就判为不可用。 */
export const MAX_TRANSFER_PAGES = 50;
/** 按时间找一个区块最多探几次；超过就判为不可用。 */
export const MAX_BLOCK_PROBES = 64;

type Block = { number: number; timestamp: number };
const hex = (n: number) => "0x" + n.toString(16);
const topicAddr = (topic: unknown): string | null => (typeof topic === "string" && /^0x[0-9a-fA-F]{64}$/.test(topic) ? getAddress("0x" + topic.slice(26)) : null);

export function createChain(transports: (chainId: number) => Transport | null, opts: { real: boolean; endpoints?: Record<string, string> }): ChainAdapter {
  const cache = new Map<number, Transport | null>();
  const transportFor = (chainId: number) => {
    if (!cache.has(chainId)) cache.set(chainId, transports(chainId));
    return cache.get(chainId) ?? null;
  };
  const rpc = async (chainId: number, method: string, params: unknown[], keySuffix = "") => {
    const t = transportFor(chainId);
    const url = opts.real ? opts.endpoints?.[String(chainId)] : `https://chain-${chainId}.mock.invalid`;
    if (!t || !url) return { ok: false as const, reason: "no-endpoint" as const };
    let res: Awaited<ReturnType<Transport>>;
    try {
      res = await t({ key: `rpc ${method}${keySuffix}`, method: "POST", url, headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), timeoutMs: 15_000 });
    } catch (error) {
      // 429 照限速规则记"推迟"（CH-04）；Mock 下的外呼拦截与没准备的请求照样抛给调用方。其余（DNS、断连等）是服务商不可用（第四次审查 F28）。
      if (error instanceof Deferred || error instanceof EgressBlockedError || error instanceof UnscriptedRequestError) throw error;
      return { ok: false as const, reason: "unavailable" as const };
    }
    if (res.timedOut || res.status !== 200) return { ok: false as const, reason: "unavailable" as const };
    const json = parseJson(res.text);
    // 正文必须是 JSON 对象、没有 error、带 result 字段（result 可以是 null，例如回执还没有）；JSON 的 null 或数组都算不可用。
    const body = json.ok ? json.value : null;
    if (!body || typeof body !== "object" || Array.isArray(body) || (body as { error?: unknown }).error || !("result" in body)) return { ok: false as const, reason: "unavailable" as const };
    return { ok: true as const, body: body as { result?: unknown } };
  };
  const checkChain = async (chainId: number): Promise<ChainResult<number>> => {
    const r = await rpc(chainId, "eth_chainId", []);
    if (!r.ok) return r;
    const id = parseChainId(r.body.result);
    return id === chainId ? { ok: true, value: id } : { ok: false, reason: "wrong-chain" };
  };
  return {
    real: opts.real,
    chainId: checkChain,
    async usdcTransfersTo(q) {
      // 金额按 USDC 的六位小数规范化后再比（"500.00" 与 "500.000000" 是同一个数，审查建议 R2-F19）；写法不对或超过六位小数就不查。
      let amount: string | undefined;
      if (q.amount !== undefined) {
        if (!/^\d+(\.\d{1,6})?$/.test(q.amount)) return { ok: false, reason: "unavailable" };
        amount = new Decimal(q.amount).toFixed(6);
      }
      const chain = await checkChain(q.chainId);
      if (!chain.ok) return chain;
      // 窗口的开始、结束要是完整的 ISO 时刻、真实的日历日（第 12 轮审查 F1 举一反三）：不存在的日子不被归一化成另一天去查。
      const startAt = isoInstant(q.windowStart);
      const endAt = isoInstant(q.windowEnd);
      if (startAt === null || endAt === null) return { ok: false, reason: "unavailable" };
      const start = Math.ceil(startAt / 1000);
      const end = Math.floor(endAt / 1000);
      if (start > end) return { ok: false, reason: "unavailable" };

      // 区块时间：按块号缓存；读不出时间、块号对不上就整次不可用。
      const blocks = new Map<string, Block>();
      const blockAt = async (tag: string): Promise<Block | null> => {
        const cached = blocks.get(tag);
        if (cached) return cached;
        const r = await rpc(q.chainId, "eth_getBlockByNumber", [tag, false], `:${tag}`);
        if (!r.ok) return null;
        const b = r.body.result as { number?: unknown; timestamp?: unknown } | null;
        const number = hexToNumber(b?.number);
        const timestamp = hexToNumber(b?.timestamp);
        if (number === null || timestamp === null || (tag !== "latest" && hex(number) !== tag)) return null;
        const out = { number, timestamp };
        blocks.set(hex(number), out);
        return out;
      };
      // 在 [lo, hi] 里找时间分界：满足 below(lo) 且 !below(hi) 时，返回最后一个 below 的块号。插值猜位置，每两步夹一步二分。
      const boundary = async (lo: Block, hi: Block, below: (b: Block) => boolean, target: number): Promise<number | null> => {
        let a = lo;
        let b = hi;
        for (let i = 0; i < MAX_BLOCK_PROBES; i++) {
          if (b.number - a.number <= 1) return a.number;
          const span = b.timestamp - a.timestamp;
          const guess = i % 2 === 1 || span <= 0 ? Math.floor((a.number + b.number) / 2) : a.number + Math.round(((target - a.timestamp) / span) * (b.number - a.number));
          const mid = Math.min(b.number - 1, Math.max(a.number + 1, guess));
          const m = await blockAt(hex(mid));
          if (!m) return null;
          if (below(m)) a = m;
          else b = m;
        }
        return null;
      };

      const latest = await blockAt("latest");
      const genesis = await blockAt("0x0");
      if (!latest || !genesis) return { ok: false, reason: "unavailable" };
      const finalizedBlock = await rpc(q.chainId, "eth_getBlockByNumber", ["finalized", false]);
      if (!finalizedBlock.ok) return finalizedBlock;
      const finalized = hexToNumber((finalizedBlock.body.result as { number?: unknown } | null)?.number);
      if (finalized === null) return { ok: false, reason: "unavailable" };
      const windowEnded = latest.timestamp >= end;

      // 窗口开始之后才有块、或窗口整个早于第一个块：窗口里没有块，不用查。
      if (latest.timestamp < start || genesis.timestamp > end) {
        return { ok: true, value: { transfers: [], windowFinalized: windowEnded && latest.timestamp >= start, fromBlock: null, toBlock: null } };
      }
      let fromBlock: number | null = 0;
      if (genesis.timestamp < start) {
        const last = await boundary(genesis, latest, (b) => b.timestamp < start, start);
        fromBlock = last === null ? null : last + 1;
      }
      let toBlock: number | null = latest.number;
      if (latest.timestamp > end) toBlock = await boundary(genesis, latest, (b) => b.timestamp <= end, end);
      if (fromBlock === null || toBlock === null) return { ok: false, reason: "unavailable" };
      if (fromBlock > toBlock) return { ok: true, value: { transfers: [], windowFinalized: windowEnded && finalized >= toBlock, fromBlock: null, toBlock: null } };

      const pages: TransferCandidate[][] = [];
      let pageKey: string | null = null;
      for (let i = 0; i < MAX_TRANSFER_PAGES; i++) {
        const params: Record<string, unknown> = { toAddress: getAddress(q.to), contractAddresses: [getAddress(q.usdc)], category: ["erc20"], fromBlock: hex(fromBlock), toBlock: hex(toBlock), withMetadata: true, maxCount: "0x3e8", excludeZeroValue: true };
        if (pageKey) params.pageKey = pageKey;
        const r = await rpc(q.chainId, "alchemy_getAssetTransfers", [params]);
        if (!r.ok) return r;
        const page = parseTransfersPage(r.body);
        if (!page.ok) return { ok: false, reason: "unavailable" };
        pages.push(page.transfers);
        pageKey = page.pageKey;
        if (!pageKey) break;
      }
      // 翻到保护上限还有下一页：结果不完整，可能漏掉同额候选，按"不可用"处理，不认领（plan 3.1"翻到最后一页"）。
      if (pageKey) return { ok: false, reason: "unavailable" };
      const startMs = startAt;
      const endMs = endAt;
      const out: ChainTransfer[] = [];
      let allFinal = true;
      for (const t of mergePages(pages)) {
        if (getAddress(t.contract) !== getAddress(q.usdc)) continue;
        const at = isoInstant(t.blockTime);
        if (at === null) return { ok: false, reason: "unavailable" };
        if (at < startMs || at > endMs) continue;
        if (t.blockNumber > finalized) allFinal = false;
        if (amount !== undefined && t.value !== amount) continue;
        const receipt = await rpc(q.chainId, "eth_getTransactionReceipt", [t.hash], `:${t.hash}`);
        if (!receipt.ok) return receipt;
        // 取不到回执、或回执读不清（成功却缺日志、交易编号或区块对不上候选等），和"回执核对不过"不是一回事：
        // 读不清就判不了是不是第二笔同额候选，整次不可用（第三次审查 F3，第四次审查 F25、F26）。
        const verdict = checkReceipt(receipt.body.result, { usdc: q.usdc, to: q.to, value: t.value, hash: t.hash, blockNumber: t.blockNumber, logIndex: t.logIndex });
        if (verdict === "unverifiable") return { ok: false, reason: "unavailable" };
        if (verdict === "mismatch") continue;
        out.push({ txHash: t.hash, blockNumber: t.blockNumber, blockTime: new Date(at).toISOString(), value: t.value, finalized: t.blockNumber <= finalized });
      }
      return { ok: true, value: { transfers: out, windowFinalized: windowEnded && finalized >= toBlock && allFinal, fromBlock, toBlock } };
    },
    async transferByHash(q) {
      // 读不清就整次不可用（与 usdcTransfersTo 同一口径）：交易编号写法不对、链编号不对、回执或区块读不清、日志缺字段。
      if (!/^0x[0-9a-fA-F]{64}$/.test(q.txHash) || !isAddress(q.usdc)) return { ok: false, reason: "unavailable" };
      const chain = await checkChain(q.chainId);
      if (!chain.ok) return chain;
      const receipt = await rpc(q.chainId, "eth_getTransactionReceipt", [q.txHash], `:${q.txHash}`);
      if (!receipt.ok) return receipt;
      const r = receipt.body.result as { status?: unknown; logs?: unknown; transactionHash?: unknown; blockNumber?: unknown } | null;
      if (r === null || r === undefined) return { ok: true, value: { found: false, chainId: chain.value, txHash: q.txHash } };
      if (typeof r !== "object" || Array.isArray(r)) return { ok: false, reason: "unavailable" };
      if (typeof r.transactionHash !== "string" || r.transactionHash.toLowerCase() !== q.txHash.toLowerCase()) return { ok: false, reason: "unavailable" };
      const blockNumber = hexToNumber(r.blockNumber);
      if (blockNumber === null || (r.status !== "0x0" && r.status !== "0x1") || !Array.isArray(r.logs)) return { ok: false, reason: "unavailable" };
      const block = await rpc(q.chainId, "eth_getBlockByNumber", [hex(blockNumber), false], `:${hex(blockNumber)}`);
      if (!block.ok) return block;
      const b = block.body.result as { number?: unknown; timestamp?: unknown } | null;
      const timestamp = hexToNumber(b?.timestamp);
      if (hexToNumber(b?.number) !== blockNumber || timestamp === null) return { ok: false, reason: "unavailable" };
      const finalizedBlock = await rpc(q.chainId, "eth_getBlockByNumber", ["finalized", false]);
      if (!finalizedBlock.ok) return finalizedBlock;
      const finalized = hexToNumber((finalizedBlock.body.result as { number?: unknown } | null)?.number);
      if (finalized === null) return { ok: false, reason: "unavailable" };
      const transfers: TxTransferLog[] = [];
      for (const log of r.logs as unknown[]) {
        if (!log || typeof log !== "object" || Array.isArray(log)) return { ok: false, reason: "unavailable" };
        const l = log as { address?: unknown; topics?: unknown; data?: unknown; logIndex?: unknown };
        const logIndex = hexToNumber(l.logIndex);
        if (logIndex === null || typeof l.address !== "string" || !isAddress(l.address) || !Array.isArray(l.topics)) return { ok: false, reason: "unavailable" };
        if (l.topics[0] !== TRANSFER_TOPIC) continue;
        const from = topicAddr(l.topics[1]);
        const to = topicAddr(l.topics[2]);
        const raw = typeof l.data === "string" && /^0x[0-9a-fA-F]+$/.test(l.data) ? l.data : null;
        if (from === null || to === null || raw === null) return { ok: false, reason: "unavailable" };
        const isUsdc = getAddress(l.address) === getAddress(q.usdc);
        transfers.push({ logIndex, contract: getAddress(l.address), from, to, isUsdc, value: isUsdc ? hexToUsdc(raw, 6) : null });
      }
      return {
        ok: true,
        value: { found: true, chainId: chain.value, txHash: q.txHash, blockNumber, blockTime: new Date(timestamp * 1000).toISOString(), finalized: blockNumber <= finalized, success: r.status === "0x1", transfers },
      };
    },
  };
}
