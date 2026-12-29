import { bindViewer } from "@/lib/auth/session";
import { sameSecret } from "@/lib/auth/cookie";
import { withWorkerTransaction } from "@/lib/db/admin";
import { revision } from "@/lib/runtime";

export const dynamic = "force-dynamic";

// 最小真实链路端点（附录 B.2）：只在 VERCEL_ENV=preview 且 REAL_CHAIN_ENABLED=1 时响应，否则 404；
// 请求头 x-real-chain-token 必须等于 REAL_CHAIN_TOKEN，否则 401。lookup 直接查 real_chain_records 与 job_runs，不是写死的返回；
// 不返回连接串、表名和错误原文。本项目只做 external（SEC EDGAR）与 failure，callback、upload、topology 不适用（plan"最小真实链路"）。
const ID = /^[A-Za-z0-9._:-]{1,80}$/;
const KINDS = new Set(["callback", "upload", "failure", "external"]);

export async function GET(request: Request): Promise<Response> {
  if (process.env.VERCEL_ENV !== "preview" || process.env.REAL_CHAIN_ENABLED !== "1") return new Response(null, { status: 404 });
  if (!sameSecret(request.headers.get("x-real-chain-token"), process.env.REAL_CHAIN_TOKEN)) return new Response(null, { status: 401 });
  const url = new URL(request.url);
  const op = url.searchParams.get("op");
  if (op === "revision") return Response.json({ revision: revision() });
  if (op === "echo") {
    const host = request.headers.get("host") ?? "";
    const forwarded = request.headers.get("x-forwarded-host");
    const trusted = forwarded === null || forwarded === host;
    return Response.json({ host, origin: `https://${host}`, trusted, callbackOrigin: null, cookieDomain: null });
  }
  if (op === "lookup") {
    const kind = url.searchParams.get("kind") ?? "";
    const id = url.searchParams.get("id") ?? "";
    if (!KINDS.has(kind) || !ID.test(id)) return Response.json({ error: "bad-request" }, { status: 400 });
    const result = await withWorkerTransaction(
      async (db) => {
        const rows = (await db.query<{ status: string; reason: string | null; bytes: number | null; scope: string }>(
          "select status, reason, bytes, scope from real_chain_records where scope like 'e2e-%' and run_id = $1 and kind = $2 order by created_at desc",
          [id, kind],
        )).rows;
        const first = rows[0];
        if (!first) return { found: false, count: 0, status: null, reason: null, bytes: null };
        const jobs = (await db.query<{ n: string }>("select count(*)::text as n from job_runs where scope = $1", [first.scope])).rows[0];
        // count 是这个运行编号、这一类的业务记录条数（附录 B.2），不是上游返回了多少条。
        return { found: true, count: rows.length, status: first.status, reason: first.reason, bytes: first.bytes, jobs: Number(jobs?.n ?? "0") };
      },
      { readOnly: true, prepare: (db) => bindViewer(db, { kind: "system" }) },
    );
    return Response.json(result);
  }
  return Response.json({ error: "bad-request" }, { status: 400 });
}
