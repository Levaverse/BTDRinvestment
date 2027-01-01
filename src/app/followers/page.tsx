import { Denied } from "@/components/shell/denied";
import { CardTitle } from "@/components/ui/card";
import { Panel } from "@/features/console/ui/panel";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { readFollowers } from "@/features/console/read";
import { easternMinute } from "@/features/console/time";
import { CommandList } from "@/features/console/ui/command-list";
import { CLAIM_STATUS_TEXT, amountText } from "@/features/console/ui/format";
import { ActiveForms, ApproveFollowerForm, AssignTransferForm, EndFollowForm, MovedInForm, RevokeFollowerForm } from "@/features/console/ui/forms";
import { readAsOwner } from "@/features/console/web";
import { pageGuard, requireOwner } from "@/lib/auth/session";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 跟投人页（plan 2.9、4.6 第二段）：批准与撤销跟投人、指定待核实的转账归谁、标记"已转入子账户"、结束跟投。
// 都只写指令（要动态码），由 console.commands 核验、follow.commands 执行（W-10）；页面显示名单、每人本金和跟投登记。
// 名单和登记各占一个列表项；列表外面不套 section/article，每一项就是一条记录。
// 页面不显示登录邮箱（审查 r4 F2，plan 第 5 节：只用来发到账邮件）：名单和登记都用跟投人编号对上。
export default async function FollowersPage() {
  const owner = await pageGuard(await requireOwner());
  if (!owner) return <Denied />;
  const data = await readAsOwner(owner, readFollowers);
  return (
    <PageBody>
      <PageTitle>{text("nav.followers")}</PageTitle>
      <ActiveForms>
        <Panel>
          <CardTitle>批准新的跟投人</CardTitle>
          <Muted>发起人线下审核过申请之后，在这里填他的 Privy 账号。runner 核验动态码后查这个账号的签名钱包和通行密钥，通过才进入名单。</Muted>
          <ApproveFollowerForm />
        </Panel>

        <Panel>
          <CommandList
            title="提交过的跟投管理指令"
            commands={data.commands}
            describe={(c) => (c.kind === "approve-follower" ? String(c.target ?? "") : c.kind === "moved-in" ? String(c.payload.binanceTxId ?? "") : "")}
          />
        </Panel>

        <Panel>
          <CardTitle>名单</CardTitle>
          {data.followers.length === 0 ? <Muted>还没有批准过跟投人。</Muted> : null}
          <ul className="flex flex-col gap-3">
            {data.followers.map((f) => {
              return (
                <li key={f.id} className="flex flex-col gap-2 rounded-md border border-border p-3">
                  <p className="break-all">
                    签名钱包：<span className="font-mono">{f.signerAddress}</span>
                  </p>
                  <p className="break-all text-sm text-muted-foreground">
                    跟投人编号 <span className="font-mono">{f.id}</span>，Privy 账号 {f.privyUserId}，批准于 {easternMinute(f.approvedAt)}
                  </p>
                  <p>本金：{amountText(f.principal)} USDC</p>
                  {f.revocable ? <RevokeFollowerForm followerId={f.id} /> : <Muted>已经登记过跟投或已有本金，不能撤销批准。</Muted>}
                </li>
              );
            })}
          </ul>
        </Panel>

        <Panel>
          <CardTitle>跟投登记</CardTitle>
          {data.claims.length === 0 ? <Muted>没有处理中的跟投登记。</Muted> : null}
          <ul className="flex flex-col gap-3">
            {data.claims.map((c) => (
              <li key={c.id} className="flex flex-col gap-2 rounded-md border border-border p-3">
                <p>
                  {amountText(c.amount)} USDC，链 {c.chainId}，{CLAIM_STATUS_TEXT[c.status] ?? c.status}
                </p>
                <p className="break-all text-sm text-muted-foreground">
                  跟投人编号 <span className="font-mono">{c.followerId}</span>
                  {c.followerListed ? "" : "（不在名单里）"}，登记于 {easternMinute(c.registeredAt)}
                  {c.txHash ? `，交易 ${c.txHash}` : ""}
                  {c.reason ? `，原因 ${c.reason}` : ""}
                </p>
                {c.status === "pending_review" ? (
                  <AssignTransferForm
                    claimId={c.id}
                    candidates={c.candidates.map((x) => ({ txHash: x.txHash, text: `${amountText(x.amount)} USDC${x.blockTime ? `，区块时间 ${easternMinute(x.blockTime)}` : ""}` }))}
                  />
                ) : null}
                {c.status === "confirmed" ? <MovedInForm claimId={c.id} /> : null}
              </li>
            ))}
          </ul>
        </Panel>

        <Panel>
          <CardTitle>结束跟投</CardTitle>
          <Muted>对全部跟投人生效：每人各生成一条赎回，开市且条件允许时卖出他名下的股数。</Muted>
          <EndFollowForm affected={data.followers.length} />
        </Panel>
      </ActiveForms>
    </PageBody>
  );
}
