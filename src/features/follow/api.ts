import { requireFollower, RunClosedError, withSessionWrite, type FollowerRecord, type Resolved } from "@/lib/auth/session";
import { WebRejected } from "./web";

// 跟投接口的共用返回（docs/wiring.md"契约补充·W-35 到 W-37"）：只收 application/json；成功和拒绝都返回 JSON，拒绝的正文是 {"reason": "<简短原因>"}，
// 不回显正文、签名。
export const NO_STORE = { "cache-control": "no-store" } as const;

export function reject(status: number, reason: string): Response {
  return Response.json({ reason }, { status, headers: NO_STORE });
}

/** 请求正文最多多少字节（审查 F13）：登记、赎回签名的正文都不到 1 KB，留足余量。 */
export const MAX_BODY_BYTES = 8 * 1024;

/**
 * 在解析前限制正文大小（审查 F13）：content-length 超限直接拒；没写或写小了的，边读边数，超过就停下不再读。
 */
export async function jsonBody(request: Request, maxBytes = MAX_BODY_BYTES): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(type)) return { ok: false, response: reject(400, "json-required") };
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, response: reject(413, "body-too-large") };
  const text = await readCapped(request, maxBytes);
  if (text === null) return { ok: false, response: reject(413, "body-too-large") };
  try {
    return { ok: true, body: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, response: reject(400, "bad-json") };
  }
}

async function readCapped(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function rejectedResponse(error: unknown): Response {
  if (error instanceof WebRejected) return reject(error.status, error.reason);
  throw error;
}

/**
 * 按会话限流（审查 F13）：同一个会话（范围 + 账号）在一个窗口里最多打几次资金 POST。这是每个服务实例内存里的第一道闸，
 * 挡住连点和脚本刷接口，真正的上限在写入事务里按数据库数（web.ts 的 WEB_LIMITS），多实例也算数。
 */
export const SESSION_RATE = { windowMs: 60_000, max: 10 } as const;
const hits = new Map<string, number[]>();

export function sessionAllowed(key: string, now = Date.now()): boolean {
  const recent = (hits.get(key) ?? []).filter((t) => now - t < SESSION_RATE.windowMs);
  if (recent.length >= SESSION_RATE.max) {
    hits.set(key, recent);
    return false;
  }
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 10_000) {
    for (const [k, v] of hits) if (v.every((t) => now - t >= SESSION_RATE.windowMs)) hits.delete(k);
  }
  return true;
}

type SessionFollower = Resolved & { follower: FollowerRecord };

/**
 * W-35、W-37 两个 POST（和本次操作认证的发挑战入口）的共同顺序（审查 F14，docs/wiring.md"W-13、W-23 网页写入的运行门禁"）：
 *   身份（没登录 401 unauthenticated、不在批准名单 403 not-approved，正文都是 reason）→ 会话范围仍可写（已清理的 e2e- 范围 409 run-not-active）
 *   → 按会话限流（429 rate-limited）→ 限制大小后解析正文（413、400）→ 各入口自己的格式与业务判断。
 */
export async function followerPost(request: Request, handle: (f: SessionFollower, body: unknown) => Promise<unknown>): Promise<Response> {
  const guard = await requireFollower();
  if (!guard.ok) return reject(guard.status, guard.status === 401 ? "unauthenticated" : "not-approved");
  const f = guard.value;
  try {
    await withSessionWrite(f, async () => undefined);
  } catch (error) {
    if (error instanceof RunClosedError) return reject(409, "run-not-active");
    throw error;
  }
  if (!sessionAllowed(`${f.viewer.scope}:${f.viewer.userId}:${new URL(request.url).pathname}`)) return reject(429, "rate-limited");
  const parsed = await jsonBody(request);
  if (!parsed.ok) return parsed.response;
  try {
    return Response.json(await handle(f, parsed.body), { status: 201, headers: NO_STORE });
  } catch (error) {
    return rejectedResponse(error);
  }
}
