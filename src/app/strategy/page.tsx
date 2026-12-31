import { Card, CardDescription, CardTitle } from "@/components/ui/card";
import { PageBody, PageTitle } from "@/components/ui/page";
import { pageGuard, requireVisitor } from "@/lib/auth/session";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 展示页占位：任何登录的人都能看，之后归 follow 板块。按三种身份显示不同的占位内容；不显示金额、股数和地址。
export default async function StrategyPage() {
  const visitor = await pageGuard(await requireVisitor());
  if (!visitor) return null;
  const who = visitor.role === "owner" ? "发起人" : visitor.role === "follower" ? "跟投人" : "访客";
  return (
    <PageBody>
      <PageTitle>{text("nav.strategy")}</PageTitle>
      <Card>
        <CardTitle>{text("strategy.about")}</CardTitle>
        <CardDescription>展示页由 follow 板块交付。当前身份：{who}。</CardDescription>
      </Card>
    </PageBody>
  );
}
