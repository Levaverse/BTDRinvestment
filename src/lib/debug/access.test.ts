import { describe, expect, it } from "vitest";
import type { Viewer } from "@/lib/auth/session";
import { debugAccess } from "./access";

// 审查返修 R1-F9：manual-test 按计划用 Privy 登录，Privy 会话的 debug 永远为 false；发起人仍要能在 /debug 读回真实链路记录。
const privy = (userId: string): Viewer => ({ userId, scope: "live", via: "privy", debug: false });
const mock = (debug: boolean): Viewer => ({ userId: "mock-owner", scope: "e2e-run-1", via: "mock", debug });
const manualTest = { VERCEL_ENV: "preview", REAL_CHAIN_ENABLED: "1" };
const base = { production: false, byHeader: false, viewer: null, owner: false, env: manualTest };

describe("/debug 的访问", () => {
  it("manual-test 上 Privy 登录的发起人只读看真实链路记录", () => {
    expect(debugAccess({ ...base, viewer: privy("did:privy:owner"), owner: true })).toEqual({ kind: "real-chain-owner" });
  });
  it("Privy 登录的其他人、没开真实链路的预览、生产都看不到", () => {
    expect(debugAccess({ ...base, viewer: privy("did:privy:other"), owner: false })).toEqual({ kind: "none" });
    expect(debugAccess({ ...base, viewer: privy("did:privy:owner"), owner: true, env: { VERCEL_ENV: "preview" } })).toEqual({ kind: "none" });
    expect(debugAccess({ ...base, viewer: privy("did:privy:owner"), owner: true, env: { VERCEL_ENV: "production", REAL_CHAIN_ENABLED: "1" } })).toEqual({ kind: "none" });
    expect(debugAccess({ ...base, viewer: privy("did:privy:owner"), owner: true, production: true })).toEqual({ kind: "none" });
  });
  it("Mock 调试会话照旧按运行范围；没登录只带请求头时没有范围；什么都没有就 404", () => {
    expect(debugAccess({ ...base, viewer: mock(true), owner: true })).toEqual({ kind: "session", scope: "e2e-run-1" });
    expect(debugAccess({ ...base, viewer: mock(false), owner: true })).toEqual({ kind: "none" });
    expect(debugAccess({ ...base, byHeader: true })).toEqual({ kind: "header" });
    expect(debugAccess(base)).toEqual({ kind: "none" });
  });
});
