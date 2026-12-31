import Decimal from "decimal.js";
import { getAddress, isAddress, keccak256, toHex } from "viem";
import { isoInstant } from "@/lib/contracts/common";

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

/**
 * 调用方给的 USDC 金额统一按六位小数规范化后再比（审查建议 R2-F19 及举一反三）："500"、"500.00"、"500.000000" 是同一个数；
 * 写法不对（负数、科学计数、空白、空串）或超过六位小数（USDC 付不出来）返回 null，由各处给明确的拒绝结果，不按字符串全等比较。
 */
export function usdcAmount(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d+(\.\d{1,6})?$/.test(v)) return null;
  return new Decimal(v).toFixed(6);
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
    // 区块时间要是完整的 ISO 时刻、真实的日历日（第 12 轮审查 F1 举一反三）：2027-02-29 不被当作 3 月 1 日的候选。
    const blockTime = typeof meta.blockTimestamp === "string" && isoInstant(meta.blockTimestamp) !== null ? meta.blockTimestamp : null;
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
 *     日志序号写法不对、候选那条日志缺合约地址或 topics 或 data），判不了是不是又一笔同额候选，调用方整次按"不可用"处理，不能把它当作不存在。
 * 不分真实和 Mock：回执必须带 transactionHash、blockNumber，每条日志必须带 logIndex，缺了就是 unverifiable
 *（地基返修收尾：场景里的合成回执已经补齐这几项，Mock 不再放宽，a2 返修报告"需要别的线配合"第 4 项）。
 */
export type ReceiptVerdict = "match" | "mismatch" | "unverifiable";
export function checkReceipt(
  receipt: unknown,
  expected: { usdc: string; to: string; value: string; hash: string; blockNumber: number; logIndex: number },
): ReceiptVerdict {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return "unverifiable";
  if (!isAddress(expected.usdc) || !isAddress(expected.to)) return "unverifiable";
  const value = usdcAmount(expected.value);
  if (value === null) return "unverifiable";
  const r = receipt as { status?: unknown; logs?: unknown; transactionHash?: unknown; blockNumber?: unknown };
  if (typeof r.transactionHash !== "string" || r.transactionHash.toLowerCase() !== expected.hash.toLowerCase()) return "unverifiable";
  if (hexToNumber(r.blockNumber) !== expected.blockNumber) return "unverifiable";
  if (r.status === "0x0") return "mismatch";
  if (r.status !== "0x1") return "unverifiable";
  if (!Array.isArray(r.logs)) return "unverifiable";
  const logs = r.logs as unknown[];
  if (logs.some((l) => !l || typeof l !== "object" || Array.isArray(l))) return "unverifiable";
  const entries = logs as Array<Record<string, unknown>>;
  if (entries.some((l) => hexToNumber(l.logIndex) === null)) return "unverifiable";
  // 只看候选那一条（按 uniqueId 的序号绑定 logIndex）。
  const pool = entries.filter((l) => hexToNumber(l.logIndex) === expected.logIndex);
  // 第七轮审查 F2 举一反三：候选那条日志缺合约地址、topics 或 data（或写法读不出），和"读得清但对不上"不是一回事——
  // 判不了它是不是这笔转账，按 unverifiable，不悄悄跳过（跳过就可能藏掉一笔同额候选）。
  const readable = (log: Record<string, unknown>) =>
    typeof log.address === "string" && isAddress(log.address) && Array.isArray(log.topics) && log.topics.every((x) => typeof x === "string") && hexToUsdc(log.data) !== null;
  if (pool.some((l) => !readable(l))) return "unverifiable";
  const matches = (log: Record<string, unknown>) => {
    const topics = Array.isArray(log.topics) ? log.topics : [];
    return (
      typeof log.address === "string" && isAddress(log.address) && getAddress(log.address) === getAddress(expected.usdc) &&
      topics[0] === TRANSFER_TOPIC && topicAddress(topics[2]) === getAddress(expected.to) && hexToUsdc(log.data) === value
    );
  };
  return pool.some(matches) ? "match" : "mismatch";
}

/** 旧接口：只回答"对得上没有"，不区分对不上和读不清（新代码用 checkReceipt）。 */
export function receiptConfirms(receipt: unknown, expected: { usdc: string; to: string; value: string }): boolean {
  const r = receipt as { status?: unknown; logs?: unknown };
  const value = usdcAmount(expected.value);
  if (r?.status !== "0x1" || !Array.isArray(r.logs) || !isAddress(expected.usdc) || !isAddress(expected.to) || value === null) return false;
  return (r.logs as Array<Record<string, unknown>>).some((log) => {
    const topics = Array.isArray(log?.topics) ? log.topics : [];
    return (
      typeof log?.address === "string" && isAddress(log.address) && getAddress(log.address) === getAddress(expected.usdc) &&
      topics[0] === TRANSFER_TOPIC && topicAddress(topics[2]) === getAddress(expected.to) && hexToUsdc(log.data) === value
    );
  });
}

const USDC_AMOUNT = /^\d+\.\d{6}$/;
/** 第 12 轮审查 F1：完整的 ISO 时刻、真实的日历日才读得出；"2027-02-29T15:00:00Z" 不再被归一化成 3 月 1 日、拿去和付款单生成时间比。 */
const validTime = (v: string): boolean => isoInstant(v) !== null;

/**
 * CH-06：付款核对（计划 2.9 Q8、4.8 follow:payout-verify）——收款地址、链、币种对得上，转账时间晚于付款单生成，金额正好等于应付才"已付"；
 * 多付"多付"；其余都是"金额不符"：
 * - 少付（`short`）：这笔转账算核销，按差额生成补付单（`topup`）。
 * - 收款地址不对（`wrong-address`）、链不对（`wrong-chain`）、币种不对（`wrong-token`）、转账早于付款单（`before-sheet`）、
 *   金额或时间读不出（`unreadable`）：也是"金额不符"，但不核销、不生成补付单，交易编号不记在付款单上（`applies: false`）。
 * 第六轮审查 F1 改正：第五轮把后一类改成返回 "rejected"（不核销、付款单回到 pending），与计划 4.8 原文"收款地址或链不对、
 * 时间早于付款单生成，变'金额不符'"相反；协调者按"计划为准"定，改回 "mismatch"，原因见 `judgePayoutDetail` 的 `reason`。
 * transfer.value 用公链适配器（usdcTransfersTo 的 TransferCandidate.value）的格式：USDC 金额、正好 6 位小数，例如 "619.000000"；
 * 不是这个格式（例如链上的原始整数）的不当作已付，也不当作少付（`unreadable`）。
 * 第七轮审查 F2（计划 2.9 Q8"收款地址、链、币种对得上，金额正好等于应付，转账时间晚于付款单生成时间"）：这几项是核对的全部依据，
 * 付款单或转账缺任何一项——链编号、USDC 合约、收款地址、金额、时间——或写法读不出，就核实不了，判 `unreadable`
 *（"金额不符"、不核销、不生成补付单），不判"已付"，也不判多付、少付。缺的一项不当作"两边都没有所以相同"（原来两边都不给链编号和合约时照样判已付）。
 * 先查齐全再比对：缺收款地址判 `unreadable`，不判 `wrong-address`。
 * 第 12 轮审查 F1：时间要是带时区的完整 ISO 时刻、而且是真实的日历日（`isoInstant`）；不存在的日子（2027-02-29、4 月 31 日）判 `unreadable`。
 */
export type PayoutVerdict = "paid" | "mismatch" | "overpaid";
export type PayoutMismatchReason = "short" | "wrong-address" | "wrong-chain" | "wrong-token" | "before-sheet" | "unreadable";
export type PayoutJudgement = {
  verdict: PayoutVerdict;
  /** 只在 verdict 为 "mismatch" 时有值，写进 payouts.mismatch_reason。 */
  reason: PayoutMismatchReason | null;
  /** 这笔转账是否核销这张付款单（记 tx_hash、占 payouts_tx_applied_once）：已付、多付、少付是；其余"金额不符"不是。 */
  applies: boolean;
  /** 少付时的差额（补付单金额），其余为 null。 */
  topup: string | null;
};
/** 付款单与转账共有的三项：收款地址、链编号、USDC 合约。调用方从付款单（payout_address、chain_id、usdc_contract）和这次查询的链、合约填，三项都必填。 */
type PayoutSide = { to: string; chainId: number; usdc: string };
/** 应付金额最多六位小数（R2-F19 举一反三）：多出的位数 USDC 付不出来，按少付生成的补付单也付不出去，判 unreadable。 */
const PAYOUT_AMOUNT = /^\d+(\.\d{1,6})?$/;
const readableAddress = (v: unknown): v is string => typeof v === "string" && isAddress(v);
const readableChain = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
/** 付款单和转账的每一项都在、写法读得出（第七轮审查 F2）。 */
function complete(payout: unknown, transfer: unknown): boolean {
  if (!payout || typeof payout !== "object" || !transfer || typeof transfer !== "object") return false;
  const p = payout as Record<string, unknown>;
  const t = transfer as Record<string, unknown>;
  return (
    readableAddress(p.to) && readableAddress(t.to) && readableChain(p.chainId) && readableChain(t.chainId) && readableAddress(p.usdc) && readableAddress(t.usdc) &&
    typeof p.amount === "string" && PAYOUT_AMOUNT.test(p.amount) && new Decimal(p.amount).gt(0) && typeof t.value === "string" && USDC_AMOUNT.test(t.value) &&
    typeof p.createdAt === "string" && validTime(p.createdAt) && typeof t.blockTime === "string" && validTime(t.blockTime)
  );
}
const sameAddress = (a: string, b: string): boolean => getAddress(a) === getAddress(b);
const notApplied = (reason: Exclude<PayoutMismatchReason, "short">): PayoutJudgement => ({ verdict: "mismatch", reason, applies: false, topup: null });
export function judgePayoutDetail(
  payout: PayoutSide & { amount: string; createdAt: string },
  transfer: PayoutSide & { value: string; blockTime: string },
): PayoutJudgement {
  if (!complete(payout, transfer)) return notApplied("unreadable");
  if (!sameAddress(transfer.to, payout.to)) return notApplied("wrong-address");
  if (payout.chainId !== transfer.chainId) return notApplied("wrong-chain");
  if (!sameAddress(payout.usdc, transfer.usdc)) return notApplied("wrong-token");
  if ((isoInstant(transfer.blockTime) ?? 0) <= (isoInstant(payout.createdAt) ?? 0)) return notApplied("before-sheet");
  const paid = new Decimal(transfer.value);
  const due = new Decimal(payout.amount);
  if (paid.eq(due)) return { verdict: "paid", reason: null, applies: true, topup: null };
  if (paid.gt(due)) return { verdict: "overpaid", reason: null, applies: true, topup: null };
  return { verdict: "mismatch", reason: "short", applies: true, topup: due.minus(paid).toFixed() };
}
export function judgePayout(
  payout: PayoutSide & { amount: string; createdAt: string },
  transfer: PayoutSide & { value: string; blockTime: string },
): PayoutVerdict {
  return judgePayoutDetail(payout, transfer).verdict;
}
