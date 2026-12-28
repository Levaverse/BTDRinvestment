import { deepAllowed, deepHealth, shallowHealth } from "@/lib/health";

export const dynamic = "force-dynamic";

// GET /api/health → {"status":"ok", 模式、槽位、代际、已设的共享变量名, …}
// GET /api/health?deep=1 → 只在测试预览（VERCEL_ENV=preview 且 HEALTH_DEEP_ENABLED=1）响应，其余 404。
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.searchParams.get("deep") === "1") {
    if (!deepAllowed()) return new Response(null, { status: 404 });
    const result = await deepHealth();
    return Response.json({ status: result.status }, { status: result.code, headers: { "cache-control": "no-store" } });
  }
  return Response.json(await shallowHealth(), { headers: { "cache-control": "no-store" } });
}
