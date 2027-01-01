import { followerPost } from "@/features/follow/api";
import { submitRedemption } from "@/features/follow/web";

export const dynamic = "force-dynamic";

// W-37 提交赎回签名（docs/wiring.md"契约补充·W-37"）：签名不对、过期、一次性编号用过都是 400 并写明原因；已有处理中的赎回 409；成功 201。
// 赎回行与一次性编号在同一个事务里写，拒绝时两张表都不写。身份、运行门禁、限流、正文大小的顺序见 followerPost（拒绝的正文都是 {"reason"}）。
export async function POST(request: Request): Promise<Response> {
  return followerPost(request, submitRedemption);
}
