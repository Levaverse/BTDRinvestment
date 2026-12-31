import { bindViewer } from "@/lib/auth/session";
import { sameSecret } from "@/lib/auth/cookie";
import { withWorkerTransaction } from "@/lib/db/admin";
import { realChainLookup } from "@/lib/debug/real-chain";
import { revision } from "@/lib/runtime";

export const dynamic = "force-dynamic";

// 最小真实链路端点（附录 B.2）：只在 VERCEL_ENV=preview 且 REAL_CHAIN_ENABLED=1 时响应，否则 404；
// 请求头 x-real-chain-token 必须等于 REAL_CHAIN_TOKEN，否则 401。lookup 直接查 real_chain_records 与 job_runs（按运行编号推出的范围、只认真实往返），不是写死的返回；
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
    // 范围由运行编号推出、只认真实往返的记录（src/lib/debug/real-chain.ts#realChainLookup，a4 审计 F14）。
    const result = await withWorkerTransaction((db) => realChainLookup(db, id, kind), { readOnly: true, prepare: (db) => bindViewer(db, { kind: "system" }) });
    return Response.json(result);
  }
  return Response.json({ error: "bad-request" }, { status: 400 });
}
