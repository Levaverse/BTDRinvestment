export const dynamic = "force-dynamic";

// 占位路由（第五轮审查 F2，docs/wiring.md W-37）：提交赎回签名 POST /api/follow/redemptions 由 follow 板块按接线契约实现，
// 照跟投页、展示页占位页的做法（plan 3.1），地基只放这一处，让契约矩阵能把锁定用例的访问对到提供者；在那之前一律返回 501。
export async function POST(): Promise<Response> {
  return Response.json({ reason: "not-implemented" }, { status: 501, headers: { "cache-control": "no-store" } });
}
