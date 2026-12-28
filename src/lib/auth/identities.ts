// Mock 登录的三种身份（预览与本机；生产永远 404）。编号格式与 Privy 相同：did:privy: 加 25 位小写字母和数字。
export const MOCK_USERS = {
  owner: "did:privy:mockowner0000000000000000",
  follower: "did:privy:mockfollowera000000000000",
  followerB: "did:privy:mockfollowerb000000000000",
  other: "did:privy:mockother0000000000000000",
} as const;

export type MockIdentity = keyof typeof MOCK_USERS;
export const MOCK_IDENTITIES = Object.keys(MOCK_USERS) as MockIdentity[];

export type Role = "owner" | "follower" | "other";

export const SESSION_COOKIE = "btdr_session";
export const PRIVY_COOKIE = "btdr_privy";
export const SESSION_TTL_SECONDS = 8 * 3600;
export const ACCOUNT_CAP = 400;
