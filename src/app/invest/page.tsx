import Image from "next/image";
import QRCode from "qrcode";
import { Card, CardDescription, CardTitle } from "@/components/ui/card";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { loginMode, pageGuard, readFollowerProjection, requireVisitor } from "@/lib/auth/session";
import { text } from "@/lib/ui/labels";
import { ClaimForm, RedeemPanel } from "@/features/follow/ui/invest-forms";
import { investView, type ClaimView } from "@/features/follow/web";

export const dynamic = "force-dynamic";

// 跟投页（plan 2.9、4.8）：批准名单里的跟投人看自己的本金、份额、名下股数和估算；开关打开、锁定开放时看收款地址并登记；随时可以赎回。
// 没批准的人只看到申请说明；页面上只出现本人自己的数（读数经 src/lib/auth/session.ts 绑定的身份）。
export default async function InvestPage() {
  const visitor = await pageGuard(await requireVisitor());
  if (!visitor) return null;
  if (visitor.role !== "follower" || !visitor.follower) {
    return (
      <PageBody>
        <PageTitle>{text("nav.invest")}</PageTitle>
        <Card>
          <div className="flex flex-col gap-2">
            <CardTitle>{text("invest.apply")}</CardTitle>
            <CardDescription>
              {visitor.role === "owner" ? "发起人请在跟投人页管理批准名单。" : "写邮件给发起人申请，发起人核对后把你加进批准名单，才能看到收款地址并跟投。"}
            </CardDescription>
          </div>
        </Card>
      </PageBody>
    );
  }
  const f = { ...visitor, follower: visitor.follower };
  const projection = await readFollowerProjection(f);
  const view = await investView(f, projection);
  const qr = view.receive ? await QRCode.toDataURL(view.receive.address, { margin: 1, width: 192 }) : null;

  return (
    <PageBody>
      <PageTitle>{text("nav.invest")}</PageTitle>

      <Card>
        <div className="flex flex-col gap-3">
          <CardTitle>{text("invest.principal")}</CardTitle>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">本金（USDC）</dt>
              <dd className="font-mono">{view.principal}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">份额</dt>
              <dd className="font-mono">{view.share ?? "锁定后计算"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">名下股数</dt>
              <dd className="font-mono">{view.shares}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">估算价值（USDC）</dt>
              <dd className="font-mono">{view.estimate ?? "暂无收盘价"}</dd>
            </div>
          </dl>
          <Muted>{text("invest.estimate")}</Muted>
        </div>
      </Card>

      {view.receive ? (
        <Card>
          <div className="flex flex-col gap-3">
            <CardTitle>{text("invest.receiveAddress")}</CardTitle>
            <p className="break-all font-mono text-sm">{view.receive.address}</p>
            {qr ? (
              <Image src={qr} alt={text("invest.qr")} width={192} height={192} unoptimized />
            ) : null}
            <Muted>只转原生 USDC，只用下面列出的链；转账后在这里登记到账金额和赎回收款地址。</Muted>
            <ClaimForm chains={view.receive.chains.map((c) => ({ chainId: c.chainId, name: c.name }))} />
          </div>
        </Card>
      ) : null}

      {view.claims.length > 0 ? (
        <Card>
          <div className="flex flex-col gap-3">
            <CardTitle>跟投登记</CardTitle>
            <ul className="flex flex-col gap-3">
              {view.claims.map((c) => (
                <ClaimItem key={c.id} claim={c} />
              ))}
            </ul>
          </div>
        </Card>
      ) : null}

      {view.canRedeem ? (
        <Card>
          <div className="flex flex-col gap-3">
            <CardTitle>赎回</CardTitle>
            <RedeemPanel privyAppId={loginMode() === "privy" ? (process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? null) : null} />
          </div>
        </Card>
      ) : null}
    </PageBody>
  );
}

function ClaimItem({ claim }: { claim: ClaimView }) {
  const status =
    claim.status === "searching" ? text("invest.claimSearching")
    : claim.status === "seen" ? text("invest.claimSeen")
    : claim.status === "pending_review" ? text("invest.claimPending")
    : claim.status === "refunded" ? "已退款"
    : text("invest.claimConfirmed");
  return (
    <li className="flex flex-col gap-1 border-b border-border pb-3 last:border-b-0 last:pb-0">
      <p className="text-sm text-muted-foreground">
        {claim.chainName} · <span className="font-mono">{claim.amount}</span> USDC
      </p>
      <p className="font-medium">{status}</p>
      {claim.status === "pending_review" ? <p className="text-sm">{text("invest.manualCheck")}</p> : null}
      {claim.eta ? (
        <div className="flex flex-col gap-1">
          <h3 className="font-heading text-sm font-semibold">{text("invest.eta")}</h3>
          <p className="text-sm">{claim.eta}</p>
          <p className="text-sm text-muted-foreground">{text("invest.mailNotice")}</p>
        </div>
      ) : null}
    </li>
  );
}
