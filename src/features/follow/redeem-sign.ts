import { MOCK_PRIVY_APP_ID } from "@/lib/follow/mock-wallet";
import { verifyRedeem, type RedeemMessage, type VerifyResult } from "@/lib/follow/eip712";
import { receiveConfigFor } from "@/lib/policy/receive";

// 赎回签名的核验口径（plan 2.9"签名"、W-30）：网页收下时和 runner 处理时用同一套期望值。
// 应用编号：live 只认 NEXT_PUBLIC_PRIVY_APP_ID；e2e- 范围另认 Mock 登录的 MOCK_PRIVY_APP_ID（预览里的 Mock Privy 签名）。
// 链编号：收款配置里开放的链（签名域里的 chainId，不是入金用哪条链）。

export function allowedAppIds(scope: string, env: Record<string, string | undefined> = process.env): string[] {
  const real = env.NEXT_PUBLIC_PRIVY_APP_ID ? [env.NEXT_PUBLIC_PRIVY_APP_ID] : [];
  return scope === "live" ? real : [MOCK_PRIVY_APP_ID, ...real];
}

export function allowedChainIds(scope: string): number[] {
  return receiveConfigFor(scope).chains.filter((c) => c.open).map((c) => c.chainId);
}

export async function checkRedeemSignature(input: {
  scope: string;
  chainId: number;
  message: RedeemMessage;
  signature: string;
  submittedAt: Date;
  signer: string;
  maxAgeSeconds: number;
}): Promise<VerifyResult> {
  const apps = allowedAppIds(input.scope);
  const appId = apps.includes(input.message.appId) ? input.message.appId : (apps[0] ?? "");
  return verifyRedeem({
    chainId: input.chainId,
    message: input.message,
    signature: input.signature,
    submittedAt: input.submittedAt,
    expected: { appId, chainIds: allowedChainIds(input.scope), signer: input.signer },
    maxAgeSeconds: input.maxAgeSeconds,
  });
}
