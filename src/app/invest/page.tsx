import { Card, CardDescription } from "@/components/ui/card";
import { PageBody, PageTitle } from "@/components/ui/page";
import { pageGuard, requireVisitor } from "@/lib/auth/session";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 跟投页占位：之后归 follow 板块。批准名单里的跟投人、发起人和其他人各看到不同的占位内容。
export default async function InvestPage() {
  const visitor = await pageGuard(await requireVisitor());
  if (!visitor) return null;
  return (
    <PageBody>
      <PageTitle>{text("nav.invest")}</PageTitle>
      <Card>
        {visitor.role === "follower" ? (
          <CardDescription>跟投页由 follow 板块交付。你已在批准名单里。</CardDescription>
        ) : visitor.role === "owner" ? (
          <CardDescription>跟投页由 follow 板块交付。发起人请到跟投人页管理名单。</CardDescription>
        ) : (
          <CardDescription>{text("invest.apply")}：写邮件给发起人申请，审核通过后才能跟投。</CardDescription>
        )}
      </Card>
    </PageBody>
  );
}
