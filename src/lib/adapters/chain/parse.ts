import Decimal from "decimal.js";
import { getAddress, isAddress, keccak256, toHex } from "viem";

// 公链只读接口的解析（provider-variants 第 13 节，CR-004、CR-005）。纯函数。金额按 USDC 的 6 位小数。
export const TRANSFER_TOPIC = keccak256(toHex("Transfer(address,address,uint256)"));

export function hexToNumber(hex: unknown): number | null {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]+$/.test(hex)) return null;
  const n = Number.parseInt(hex, 16);
  return Number.isSafeInteger(n) ? n : null;
}

/** CH-01：金额按十六进制解析（旧解析当十进制读会得到错误金额）。 */
export function hexToUsdc(hex: unknown, decimals = 6): string | null {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]+$/.test(hex)) return null;
  return new Decimal(BigInt(hex).toString()).div(new Decimal(10).pow(decimals)).toFixed(decimals);
}

/** CH-02：链编号是十六进制字符串。 */
export const parseChainId = (result: unknown): number | null => hexToNumber(result);

export type TransferCandidate = { uniqueId: string; hash: string; blockNumber: number; value: string; contract: string; to: string | null; blockTime: string };

/**
 * CH-01：alchemy_getAssetTransfers 的一页；rawContract.value 按十六进制、rawContract.decimal 为 0x6。
 * 任何一条候选缺交易编号、区块、金额、合约或区块时间（或写法不对），整页判为读不出：
 * 自动认领要"正好一笔"，读不出的同额候选不能当作不存在（plan 2.9，第二次审查 F6）。
 */
export function parseTransfersPage(body: unknown): { ok: true; transfers: TransferCandidate[]; pageKey: string | null } | { ok: false } {
  const b = body as { result?: { transfers?: unknown; pageKey?: unknown }; error?: unknown };
  if (b?.error || !b?.result || !Array.isArray(b.result.transfers)) return { ok: false };
  const out: TransferCandidate[] = [];
  for (const t of b.result.transfers as Array<Record<string, unknown>>) {
    if (!t || typeof t !== "object") return { ok: false };
    const raw = (t.rawContract ?? {}) as Record<string, unknown>;
    const decimals = raw.decimal === undefined ? 6 : hexToNumber(raw.decimal);
    const value = decimals === null ? null : hexToUsdc(raw.value, decimals);
    const block = hexToNumber(t.blockNum);
    const meta = (t.metadata ?? {}) as Record<string, unknown>;
    const blockTime = typeof meta.blockTimestamp === "string" && !Number.isNaN(new Date(meta.blockTimestamp).getTime()) ? meta.blockTimestamp : null;
    if (typeof t.uniqueId !== "string" || typeof t.hash !== "string" || value === null || block === null || typeof raw.address !== "string" || blockTime === null) return { ok: false };
    out.push({ uniqueId: t.uniqueId, hash: t.hash, blockNumber: block, value, contract: raw.address, to: typeof t.to === "string" ? t.to : null, blockTime });
  }
  // pageKey 只能没有、为空或是字符串；别的形状判不了是不是最后一页，整页读不出（第三次审查 F4）。
  const pk = b.result.pageKey;
  if (pk !== undefined && pk !== null && typeof pk !== "string") return { ok: false };
  return { ok: true, transfers: out, pageKey: typeof pk === "string" && pk ? pk : null };
}

/** 两页合起来不重不漏：按 uniqueId 去重。 */
export function mergePages(pages: TransferCandidate[][]): TransferCandidate[] {
  const seen = new Map<string, TransferCandidate>();
  for (const p of pages) for (const t of p) if (!seen.has(t.uniqueId)) seen.set(t.uniqueId, t);
  return [...seen.values()];
}

const topicAddress = (topic: unknown): string | null => (typeof topic === "string" && /^0x[0-9a-fA-F]{64}$/.test(topic) ? getAddress("0x" + topic.slice(26)) : null);

/** CH-01：逐笔核对回执——status 0x1，日志里有配置的 USDC 合约发出的 Transfer，to 是收款地址，金额相等；对不上的不算。 */
export function receiptConfirms(receipt: unknown, expected: { usdc: string; to: string; value: string }): boolean {
  const r = receipt as { status?: unknown; logs?: unknown };
  if (r?.status !== "0x1" || !Array.isArray(r.logs) || !isAddress(expected.usdc) || !isAddress(expected.to)) return false;
  return (r.logs as Array<Record<string, unknown>>).some((log) => {
    const topics = Array.isArray(log.topics) ? log.topics : [];
    return (
      typeof log.address === "string" && isAddress(log.address) && getAddress(log.address) === getAddress(expected.usdc) &&
      topics[0] === TRANSFER_TOPIC && topicAddress(topics[2]) === getAddress(expected.to) && hexToUsdc(log.data) === expected.value
    );
  });
}

const USDC_AMOUNT = /^\d+\.\d{6}$/;
const validTime = (v: string): boolean => typeof v === "string" && v !== "" && !Number.isNaN(new Date(v).getTime());

/**
 * CH-06：付款核对——收款地址、金额正好等于应付、转账时间晚于付款单生成；少付"金额不符"，多付"多付"。
 * transfer.value 用公链适配器（usdcTransfersTo 的 TransferCandidate.value）的格式：USDC 金额、正好 6 位小数，例如 "619.000000"；
 * 不是这个格式（例如链上的原始整数）、时间读不出的，一律"金额不符"，不当作已付。
 */
export function judgePayout(payout: { to: string; amount: string; createdAt: string }, transfer: { to: string; value: string; blockTime: string }): "paid" | "mismatch" | "overpaid" {
  if (!isAddress(transfer.to) || !isAddress(payout.to) || getAddress(transfer.to) !== getAddress(payout.to)) return "mismatch";
  if (!validTime(transfer.blockTime) || !validTime(payout.createdAt)) return "mismatch";
  if (new Date(transfer.blockTime) <= new Date(payout.createdAt)) return "mismatch";
  if (typeof transfer.value !== "string" || !USDC_AMOUNT.test(transfer.value)) return "mismatch";
  const paid = new Decimal(transfer.value);
  const due = new Decimal(payout.amount);
  if (paid.eq(due)) return "paid";
  return paid.lt(due) ? "mismatch" : "overpaid";
}
