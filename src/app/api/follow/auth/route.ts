import { followerPost } from "@/features/follow/api";
import { startActionAuth } from "@/features/follow/web";

export const dynamic = "force-dynamic";

// 本次操作认证的发挑战入口（plan 1.2；docs/wiring.md"本次操作认证"）：正文 {action: "follow-claim" | "follow-redeem", method: "passkey" | "totp", relyingParty?}。
// 身份、运行门禁、限流、正文大小同 W-35（followerPost）；成功 201 返回挑战（Mock 下带 mockProof），没开通强认证 403，核验不了 503。
export async function POST(request: Request): Promise<Response> {
  return followerPost(request, (f, body) => startActionAuth(f, body));
}
