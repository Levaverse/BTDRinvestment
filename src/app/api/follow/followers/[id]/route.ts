import { apiDenied, readFollowerProjection, requireFollower } from "@/lib/auth/session";
import { NO_STORE } from "@/features/follow/api";

export const dynamic = "force-dynamic";

// 读某位跟投人：跟投人只能读自己（读别人 403，不带对方的任何字段）；发起人看跟投人名单走控制台的跟投人页。
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const guard = await requireFollower();
  const denied = apiDenied(guard);
  if (denied || !guard.ok) return denied ?? new Response(null, { status: 403 });
  const { id } = await params;
  if (id !== guard.value.follower.id) return Response.json({ error: "forbidden" }, { status: 403, headers: NO_STORE });
  return Response.json(await readFollowerProjection(guard.value), { headers: NO_STORE });
}
