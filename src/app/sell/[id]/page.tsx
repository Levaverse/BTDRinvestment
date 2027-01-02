import { notFound } from "next/navigation";
import { Denied } from "@/components/shell/denied";
import { CardTitle } from "@/components/ui/card";
import { Panel } from "@/features/console/ui/panel";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { readProposal } from "@/features/console/read";
import { SELL_NO_FLOOR, sellGuide } from "@/features/console/status-guide";
import { easternMinute } from "@/features/console/time";
import { amountText, plainNumber } from "@/features/console/ui/format";
import { CommandList } from "@/features/console/ui/command-list";
import { ApproveSellForm, NoCodeButton } from "@/features/console/ui/forms";
import { readAsOwner } from "@/features/console/web";
import { pageGuard, requireOwner } from "@/lib/auth/session";
import { Uuid } from "@/lib/contracts/common";

export const dynamic = "force-dynamic";

// 卖出确认页（plan 2.5、4.6 console:sell-confirm、console:bound）：看到档、股数、理由、价格下限、有效期；
// 输动态码点"同意卖出"写一条卖出指令（只对这一条建议有效）；"稍后""拒绝"不要动态码。
// 状态文字、有效期、给哪些按钮、下一步怎么做，全部取 status-guide.ts 的 SELL_GUIDE（审查 r5 按类别）：只显示一种状态，
// 有效期按建议和担保指令两者较早的算；已有执行结果的一直显示结果，不因到期隐藏（审查 r5 F2）。
export default async function ProposalPage({ params }: { params: Promise<{ id: string }> }) {
  const owner = await pageGuard(await requireOwner());
  if (!owner) return <Denied />;
  const { id } = await params;
  if (!Uuid.safeParse(id).success) notFound();
  const view = await readAsOwner(owner, (db, scope) => readProposal(db, scope, id));
  const p = view.proposal;
  if (!p || !view.facts) notFound();
  const g = sellGuide(view.facts, view.now);
  const canApprove = p.priceFloor !== null || view.candidateFloor !== null;
  const answer = g.actions.includes("later") || g.actions.includes("reject");
  return (
    <PageBody>
      <PageTitle>卖出建议</PageTitle>
      <Panel>
        <CardTitle>{p.source === "manual" ? "主动卖出" : "规则给出的卖出建议"}</CardTitle>
        <dl className="flex flex-col gap-1">
          <dt className="text-muted-foreground">档</dt>
          <dd className="font-mono">{p.tier}</dd>
          <dt className="text-muted-foreground">股数</dt>
          <dd>{plainNumber(p.shares)}</dd>
          <dt className="text-muted-foreground">理由</dt>
          <dd>{p.reason}</dd>
          <dt className="text-muted-foreground">价格下限</dt>
          <dd>{p.priceFloor ? amountText(p.priceFloor) : view.candidateFloor ? `${view.candidateFloor}（按现在的确认报价算，98% 向上取到分）` : "—"}</dd>
          <dt className="text-muted-foreground">{g.live ? "有效期" : "原定期限"}</dt>
          <dd>到 {easternMinute(g.validUntil)}（美东）</dd>
        </dl>
        <Muted>{g.live ? "同意后只对这一条建议有效：按上面的股数和价格下限卖出。" : ""}{g.term}</Muted>
      </Panel>
      <Panel>
        <p className="flex flex-wrap gap-x-3">
          <span className={g.alert ? "font-medium text-destructive" : "font-medium"}>{g.label}</span>
          {g.detail ? <span className={g.alert ? "text-destructive" : undefined}>{g.detail}</span> : null}
        </p>
        {g.result ? <p className={g.result.alert ? "text-destructive" : undefined}>{g.result.text}</p> : null}
        {g.next ? <Muted>{g.next}</Muted> : null}
        {g.actions.includes("approve") ? (
          canApprove ? (
            <ApproveSellForm proposalId={p.id} seenFloor={p.priceFloor === null ? view.candidateFloor ?? undefined : undefined} />
          ) : (
            <Muted>{SELL_NO_FLOOR}</Muted>
          )
        ) : null}
        {answer ? (
          <div className="flex flex-wrap gap-2">
            {g.actions.includes("later") ? <NoCodeButton kind="later" target={p.id} labelKey="sell.later" /> : null}
            {g.actions.includes("reject") ? <NoCodeButton kind="reject" target={p.id} labelKey="sell.reject" variant="ghost" /> : null}
          </div>
        ) : null}
      </Panel>
      {view.others.length > 0 ? (
        <Panel>
          <CommandList title="这条建议上的其他确认" commands={view.others} />
        </Panel>
      ) : null}
    </PageBody>
  );
}
