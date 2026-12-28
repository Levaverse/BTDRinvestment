import { cookies } from "next/headers";
import { loadVerificationKey, verifyAccessToken } from "@/lib/adapters/privy/token";
import { PRIVY_COOKIE } from "@/lib/auth/identities";
import { admitAccount, authAdapter } from "@/lib/auth/session";
import { LIVE_SCOPE } from "@/lib/runtime";

export const dynamic = "force-dynamic";

// 服务端核验 Privy 访问令牌（签发方、应用编号、过期时间），通过后把令牌放进 HttpOnly Cookie；每次请求仍会重新核验。
export async function POST(request: Request): Promise<Response> {
  if (authAdapter() !== "privy") return new Response(null, { status: 404 });
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const key = loadVerificationKey(process.env.PRIVY_VERIFICATION_KEY);
  if (!key.ok) return Response.json({ error: "login-unavailable" }, { status: 503 });
  const result = verifyAccessToken(token, { key: key.key, appId: process.env.NEXT_PUBLIC_PRIVY_APP_ID });
  if (!result.ok) return Response.json({ error: "rejected" }, { status: 401 });
  if (!(await admitAccount(LIVE_SCOPE, result.claims.userId))) return Response.json({ error: "registration-closed" }, { status: 423 });
  const jar = await cookies();
  const maxAge = Math.max(0, result.claims.expiresAt - Math.floor(Date.now() / 1000));
  jar.set(PRIVY_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: true, path: "/", maxAge });
  return Response.json({ ok: true });
}

export async function DELETE(): Promise<Response> {
  const jar = await cookies();
  jar.delete(PRIVY_COOKIE);
  return Response.json({ ok: true });
}
