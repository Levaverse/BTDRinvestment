import { z } from "zod";
import { MOCK_USERS, SESSION_COOKIE, SESSION_TTL_SECONDS } from "@/lib/auth/identities";
import { admitAccount, mockLoginAvailable, mockSessionValue, RunClosedError } from "@/lib/auth/session";
import { debugAllowed, notFound } from "@/lib/debug/guard";
import { CleanupInterrupted, cleanupRun, databaseIdentity, DebugRequestError, ensureRegistered, liveCounts, readBack, registerRun } from "@/lib/debug/run";
import { runScenarioRequest } from "@/lib/debug/restart-isolation";
import { ScenarioError } from "@/lib/debug/scenario";
import { DatabaseUnavailableError } from "@/lib/db/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// 调试接口（plan 3.1、W-01、S-01 到 S-03）：请求头 x-debug-token 必须等于 DEBUG_TOKEN，生产一律 404。
//   POST {action:"register", scope}                         登记一个运行（只收 e2e- 开头的范围）
//   POST {action:"run", scope, scenario, variant?, step?, attempt?, data?}  用指定场景（可点名变体）和时钟触发 runCycle；restart: true 的步骤在新的工作线程里跑（restart-isolation.ts）
//   POST {action:"session", scope, identity, debug?}         给自动测试写 Mock 登录的签名 Cookie（与预览登录页同一种）
//   GET  ?scope=…[&table=…]                                 按运行编号读回契约数据（给了 table 只读那一张表，形状不变）
//   GET  ?op=identity | ?op=live-counts                     开跑前的预检、run-scope-denied 用的计数
//   DELETE ?scope=…[&failAfter=n]                           按登记的编号清理，可重复、可续清
const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("register"), scope: z.string() }),
  z.object({ action: z.literal("run"), scope: z.string(), scenario: z.string(), variant: z.string().optional(), step: z.string().optional(), attempt: z.number().int().positive().optional(), data: z.record(z.string(), z.unknown()).optional() }),
  z.object({ action: z.literal("session"), scope: z.string(), identity: z.enum(["owner", "follower", "followerB", "other"]), debug: z.boolean().optional() }),
]);

// 诊断只回安全简因（plan 3.1）：未预期的异常只回固定的类别，不回异常原文（原文里可能有动态码、口令等短串，a4 审计 F16）。
function fail(error: unknown): Response {
  if (error instanceof DebugRequestError) return Response.json({ error: error.message }, { status: error.status });
  if (error instanceof ScenarioError) return Response.json({ error: error.message }, { status: 400 });
  if (error instanceof RunClosedError) return Response.json({ error: "run-not-active" }, { status: 409 });
  if (error instanceof CleanupInterrupted) return Response.json({ error: "cleanup-interrupted", done: error.done }, { status: 500 });
  if (error instanceof DatabaseUnavailableError) return Response.json({ error: "internal", reason: `database-${error.kind}` }, { status: 500 });
  return Response.json({ error: "internal" }, { status: 500 });
}

export async function POST(request: Request): Promise<Response> {
  if (!debugAllowed(request)) return notFound();
  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await request.json());
  } catch {
    return Response.json({ error: "bad-request" }, { status: 400 });
  }
  try {
    if (body.action === "register") return Response.json(await registerRun(body.scope), { status: 201 });
    if (body.action === "run") return Response.json(await runScenarioRequest(body));
    const scope = await ensureRegistered(body.scope);
    if (!mockLoginAvailable()) return notFound();
    const userId = MOCK_USERS[body.identity];
    if (!(await admitAccount(scope, userId))) return Response.json({ error: "registration-closed" }, { status: 423 });
    const value = mockSessionValue(userId, scope, body.debug === true);
    const secure = process.env.VERCEL_ENV === "preview" ? "; Secure" : "";
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json", "set-cookie": `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${secure}` },
    });
  } catch (error) {
    return fail(error);
  }
}

export async function GET(request: Request): Promise<Response> {
  if (!debugAllowed(request)) return notFound();
  const url = new URL(request.url);
  try {
    if (url.searchParams.get("op") === "identity") return Response.json(await databaseIdentity());
    if (url.searchParams.get("op") === "live-counts") return Response.json(await liveCounts());
    return Response.json(await readBack(url.searchParams.get("scope"), { table: url.searchParams.get("table") }));
  } catch (error) {
    return fail(error);
  }
}

export async function DELETE(request: Request): Promise<Response> {
  if (!debugAllowed(request)) return notFound();
  const url = new URL(request.url);
  const failAfter = url.searchParams.get("failAfter");
  try {
    return Response.json(await cleanupRun(url.searchParams.get("scope"), { failAfter: failAfter === null ? undefined : Number(failAfter) }));
  } catch (error) {
    return fail(error);
  }
}
