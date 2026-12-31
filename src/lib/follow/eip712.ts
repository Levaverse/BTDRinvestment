import { getAddress, isAddress, recoverTypedDataAddress, type Hex } from "viem";

// 赎回签名的唯一定义与核验（plan 2.9"签名"、PV-03、W-30）：EIP-712 结构化签名，内容是应用编号、链编号、签名钱包地址、一次性编号、签名时间。
// 默认拒绝：只有 ecrecover 得到的地址正好等于批准名单里的签名钱包地址、内容各项都对、签名时间距离数据库生成的提交时间不超过 5 分钟才通过。
// 签名钱包不开代付，是普通账户；比 65 字节长的签名（合约钱包包装过的）一律拒绝，不截取。
export const REDEEM_DOMAIN = { name: "btdr-follow", version: "1" } as const;
export const REDEEM_TYPES = {
  Redeem: [
    { name: "appId", type: "string" },
    { name: "signer", type: "address" },
    { name: "nonce", type: "string" },
    { name: "signedAt", type: "string" },
  ],
} as const;

export type RedeemMessage = { appId: string; signer: string; nonce: string; signedAt: string };

export function redeemTypedData(chainId: number, message: RedeemMessage) {
  return {
    domain: { ...REDEEM_DOMAIN, chainId },
    types: REDEEM_TYPES,
    primaryType: "Redeem" as const,
    message: { ...message, signer: getAddress(message.signer) as Hex },
  };
}

export type VerifyInput = {
  chainId: number;
  message: RedeemMessage;
  signature: string;
  submittedAt: Date;
  expected: { appId: string; chainIds: number[]; signer: string };
  maxAgeSeconds?: number;
};
export type VerifyResult = { ok: true; recovered: string } | { ok: false; reason: string };

export async function verifyRedeem(input: VerifyInput): Promise<VerifyResult> {
  const { message, expected } = input;
  if (!/^0x[0-9a-fA-F]{130}$/.test(input.signature)) return { ok: false, reason: "signature-not-65-bytes" };
  if (message.appId !== expected.appId) return { ok: false, reason: "wrong-app" };
  if (!expected.chainIds.includes(input.chainId)) return { ok: false, reason: "wrong-chain" };
  if (!isAddress(message.signer) || !isAddress(expected.signer) || getAddress(message.signer) !== getAddress(expected.signer)) return { ok: false, reason: "wrong-signer" };
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(message.nonce)) return { ok: false, reason: "bad-nonce" };
  const signedAt = new Date(message.signedAt);
  // 写法要对，而且是真实的时刻：2027-02-29 这类日期 Date 会自动滚到下一天，按回写的前 19 位比一次（地基返修 a3：F18）。
  if (Number.isNaN(signedAt.getTime()) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(message.signedAt) || signedAt.toISOString().slice(0, 19) !== message.signedAt.slice(0, 19)) {
    return { ok: false, reason: "bad-signed-at" };
  }
  // 提交时间由数据库生成；读不出就没法判断 5 分钟，按拒绝处理（F18）。
  if (!(input.submittedAt instanceof Date) || Number.isNaN(input.submittedAt.getTime())) return { ok: false, reason: "bad-submitted-at" };
  const age = Math.abs(input.submittedAt.getTime() - signedAt.getTime()) / 1000;
  if (age > (input.maxAgeSeconds ?? 300)) return { ok: false, reason: "stale" };
  let recovered: string;
  try {
    recovered = await recoverTypedDataAddress({ ...redeemTypedData(input.chainId, message), signature: input.signature as Hex });
  } catch {
    return { ok: false, reason: "bad-signature" };
  }
  if (getAddress(recovered) !== getAddress(expected.signer)) return { ok: false, reason: "recovered-mismatch" };
  return { ok: true, recovered: getAddress(recovered) };
}
