import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { mockLoginAvailable } from "@/lib/auth/session";
import { isE2eScope } from "@/lib/runtime";
import { text } from "@/lib/ui/labels";
import { mockLogin } from "./actions";
import { PrivyLogin } from "./privy-login";

export const dynamic = "force-dynamic";

// 预览与本机：Mock 登录三种身份（发起人、其他人、跟投人）；生产与 manual-test：Privy 登录（AUTH_ADAPTER=privy）。
export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const run = typeof params.run === "string" && isE2eScope(params.run) ? params.run : "";
  const followerIdentity = params.follower === "b" ? "followerB" : "follower";
  const closed = params.closed === "1";
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";

  if (!mockLoginAvailable()) {
    return (
      <PageBody className="max-w-md">
        <PageTitle>登录</PageTitle>
        <Card>{appId ? <PrivyLogin appId={appId} label={text("login.privy")} /> : <Muted>登录暂不可用。</Muted>}</Card>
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
