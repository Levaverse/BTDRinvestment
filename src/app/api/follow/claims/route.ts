import { followerPost } from "@/features/follow/api";
import { submitClaim } from "@/features/follow/web";

export const dynamic = "force-dynamic";

// W-35 跟投登记（docs/wiring.md"契约补充·W-35"）：没登录 401、不在批准名单 403、已清理的范围 409 run-not-active（先于解析正文）、
// 按会话限流 429、正文过大 413、格式不对 400、开关关闭或锁定不是开放或这条链不开放 409、未完成的登记太多 409；成功 201。拒绝的正文都是 {"reason"}。
export async function POST(request: Request): Promise<Response> {
  return followerPost(request, submitClaim);
}
