import { CommandSubmission } from "@/lib/contracts/command";
import { readLimitedText } from "@/features/console/body";
import type { Rejection, SubmitInput } from "@/features/console/submit";
import { ownerGate, submitAsOwner } from "@/features/console/web";

export const dynamic = "force-dynamic";

// W-36：提交指令（docs/wiring.md"契约补充·W-35 到 W-37"）。只收 application/json，成功 202，拒绝返回 {"reason": "..."}，拒绝时什么都不写。
// 身份按会话认（发起人），不认正文里自称的身份；先认身份再看正文，所以其他人和跟投人一律 403（console:auth）。
// 次序：身份（401、403）、运行门禁（409 run-not-active）、正文大小与格式（413、400）、业务条件（409、429）。
// 正文格式经地基的 CommandSubmission（免码的三种不许带 code，其余要 6 位数字的 code）；对象和业务条件由 src/features/console/submit.ts 判。
const NO_STORE = { "cache-control": "no-store" };
const deny = (status: number, reason: string) => Response.json({ reason }, { status, headers: NO_STORE });

/** 正文 → 指令输入；raw 为 null 表示超过大小上限（docs/decisions/console.md C12 F7）。提交频率在写入时按账号限（submit.ts）。 */
function parseBody(isJson: boolean, raw: string | null): SubmitInput | Rejection {
  const bad = (reason: string, status: Rejection["status"] = 400): Rejection => ({ ok: false, status, reason });
  if (!isJson) return bad("json-only");
  if (raw === null) return bad("body-too-large", 413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return bad("bad-json");
  }
  const parsed = CommandSubmission.safeParse(body);
  if (parsed.success) return parsed.data;
  const path = parsed.error.issues[0]?.path[0];
  return bad(path === "code" ? "code-format" : path === "kind" ? "unknown-kind" : "bad-request");
}

export async function POST(request: Request): Promise<Response> {
  const gate = await ownerGate();
  if (!gate.ok) return deny(gate.status, gate.status === 401 ? "unauthenticated" : "forbidden");
  const isJson = (request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json");
  const raw = isJson ? await readLimitedText(request) : null;
  const result = await submitAsOwner(gate.owner, () => parseBody(isJson, raw));
  if (!result.ok) return deny(result.status, result.reason);
  return Response.json({ commandId: result.commandId, verifyStatus: "pending" }, { status: 202, headers: NO_STORE });
}
