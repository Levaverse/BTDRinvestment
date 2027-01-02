import { apiDenied, readFollowerProjection, requireFollower } from "@/lib/auth/session";
import { NO_STORE } from "@/features/follow/api";

export const dynamic = "force-dynamic";

// 读自己的数据：只给会话绑定的跟投人本人（没登录 401，不在批准名单 403）。
export async function GET(): Promise<Response> {
  const guard = await requireFollower();
  const denied = apiDenied(guard);
  if (denied || !guard.ok) return denied ?? new Response(null, { status: 403 });
  return Response.json(await readFollowerProjection(guard.value), { headers: NO_STORE });
}
