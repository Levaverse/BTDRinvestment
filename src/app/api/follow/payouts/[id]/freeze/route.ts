import { followerPost } from "@/features/follow/api";
import { requestPayoutFreeze } from "@/features/follow/web";

export const dynamic = "force-dynamic";

// 冻结本人的待付单（plan 2.9"例外"）：正文 {"version": <看到的版本>}。身份、运行门禁、限流、正文大小同 W-35（followerPost）；
// 别人的单或没有这张单 403、版本或状态变了 409 payout-changed；成功 201，由 follow.payouts 下一轮执行冻结。
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params;
  return followerPost(request, (f, body) => requestPayoutFreeze(f, id, body));
}
