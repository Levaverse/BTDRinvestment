import "server-only";
// next/headers、next/navigation 按需加载：生产 runner（src/runner/）也用这里的 bindViewer，它不在 Next 里运行。
import { loadVerificationKey, verifyAccessToken } from "@/lib/adapters/privy/token";
import { checkFollowGateTx, followerProjectionTx, type FollowerProjection, type FollowGatePass } from "@/lib/contracts/follow";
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

/**
 * 登录页显示哪一种登录（plan 3.1：由 AUTH_ADAPTER 选，生产固定 Privy）。选了 Mock 却缺 MOCK_SESSION_SECRET（或太短）时
 * 显示"登录暂不可用"，不退到 Privy：自动预览不挂真实的 Privy 客户端，登录页也和后端选的适配器一致（a4 审计 F17，plan 3.1、第 12 节）。
 */
export function loginMode(env: Record<string, string | undefined> = process.env): "privy" | "mock" | "unavailable" {
  if (authAdapter(env) === "privy") return env.NEXT_PUBLIC_PRIVY_APP_ID ? "privy" : "unavailable";
  return mockLoginAvailable(env) ? "mock" : "unavailable";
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

/**
 * Privy 登录的账号读写哪个范围（plan 3.1"页面读哪个 scope"、第 6 节）：生产固定 live；
 * 其余环境（manual-test、本机设 AUTH_ADAPTER=privy）一律用固定的测试范围，不碰共享测试库的 live 行（a4 审计 F1、第三次审查 F10）。
 */
export const PRIVY_TEST_SCOPE = "e2e-manual-test";

export function privyScope(env: Record<string, string | undefined> = process.env): string {
  return isProduction(env) ? LIVE_SCOPE : PRIVY_TEST_SCOPE;
}

export type AdmissionCheck = (scope: string, userId: string) => Promise<boolean>;

/**
 * 从 Privy 访问令牌得出身份：核验签发方、应用编号、过期时间之后，还要核对这个账号已经在这个范围登记过（privy_accounts）。
 * 登录 POST 因 400 人上限拒绝的账号没有登记，拿着同一个有效令牌访问页面和接口也不算登录（plan 2.9 Q10，a4 审计 F2）。
 */
export async function privyViewerFrom(token: string | undefined, env: Record<string, string | undefined>, admitted: AdmissionCheck): Promise<Viewer | null> {
  if (authAdapter(env) !== "privy") return null;
  const key = loadVerificationKey(env.PRIVY_VERIFICATION_KEY);
  if (!key.ok) return null;
  const result = verifyAccessToken(token, { key: key.key, appId: env.NEXT_PUBLIC_PRIVY_APP_ID });
  if (!result.ok) return null;
  const scope = privyScope(env);
  if (!(await admitted(scope, result.claims.userId))) return null;
  return { userId: result.claims.userId, scope, via: "privy", debug: false };
}

/** 这个账号在这个范围里登记过没有（只读，不登记新账号）。 */
export async function accountAdmittedTx(db: Queryable, scope: string, userId: string): Promise<boolean> {
  const seen = await db.query("select 1 from privy_accounts where scope = $1 and privy_user_id = $2", [scope, userId]);
  return seen.rows.length > 0;
}

export async function accountAdmitted(scope: string, userId: string): Promise<boolean> {
  return withViewer({ kind: "system" }, (db) => accountAdmittedTx(db, scope, userId), { readOnly: true });
}

export async function currentViewer(): Promise<Viewer | null> {
  const { cookies } = await import("next/headers");
  const jar = await cookies();
  if (mockLoginAvailable()) {
    const mock = parseMock(verifyPayload(jar.get(SESSION_COOKIE)?.value, process.env.MOCK_SESSION_SECRET));
    if (mock) return { userId: mock.userId, scope: mock.scope, via: "mock", debug: mock.debug };
  }
  // Privy：令牌有效、且账号在这个范围的 privy_accounts 里登记过，才算登录。
  return privyViewerFrom(jar.get(PRIVY_COOKIE)?.value, process.env, accountAdmitted);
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

/** 这个 e2e- 范围已在 e2e_runs 登记、且已在清理或清理完：不再接受新写入（a4 审计 F10）。 */
export class RunClosedError extends Error {
  constructor() {
    super("run-not-active");
    this.name = "RunClosedError";
  }
}

/**
 * 调用方事务不是 read committed：admitAccountTx 拒绝登记（R1-F20）。repeatable read、serializable 的计数用事务开头的快照，
 * 等到咨询锁之后也看不到先拿锁的事务已提交的新增，会凭旧的 399 放进第 401 个；宁可这次登录失败，也不超上限。
 */
export class AdmissionIsolationError extends Error {
  constructor(level: string) {
    super(`admit-needs-read-committed:${level}`);
    this.name = "AdmissionIsolationError";
  }
}

/**
 * 在调用方的事务里判断并登记（plan 2.9、Q10）：先按范围取事务级咨询锁，计数和新增串行进行，
 * 两个新账号同时到也不会一起读到 399 而突破 400 的上限（第三次审查 F11）。已有账号不受上限影响。
 * R1-F20（审查欠账一轮）：锁只在 read committed 下管用（锁之后的每条语句取新快照），所以取锁后先核对隔离级别，不是就抛
 * AdmissionIsolationError、不登记；计数与新增合成一条带条件的插入（名额没满才插），不再是先数再插两条语句。
 * 两条连接的并发证明见 admit-concurrency.test.ts（CI 的 PostgreSQL 上实跑）。
 * e2e- 范围若已登记为运行，要求它仍是 active，并以 for share 锁住登记行，清理开始（改成 cleaning）要等这个事务结束；
 * 已在清理或清理完的运行抛 RunClosedError，不往已清理的范围里写 privy_accounts（a4 审计 F10，plan 3.1、6.1 S-03）。
 */
export async function admitAccountTx(db: Queryable, scope: string, userId: string): Promise<boolean> {
  await db.query("select pg_advisory_xact_lock(hashtextextended('privy-accounts:' || $1, 0))", [scope]);
  const level = (await db.query<{ level: string }>("select current_setting('transaction_isolation') as level")).rows[0]?.level ?? "unknown";
  if (level !== "read committed") throw new AdmissionIsolationError(level);
  if (isE2eScope(scope)) {
    const run = await db.query<{ status: string }>("select status from e2e_runs where scope = $1 for share", [scope]);
    const status = run.rows[0]?.status;
    if (status !== undefined && status !== "active") throw new RunClosedError();
  }
  const seen = await db.query("select 1 from privy_accounts where scope = $1 and privy_user_id = $2", [scope, userId]);
  if (seen.rows.length > 0) return true;
  const inserted = await db.query(
    "insert into privy_accounts (scope, produced_by, privy_user_id) select $1, 'foundation.login', $2 " +
      "where (select count(*) from privy_accounts where scope = $1) < $3 on conflict (scope, privy_user_id) do nothing returning 1",
    [scope, userId, ACCOUNT_CAP],
  );
  return inserted.rows.length > 0;
}

// ── E1b 第二轮返修（l1）：G2-g3-03、G2-g7-06 ──
// 网页写入与清理（S-03）的协调。场景任务的每个事务经 src/lib/debug/run.ts#activeRunDb 先以 for share 锁住 e2e_runs 登记行、核对仍是 active；
// 网页写入（W-35 跟投登记、W-36 指令与动态码、W-37 赎回与一次性编号）原来只认会话身份和时钟，清理完成后还有效的 Mock 会话
// （8 小时有效）仍能往已清理的范围里写行。下面两个是同一口径的网页版本：
//   - assertRunWritable(db, scope)：e2e- 范围在 e2e_runs 登记过的，要求仍是 active，并 for share 锁住登记行到事务结束——
//     清理把它改成 cleaning 要等这个写事务提交（先拿到锁的写入随后由清理收回），改完之后的写入读到的不是 active，抛 RunClosedError，调用方回 409
//     {"reason":"run-not-active"}，什么都不写。没登记的 e2e- 范围（manual-test 的 Privy 测试范围 e2e-manual-test）与 live 不受影响，和 admitAccountTx 同一口径。
//   - withSessionWrite(resolved, fn)：在一个网页事务里按会话绑定身份（bindingFor），先 assertRunWritable(会话的范围)，再执行 fn；
//     W-35 到 W-37 的写入都放进 fn，范围只取会话（resolved.viewer.scope），不收请求里的范围。
// 只做写入前的门禁，不替各入口判断格式、名单和业务条件。
export async function assertRunWritable(db: Queryable, scope: string): Promise<void> {
  if (!isE2eScope(scope)) return;
  const run = await db.query<{ status: string }>("select status from e2e_runs where scope = $1 for share", [scope]);
  const status = run.rows[0]?.status;
  if (status !== undefined && status !== "active") throw new RunClosedError();
}

export async function withSessionWrite<T>(resolved: Resolved, fn: (db: Queryable) => Promise<T>): Promise<T> {
  return withViewer(bindingFor(resolved), async (db) => {
    await assertRunWritable(db, resolved.viewer.scope);
    return fn(db);
  });
}

// E1b 返修（l1）：G-g2-03。跟投人页读锁状态和本人份额：以 system 身份只读，只交出这位跟投人自己的投影（src/lib/contracts/follow.ts#followerProjectionTx）。
// followerId 只取会话绑定的跟投人（requireFollower 的结果），不接受请求里的参数。
export async function readFollowerProjection(resolved: Resolved & { follower: FollowerRecord }): Promise<FollowerProjection> {
  return withViewer({ kind: "system" }, (db) => followerProjectionTx(db, resolved.viewer.scope, resolved.follower.id), { readOnly: true });
}

// ── 地基修订 8（follow 审查 r1 F12）：W-35 登记写入的事务门禁 ──
// 同一个网页事务里：先绑定 system（follow_locks 对跟投人不可见）、核对运行门禁（assertRunWritable），
// 再经 src/lib/contracts/follow.ts#checkFollowGateTx 取跟投门禁的共享锁、判断批准状态、开关与锁定；通过之后把身份改绑为会话的跟投人，
// 再执行 fn（写 follow_claims，仍经跟投人身份的行级权限）。关开关、截止、撤销批准、结束跟投在改状态之前取同一把锁的排他锁
// （src/lib/contracts/follow-gate.ts），所以两边在同一个协调点上串行：先提交的关闭让这次登记被拒（FollowGateClosed，调用方回 409 reason），
// 先拿到锁的登记提交之前关闭一侧等着。fn 里读不到 follow_locks（跟投人身份），gate 也只带开关、锁定版本和测试账号标记，不带任何人的本金与份额。
// 运行已清理抛 RunClosedError（409 run-not-active）；事务不是 read committed 抛 FollowGateIsolationError。
export async function withFollowClaimGate<T>(resolved: Resolved & { follower: FollowerRecord }, fn: (db: Queryable, gate: FollowGatePass) => Promise<T>): Promise<T> {
  const scope = resolved.viewer.scope;
  return withWebTransaction(async (db) => {
    await assertRunWritable(db, scope);
    const gate = await checkFollowGateTx(db, scope, resolved.follower.id);
    await bindViewer(db, { kind: "follower", followerId: resolved.follower.id });
    return fn(db, gate);
  }, { prepare: (db) => bindViewer(db, { kind: "system" }) });
}
