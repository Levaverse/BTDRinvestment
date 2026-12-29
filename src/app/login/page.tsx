import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { loginMode } from "@/lib/auth/session";
import { isE2eScope } from "@/lib/runtime";
import { text } from "@/lib/ui/labels";
import { mockLogin } from "./actions";
import { PrivyLogin } from "./privy-login";

export const dynamic = "force-dynamic";

// 预览与本机：Mock 登录三种身份（发起人、其他人、跟投人）；生产与 manual-test：Privy 登录（AUTH_ADAPTER=privy）。
// 选了 Mock 但 Mock 不可用（缺 MOCK_SESSION_SECRET）时只显示"登录暂不可用"，不挂 Privy 客户端。
export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const run = typeof params.run === "string" && isE2eScope(params.run) ? params.run : "";
  const followerIdentity = params.follower === "b" ? "followerB" : "follower";
  const closed = params.closed === "1";
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";
  // 只按后端选的适配器显示：选了 Mock 却不可用时不退到 Privy（a4 审计 F17）。
  const mode = loginMode();

  if (mode !== "mock") {
    return (
      <PageBody className="max-w-md">
        <PageTitle>登录</PageTitle>
        <Card>{mode === "privy" && appId ? <PrivyLogin appId={appId} label={text("login.privy")} /> : <Muted>登录暂不可用。</Muted>}</Card>
        {closed ? <p className="text-destructive">暂停注册</p> : null}
      </PageBody>
    );
  }

  return (
    <PageBody className="max-w-md">
      <PageTitle>预览登录</PageTitle>
      {closed ? <p className="text-destructive">暂停注册</p> : null}
      <Card>
        <form action={mockLogin} className="flex flex-col gap-3">
          <input type="hidden" name="run" value={run} />
          <div className="flex flex-col gap-1">
            <Label htmlFor="debugToken">{text("login.debugToken")}</Label>
            <Input id="debugToken" name="debugToken" type="password" autoComplete="off" />
          </div>
          <Button type="submit" name="identity" value="owner">
            {text("login.owner")}
          </Button>
          <Button type="submit" name="identity" value="other" variant="outline">
            {text("login.other")}
          </Button>
          <Button type="submit" name="identity" value={followerIdentity} variant="outline">
            {text("login.follower")}
          </Button>
        </form>
      </Card>
      <Muted>预览只用 Mock 登录；正式站用 Privy。</Muted>
    </PageBody>
  );
}
