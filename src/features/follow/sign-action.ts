"use server";

import { randomUUID } from "node:crypto";
import { getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { authAdapter, mockLoginAvailable, requireFollower } from "@/lib/auth/session";
import { redeemTypedData, type RedeemMessage } from "@/lib/follow/eip712";
import { MOCK_PRIVY_APP_ID, MOCK_SIGNERS } from "@/lib/follow/mock-wallet";
import { redeemChainFor, signingTime } from "./web";

// Mock 登录时代跟投人签赎回（预览与本机；生产里 Mock 登录不可用，这里直接拒绝）。
// 只签会话绑定的那位跟投人、用他登记的签名钱包对应的公开测试私钥；签好的内容交回浏览器，由浏览器照常 POST /api/follow/redemptions，
// 核验仍在接口里做（W-37）。真实环境由 Privy 签名专用钱包在浏览器里签，这份参考实现没有接（docs/decisions/follow.md）。
export type SignedRedeem = { ok: true; body: { chainId: number; message: RedeemMessage; signature: string } } | { ok: false; reason: string };

export async function signRedeemMock(): Promise<SignedRedeem> {
  if (authAdapter() !== "mock" || !mockLoginAvailable()) return { ok: false, reason: "wallet-signing-unavailable" };
  const guard = await requireFollower();
  if (!guard.ok) return { ok: false, reason: guard.status === 401 ? "unauthenticated" : "forbidden" };
  const f = guard.value;
  if (f.viewer.via !== "mock") return { ok: false, reason: "wallet-signing-unavailable" };
  const key = MOCK_SIGNERS[f.viewer.userId];
  if (!key || getAddress(key.address) !== getAddress(f.follower.signerAddress)) return { ok: false, reason: "no-mock-signer" };
  const chainId = await redeemChainFor(f);
  if (chainId === null) return { ok: false, reason: "no-open-chain" };
  const message: RedeemMessage = { appId: MOCK_PRIVY_APP_ID, signer: getAddress(key.address), nonce: `r-${randomUUID()}`, signedAt: await signingTime(f) };
  const signature = await privateKeyToAccount(key.privateKey).signTypedData(redeemTypedData(chainId, message));
  return { ok: true, body: { chainId, message, signature } };
}
