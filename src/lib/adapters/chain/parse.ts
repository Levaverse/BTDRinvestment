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

export type TransferCandidate = { uniqueId: string; hash: string; blockNumber: number; logIndex: number; value: string; contract: string; to: string | null; blockTime: string };

/** uniqueId 是"交易编号:log:序号"（CH-01）；序号按十进制。读不出、或交易编号对不上 hash 的，返回 null。 */
export function uniqueIdLogIndex(uniqueId: string, hash: string): number | null {
  const m = /^(0x[0-9a-fA-F]{64}):log:(\d{1,9})$/.exec(uniqueId);
  if (!m || (m[1] as string).toLowerCase() !== hash.toLowerCase()) return null;
  return Number(m[2]);
}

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
    // 原生 USDC 的精度就是 6（CH-01 写明 0x6）：缺精度或给了别的精度，换算出来的金额不可信，整页读不出，
    // 不按返回的精度换算后把同额候选筛掉（第四次审查 F27）。
    const value = hexToNumber(raw.decimal) === 6 ? hexToUsdc(raw.value, 6) : null;
    const block = hexToNumber(t.blockNum);
    const meta = (t.metadata ?? {}) as Record<string, unknown>;
    const blockTime = typeof meta.blockTimestamp === "string" && !Number.isNaN(new Date(meta.blockTimestamp).getTime()) ? meta.blockTimestamp : null;
    const hash = typeof t.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(t.hash) ? t.hash : null;
    const logIndex = typeof t.uniqueId === "string" && hash ? uniqueIdLogIndex(t.uniqueId, hash) : null;
    if (typeof t.uniqueId !== "string" || hash === null || logIndex === null || value === null || block === null || typeof raw.address !== "string" || !isAddress(raw.address) || blockTime === null) return { ok: false };
    out.push({ uniqueId: t.uniqueId, hash, blockNumber: block, logIndex, value, contract: raw.address, to: typeof t.to === "string" ? t.to : null, blockTime });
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

/**
 * CH-01：逐笔核对回执，分三种结论（第四次审查 F25、F26）：
 *   - match：status 0x1，候选那一条日志（按 uniqueId 的序号绑定 logIndex）是配置的 USDC 合约发出的 Transfer，to 是收款地址，金额相等；
 *   - mismatch：回执读得清楚但对不上（交易失败 0x0、那条日志不是这笔转账、找不到那条日志），这一笔不算；
 *   - unverifiable：回执本身读不清（不是对象、status 不是 0x0/0x1、成功却没有日志数组、日志不是对象、交易编号或区块号对不上候选、
 *     日志序号写法不对），判不了是不是又一笔同额候选，调用方整次按"不可用"处理，不能把它当作不存在。
 * strict（真实模式）：回执必须带 transactionHash、blockNumber，每条日志必须带 logIndex，缺了就是 unverifiable；
 * 不 strict（Mock）：锁定场景里的合成回执只写了 status 与 logs，缺这几个字段时不核，写了就照样核。
 */
export type ReceiptVerdict = "match" | "mismatch" | "unverifiable";
export function checkReceipt(
  receipt: unknown,
  expected: { usdc: string; to: string; value: string; hash: string; blockNumber: number; logIndex: number },
  opts: { strict: boolean } = { strict: true },
): ReceiptVerdict {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return "unverifiable";
  if (!isAddress(expected.usdc) || !isAddress(expected.to)) return "unverifiable";
  const r = receipt as { status?: unknown; logs?: unknown; transactionHash?: unknown; blockNumber?: unknown };
  if (r.transactionHash !== undefined || opts.strict) {
    if (typeof r.transactionHash !== "string" || r.transactionHash.toLowerCase() !== expected.hash.toLowerCase()) return "unverifiable";
  }
  if (r.blockNumber !== undefined || opts.strict) {
    if (hexToNumber(r.blockNumber) !== expected.blockNumber) return "unverifiable";
  }
  if (r.status === "0x0") return "mismatch";
  if (r.status !== "0x1") return "unverifiable";
  if (!Array.isArray(r.logs)) return "unverifiable";
  const logs = r.logs as unknown[];
  if (logs.some((l) => !l || typeof l !== "object" || Array.isArray(l))) return "unverifiable";
  const entries = logs as Array<Record<string, unknown>>;
  const indexed = entries.filter((l) => l.logIndex !== undefined);
  if (indexed.some((l) => hexToNumber(l.logIndex) === null)) return "unverifiable";
  if (opts.strict && indexed.length !== entries.length) return "unverifiable";
  // 有 logIndex 就只看候选那一条；一条都没写（只在 Mock）才退回"任一条对得上"。
  const pool = indexed.length > 0 ? entries.filter((l) => hexToNumber(l.logIndex) === expected.logIndex) : entries;
  const matches = (log: Record<string, unknown>) => {
    const topics = Array.isArray(log.topics) ? log.topics : [];
    return (
      typeof log.address === "string" && isAddress(log.address) && getAddress(log.address) === getAddress(expected.usdc) &&
      topics[0] === TRANSFER_TOPIC && topicAddress(topics[2]) === getAddress(expected.to) && hexToUsdc(log.data) === expected.value
    );
  };
  return pool.some(matches) ? "match" : "mismatch";
}

/** 旧接口：只回答"对得上没有"，不区分对不上和读不清（新代码用 checkReceipt）。 */
export function receiptConfirms(receipt: unknown, expected: { usdc: string; to: string; value: string }): boolean {
  const r = receipt as { status?: unknown; logs?: unknown };
  if (r?.status !== "0x1" || !Array.isArray(r.logs) || !isAddress(expected.usdc) || !isAddress(expected.to)) return false;
  return (r.logs as Array<Record<string, unknown>>).some((log) => {
    const topics = Array.isArray(log?.topics) ? log.topics : [];
    return (
      typeof log?.address === "string" && isAddress(log.address) && getAddress(log.address) === getAddress(expected.usdc) &&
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
