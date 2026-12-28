import { MOCK_USERS } from "@/lib/auth/identities";

// Mock 登录的跟投人用的签名专用钱包（预览与本机；生产里 Mock 登录永远 404，这里的私钥是公开的开发链测试私钥，不放任何资金）。
// 场景里预置的批准名单（e2e/fixtures/scenarios/sessions.json 等）把签名钱包地址登记成这两把钥匙对应的地址。
export const MOCK_SIGNERS: Readonly<Record<string, { address: string; privateKey: `0x${string}` }>> = Object.freeze({
  [MOCK_USERS.follower]: { address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" },
  [MOCK_USERS.followerB]: { address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", privateKey: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" },
});

/** Mock 登录时签名内容里的应用编号（真实环境用 NEXT_PUBLIC_PRIVY_APP_ID）。 */
export const MOCK_PRIVY_APP_ID = "app_mock_e2e";
