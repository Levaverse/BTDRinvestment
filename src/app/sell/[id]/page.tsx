import { notFound } from "next/navigation";
import { Denied } from "@/components/shell/denied";
import { CardTitle } from "@/components/ui/card";
import { Panel } from "@/features/console/ui/panel";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { readProposal } from "@/features/console/read";
import { easternMinute } from "@/features/console/time";
import { CommandStatus } from "@/features/console/ui/command-list";
import { amountText, plainNumber } from "@/features/console/ui/format";
import { ApproveSellForm, NoCodeButton } from "@/features/console/ui/forms";
import { isInFlight } from "@/features/console/tx-use";
import { readAsOwner } from "@/features/console/web";
import { pageGuard, requireOwner } from "@/lib/auth/session";
import { Uuid } from "@/lib/contracts/common";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 卖出确认页（plan 2.5、4.6 console:sell-confirm、console:bound）：看到档、股数、理由、价格下限、有效期；
// 输动态码点"同意卖出"写一条卖出指令（只对这一条建议有效）；"稍后""拒绝"不要动态码。过期或已用的显示"已失效"，没有确认按钮。
export default async function ProposalPage({ params }: { params: Promise<{ id: string }> }) {
  const owner = await pageGuard(await requireOwner());
  if (!owner) return <Denied />;
  const { id } = await params;
  if (!Uuid.safeParse(id).success) notFound();
  const view = await readAsOwner(owner, (db, scope) => readProposal(db, scope, id));
  const p = view.proposal;
  if (!p) notFound();
  const latestSell = view.commands.find((c) => c.kind === "sell") ?? null;
  // 还没处理完的确认（待核验，或已核验、等后台落实到建议上）：不再给确认按钮（审查 r3 按类别：指令待后台处理时如实说明）。过了有效期的不算。
  const waiting = latestSell !== null && !view.sellLapsed && isInFlight(latestSell);
  const confirmed = p.status === "confirmed";
  const pendingOther = view.commands.find((c) => (c.kind === "later" || c.kind === "reject") && c.execStatus === "pending" && c.verifyStatus !== "failed") ?? null;
  const canAct = !view.invalid && !confirmed && !waiting && (p.status === "open" || p.status === "later");
  const canApprove = p.priceFloor !== null || view.candidateFloor !== null;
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
          <dt className="text-muted-foreground">有效期</dt>
          <dd>到 {easternMinute(view.validUntil ?? p.validUntil)}（美东）</dd>
        </dl>
        <Muted>同意后只对这一条建议有效：按上面的股数和价格下限卖出，确认到提交之后的下一个常规时段结束为止。</Muted>
      </Panel>
      <Panel>
        {view.invalid ? <p className="font-medium">{text("sell.invalid")}</p> : null}
        {/* 确认已过有效期的不再显示"已核验"：建议也失效的上面已写"已失效"，建议还开着的可以重新确认。 */}
        {latestSell && !view.sellLapsed ? (
          <p className="flex flex-wrap gap-x-3">
            <CommandStatus command={latestSell} />
          </p>
        ) : null}
        {!view.invalid && view.sellLapsed ? <Muted>上一次确认过了有效期，已失效，没有卖出；要卖请重新确认。</Muted> : null}
        {pendingOther ? <Muted>已提交「{pendingOther.kind === "later" ? text("sell.later") : text("sell.reject")}」，等后台处理。</Muted> : null}
        {canAct ? (
          <>
            {canApprove ? (
              <ApproveSellForm proposalId={p.id} seenFloor={p.priceFloor === null ? view.candidateFloor ?? undefined : undefined} />
            ) : (
              <Muted>这条建议还没有价格下限，后台也没有两分钟内的确认报价，暂时不能确认，请稍后再打开。</Muted>
            )}
            {!pendingOther ? (
              <div className="flex flex-wrap gap-2">
                <NoCodeButton kind="later" target={p.id} labelKey="sell.later" />
                <NoCodeButton kind="reject" target={p.id} labelKey="sell.reject" variant="ghost" />
              </div>
            ) : null}
          </>
        ) : null}
      </Panel>
    </PageBody>
  );
}
