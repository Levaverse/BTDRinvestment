import { CommandSubmission } from "@/lib/contracts/command";
import { readLimitedText } from "@/features/console/body";
import { ownerGate, submitAsOwner } from "@/features/console/web";

export const dynamic = "force-dynamic";

// W-36：提交指令（docs/wiring.md"契约补充·W-35 到 W-37"）。只收 application/json，成功 202，拒绝返回 {"reason": "..."}，拒绝时什么都不写。
// 身份按会话认（发起人），不认正文里自称的身份；先认身份再看正文，所以其他人和跟投人一律 403（console:auth）。
// 正文格式经地基的 CommandSubmission（免码的三种不许带 code，其余要 6 位数字的 code）；对象和业务条件由 src/features/console/submit.ts 判。
const NO_STORE = { "cache-control": "no-store" };
const deny = (status: number, reason: string) => Response.json({ reason }, { status, headers: NO_STORE });

export async function POST(request: Request): Promise<Response> {
  const gate = await ownerGate();
  if (!gate.ok) return deny(gate.status, gate.status === 401 ? "unauthenticated" : "forbidden");
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return deny(400, "json-only");
  // 先看大小再解析（docs/decisions/console.md C12 F7）；提交频率在写入的同一个事务里按账号限（submit.ts），紧急暂停不限。
  const raw = await readLimitedText(request);
  if (raw === null) return deny(413, "body-too-large");
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return deny(400, "bad-json");
  }
  const parsed = CommandSubmission.safeParse(body);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path[0];
    return deny(400, path === "code" ? "code-format" : path === "kind" ? "unknown-kind" : "bad-request");
  }
  const result = await submitAsOwner(gate.owner, parsed.data);
  if (!result.ok) return deny(result.status, result.reason);
  return Response.json({ commandId: result.commandId, verifyStatus: "pending" }, { status: 202, headers: NO_STORE });
}
