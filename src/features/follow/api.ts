import { WebRejected } from "./web";

// 跟投接口的共用返回（docs/wiring.md"契约补充·W-35 到 W-37"）：只收 application/json；成功和拒绝都返回 JSON，拒绝的正文是 {"reason": "<简短原因>"}，
// 不回显正文、签名。
export const NO_STORE = { "cache-control": "no-store" } as const;

export function reject(status: number, reason: string): Response {
  return Response.json({ reason }, { status, headers: NO_STORE });
}

export async function jsonBody(request: Request): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(type)) return { ok: false, response: reject(400, "json-required") };
  try {
    return { ok: true, body: (await request.json()) as unknown };
  } catch {
    return { ok: false, response: reject(400, "bad-json") };
  }
}

export function rejectedResponse(error: unknown): Response {
  if (error instanceof WebRejected) return reject(error.status, error.reason);
  throw error;
}
