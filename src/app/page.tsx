import { Denied } from "@/components/shell/denied";
import { Card, CardDescription } from "@/components/ui/card";
import { PageBody, PageTitle } from "@/components/ui/page";
import { pageGuard, requireOwner } from "@/lib/auth/session";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 首页占位：只给发起人看。状态页本体由 console 板块交付（docs/modules.json）。
export default async function HomePage() {
  const owner = await pageGuard(await requireOwner());
  if (!owner) return <Denied />;
  return (
    <PageBody>
      <PageTitle>{text("nav.home")}</PageTitle>
      <Card>
        <CardDescription>状态页由 console 板块交付。地基阶段这里只确认外壳、导航和发起人登录可用。</CardDescription>
      </Card>
    </PageBody>
  );
}
