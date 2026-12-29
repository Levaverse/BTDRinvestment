import "server-only";
// next/headers、next/navigation 按需加载：生产 runner（src/runner/）也用这里的 bindViewer，它不在 Next 里运行。
import { loadVerificationKey, verifyAccessToken } from "@/lib/adapters/privy/token";
import { withWebTransaction } from "@/lib/db/server";
import type { Queryable } from "@/lib/db/types";
import { isE2eScope, isProduction, LIVE_SCOPE } from "@/lib/runtime";
import { signPayload, verifyPayload } from "./cookie";
import { ACCOUNT_CAP, MOCK_USERS, PRIVY_COOKIE, SESSION_COOKIE, SESSION_TTL_SECONDS, type Role } from "./identities";

// 身份只认用户编号（Privy 的 sub，或 Mock 登录的固定编号）。页面读哪个 scope：生产固定 live；预览由 Mock 登录时的运行编号决定（签名 Cookie）。
export type Viewer = { userId: string; scope: string; via: "mock" | "privy"; debug: boolean };
export type FollowerRecord = { id: string; privyUserId: string; signerAddress: string; testAccount: boolean };
export type Resolved = { viewer: Viewer; role: Role; follower: FollowerRecord | null };
export type Guard<T> = { ok: true; value: T } | { ok: false; status: 401 | 403 };

export function authAdapter(env: Record<string, string | undefined> = process.env): "mock" | "privy" {
  if (isProduction(env)) return "privy";
  return env.AUTH_ADAPTER === "privy" ? "privy" : "mock";
}

/** 生产环境里 Mock 登录不管怎么设都不可用。 */
export function mockLoginAvailable(env: Record<string, string | undefined> = process.env): boolean {
  return !isProduction(env) && authAdapter(env) === "mock" && (env.MOCK_SESSION_SECRET ?? "").length >= 32;
}

type MockPayload = { v: 1; via: "mock"; userId: string; scope: string; debug: boolean; exp: number };

function parseMock(value: unknown): MockPayload | null {
  if (!value || typeof value !== "object") return null;
  const p = value as Partial<MockPayload>;
  if (p.v !== 1 || p.via !== "mock" || typeof p.userId !== "string" || typeof p.scope !== "string" || typeof p.exp !== "number") return null;
  if (!Object.values(MOCK_USERS).includes(p.userId as never) || !isE2eScope(p.scope)) return null;
  if (p.exp <= Math.floor(Date.now() / 1000)) return null;
  return { v: 1, via: "mock", userId: p.userId, scope: p.scope, debug: p.debug === true, exp: p.exp };
}

export function mockSessionValue(userId: string, scope: string, debug: boolean): string {
  const secret = process.env.MOCK_SESSION_SECRET;
  if (!mockLoginAvailable() || !secret) throw new Error("Mock 登录不可用");
  const payload: MockPayload = { v: 1, via: "mock", userId, scope, debug, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS };
  return signPayload(payload, secret);
}

export async function currentViewer(): Promise<Viewer | null> {
  const { cookies } = await import("next/headers");
  const jar = await cookies();
  if (mockLoginAvailable()) {
    const mock = parseMock(verifyPayload(jar.get(SESSION_COOKIE)?.value, process.env.MOCK_SESSION_SECRET));
    if (mock) return { userId: mock.userId, scope: mock.scope, via: "mock", debug: mock.debug };
  }
  if (authAdapter() === "privy") {
    const key = loadVerificationKey(process.env.PRIVY_VERIFICATION_KEY);
    if (!key.ok) return null;
    const result = verifyAccessToken(jar.get(PRIVY_COOKIE)?.value, { key: key.key, appId: process.env.NEXT_PUBLIC_PRIVY_APP_ID });
    if (result.ok) return { userId: result.claims.userId, scope: LIVE_SCOPE, via: "privy", debug: false };
  }
  return null;
}

export function isOwner(viewer: Viewer): boolean {
  if (viewer.via === "mock") return viewer.userId === MOCK_USERS.owner;
  const owner = process.env.OWNER_PRIVY_USER_ID;
  return typeof owner === "string" && owner !== "" && viewer.userId === owner;
}

export type Binding = { kind: "owner" } | { kind: "system" } | { kind: "follower"; followerId: string } | { kind: "none" };

/**
 * 在当前事务里绑定身份：跟投相关表的行级权限只放行 app.viewer 为 owner、system 的，或 app.follower_id 等于行里跟投人编号的。
 * 全仓库只有这里调用 set_config（plan 3.1）。第三个参数 true 表示只在本事务内有效。
 */
export async function bindViewer(db: Queryable, binding: Binding): Promise<void> {
  const viewer = binding.kind === "owner" || binding.kind === "system" ? binding.kind : "";
  const follower = binding.kind === "follower" ? binding.followerId : "";
  await db.query("select set_config('app.viewer', $1, true), set_config('app.follower_id', $2, true)", [viewer, follower]);
}

export function bindingFor(resolved: Resolved): Binding {
  if (resolved.role === "owner") return { kind: "owner" };
  if (resolved.role === "follower" && resolved.follower) return { kind: "follower", followerId: resolved.follower.id };
  return { kind: "none" };
}

/** 网页事务里以当前身份读写。 */
export async function withViewer<T>(binding: Binding, fn: (db: Queryable) => Promise<T>, options: { readOnly?: boolean } = {}): Promise<T> {
  return withWebTransaction((db) => fn(db), { ...options, prepare: (db) => bindViewer(db, binding) });
}

export async function findFollower(db: Queryable, scope: string, userId: string): Promise<FollowerRecord | null> {
  const found = await db.query<{ id: string; privy_user_id: string; signer_address: string; test_account: boolean }>(
    "select id, privy_user_id, signer_address, test_account from followers where scope = $1 and privy_user_id = $2 and status = 'approved'",
    [scope, userId],
  );
  const row = found.rows[0];
  return row ? { id: row.id, privyUserId: row.privy_user_id, signerAddress: row.signer_address, testAccount: row.test_account } : null;
}

export async function resolveViewer(): Promise<Resolved | null> {
  const viewer = await currentViewer();
  if (!viewer) return null;
  if (isOwner(viewer)) return { viewer, role: "owner", follower: null };
  const follower = await withViewer({ kind: "system" }, (db) => findFollower(db, viewer.scope, viewer.userId), { readOnly: true });
  return { viewer, role: follower ? "follower" : "other", follower };
}

export async function requireOwner(): Promise<Guard<Resolved>> {
  const resolved = await resolveViewer();
  if (!resolved) return { ok: false, status: 401 };
  return resolved.role === "owner" ? { ok: true, value: resolved } : { ok: false, status: 403 };
}

export async function requireFollower(): Promise<Guard<Resolved & { follower: FollowerRecord }>> {
  const resolved = await resolveViewer();
  if (!resolved) return { ok: false, status: 401 };
  if (resolved.role !== "follower" || !resolved.follower) return { ok: false, status: 403 };
  return { ok: true, value: { ...resolved, follower: resolved.follower } };
}

export async function requireVisitor(): Promise<Guard<Resolved>> {
  const resolved = await resolveViewer();
  return resolved ? { ok: true, value: resolved } : { ok: false, status: 401 };
}

/** 页面用：没登录转到登录页；不够权限返回 null，由页面显示"没有权限"。 */
export async function pageGuard<T>(guard: Guard<T>): Promise<T | null> {
  if (guard.ok) return guard.value;
  if (guard.status === 401) {
    const { redirect } = await import("next/navigation");
    redirect("/login");
  }
  return null;
}

/** 接口用：没登录 401，不够权限 403。 */
export function apiDenied(guard: Guard<unknown>): Response | null {
  if (guard.ok) return null;
  return Response.json({ error: guard.status === 401 ? "unauthenticated" : "forbidden" }, { status: guard.status });
}

/** 记一个出现过的账号；到 400 个就拒绝新账号（老账号照常，PV-14）。返回 false 表示暂停注册。 */
export async function admitAccount(scope: string, userId: string): Promise<boolean> {
  return withViewer({ kind: "system" }, (db) => admitAccountTx(db, scope, userId));
}

/**
 * 在调用方的事务里判断并登记（plan 2.9、Q10）：先按范围取事务级咨询锁，计数和新增串行进行，
 * 两个新账号同时到也不会一起读到 399 而突破 400 的上限（第三次审查 F11）。已有账号不受上限影响。
 */
export async function admitAccountTx(db: Queryable, scope: string, userId: string): Promise<boolean> {
  await db.query("select pg_advisory_xact_lock(hashtextextended('privy-accounts:' || $1, 0))", [scope]);
  const seen = await db.query("select 1 from privy_accounts where scope = $1 and privy_user_id = $2", [scope, userId]);
  if (seen.rows.length > 0) return true;
  const count = await db.query<{ n: string }>("select count(*)::text as n from privy_accounts where scope = $1", [scope]);
  if (Number(count.rows[0]?.n ?? "0") >= ACCOUNT_CAP) return false;
  await db.query(
    "insert into privy_accounts (scope, produced_by, privy_user_id) values ($1, 'foundation.login', $2) on conflict (scope, privy_user_id) do nothing",
    [scope, userId],
  );
  return true;
}
