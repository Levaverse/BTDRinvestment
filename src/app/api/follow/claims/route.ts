import { apiDenied, requireFollower } from "@/lib/auth/session";
import { jsonBody, NO_STORE, rejectedResponse } from "@/features/follow/api";
import { submitClaim } from "@/features/follow/web";

export const dynamic = "force-dynamic";

// W-35 跟投登记（docs/wiring.md"契约补充·W-35"）：没登录 401、不在批准名单 403、格式不对 400、开关关闭或锁定不是开放或这条链不开放 409；成功 201。
export async function POST(request: Request): Promise<Response> {
  const guard = await requireFollower();
  const denied = apiDenied(guard);
  if (denied || !guard.ok) return denied ?? new Response(null, { status: 403 });
  const parsed = await jsonBody(request);
  if (!parsed.ok) return parsed.response;
  try {
    return Response.json(await submitClaim(guard.value, parsed.body), { status: 201, headers: NO_STORE });
  } catch (error) {
    return rejectedResponse(error);
  }
}
