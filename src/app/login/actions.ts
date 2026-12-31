"use server";

import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { sameSecret } from "@/lib/auth/cookie";
import { MOCK_USERS, SESSION_COOKIE, SESSION_TTL_SECONDS, type MockIdentity } from "@/lib/auth/identities";
import { admitAccount, mockLoginAvailable, mockSessionValue, RunClosedError } from "@/lib/auth/session";
import { isE2eScope } from "@/lib/runtime";

const IDENTITIES = new Set<MockIdentity>(["owner", "follower", "followerB", "other"]);

// Mock 登录（预览与本机）。调试口令填对才在签名 Cookie 里记"可看调试页"；留空或填错照常登录。口令不进网址和日志。
export async function mockLogin(formData: FormData): Promise<void> {
  if (!mockLoginAvailable()) notFound();
  const identity = String(formData.get("identity") ?? "") as MockIdentity;
  if (!IDENTITIES.has(identity)) notFound();
  const debug = sameSecret(String(formData.get("debugToken") ?? ""), process.env.DEBUG_TOKEN);
  const requested = String(formData.get("run") ?? "");
  const scope = isE2eScope(requested) ? requested : `e2e-manual-${randomBytes(6).toString("hex")}`;
  const userId = MOCK_USERS[identity];
  // 点名的运行已在清理或清理完：不往那个范围写 privy_accounts，也不发会话（a4 审计 F10）。
  let admitted: boolean;
  try {
    admitted = await admitAccount(scope, userId);
  } catch (error) {
    if (error instanceof RunClosedError) notFound();
    throw error;
  }
  if (!admitted) redirect("/login?closed=1");
  const jar = await cookies();
  jar.set(SESSION_COOKIE, mockSessionValue(userId, scope, debug), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.VERCEL_ENV === "preview",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
  redirect("/");
}

export async function logout(): Promise<void> {
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
  redirect("/login");
}
