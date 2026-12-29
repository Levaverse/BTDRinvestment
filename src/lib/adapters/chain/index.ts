import { getAddress } from "viem";
import type { Transport } from "../transport";
import { parseJson } from "../transport";
import { hexToNumber, mergePages, parseChainId, parseTransfersPage, receiptConfirms, type TransferCandidate } from "./parse";

// 公链适配器（W-24）：每条链只用一家服务商（Alchemy，CR-004）。找转账用 alchemy_getAssetTransfers 翻到最后一页，
// 每笔候选再用标准的 eth_getTransactionReceipt 核对回执；返回时标明区块是否已最终确认（CR-005）。
// 服务商报错或超时、链编号不对时返回"不可用"，不计入。不用 eth_getLogs 扫窗口（免费档一次只许查 10 个区块）。
export type ChainTransfer = { txHash: string; blockNumber: number; blockTime: string; value: string; finalized: boolean };
export type ChainResult<T> = { ok: true; value: T } | { ok: false; reason: "unavailable" | "wrong-chain" | "no-endpoint" };

export type ChainAdapter = {
  readonly real: boolean;
  chainId(chainId: number): Promise<ChainResult<number>>;
  usdcTransfersTo(q: { chainId: number; to: string; usdc: string; windowStart: string; windowEnd: string; amount?: string }): Promise<ChainResult<ChainTransfer[]>>;
};

/** 一次查找最多翻多少页（每页最多 1000 条）；超过就判为不可用。 */
export const MAX_TRANSFER_PAGES = 50;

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
    const res = await t({ key: `rpc ${method}${keySuffix}`, method: "POST", url, headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), timeoutMs: 15_000 });
    if (res.timedOut || res.status !== 200) return { ok: false as const, reason: "unavailable" as const };
    const json = parseJson(res.text);
    if (!json.ok || (json.value as { error?: unknown }).error) return { ok: false as const, reason: "unavailable" as const };
    return { ok: true as const, body: json.value as { result?: unknown } };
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
      const chain = await checkChain(q.chainId);
      if (!chain.ok) return chain;
      const pages: TransferCandidate[][] = [];
      let pageKey: string | null = null;
      for (let i = 0; i < MAX_TRANSFER_PAGES; i++) {
        const params: Record<string, unknown> = { toAddress: getAddress(q.to), contractAddresses: [getAddress(q.usdc)], category: ["erc20"], fromBlock: "0x0", toBlock: "latest", withMetadata: true, maxCount: "0x3e8", excludeZeroValue: true };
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
      const finalizedBlock = await rpc(q.chainId, "eth_getBlockByNumber", ["finalized", false]);
      if (!finalizedBlock.ok) return finalizedBlock;
      const finalized = hexToNumber((finalizedBlock.body.result as { number?: unknown } | null)?.number);
      if (finalized === null) return { ok: false, reason: "unavailable" };
      const start = new Date(q.windowStart).getTime();
      const end = new Date(q.windowEnd).getTime();
      const out: ChainTransfer[] = [];
      for (const t of mergePages(pages)) {
        if (getAddress(t.contract) !== getAddress(q.usdc)) continue;
        if (q.amount !== undefined && t.value !== q.amount) continue;
        const at = t.blockTime ? new Date(t.blockTime).getTime() : NaN;
        if (!Number.isFinite(at) || at < start || at > end) continue;
        const receipt = await rpc(q.chainId, "eth_getTransactionReceipt", [t.hash], `:${t.hash}`);
        if (!receipt.ok) return receipt;
        if (!receiptConfirms(receipt.body.result, { usdc: q.usdc, to: q.to, value: t.value })) continue;
        out.push({ txHash: t.hash, blockNumber: t.blockNumber, blockTime: new Date(at).toISOString(), value: t.value, finalized: t.blockNumber <= finalized });
      }
      return { ok: true, value: out };
    },
  };
}
