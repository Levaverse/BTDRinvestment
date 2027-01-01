import { apiDenied, requireFollower } from "@/lib/auth/session";
import { jsonBody, NO_STORE, rejectedResponse } from "@/features/follow/api";
import { submitRedemption } from "@/features/follow/web";

export const dynamic = "force-dynamic";

// W-37 提交赎回签名（docs/wiring.md"契约补充·W-37"）：签名不对、过期、一次性编号用过都是 400 并写明原因；已有处理中的赎回 409；成功 201。
// 赎回行与一次性编号在同一个事务里写，拒绝时两张表都不写。
export async function POST(request: Request): Promise<Response> {
  const guard = await requireFollower();
  const denied = apiDenied(guard);
  if (denied || !guard.ok) return denied ?? new Response(null, { status: 403 });
  const parsed = await jsonBody(request);
  if (!parsed.ok) return parsed.response;
  try {
    return Response.json(await submitRedemption(guard.value, parsed.body), { status: 201, headers: NO_STORE });
  } catch (error) {
    return rejectedResponse(error);
  }
}
