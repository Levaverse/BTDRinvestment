import Link from "next/link";
import { Denied } from "@/components/shell/denied";
import { CardTitle } from "@/components/ui/card";
import { Panel } from "@/features/console/ui/panel";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { readSellPage } from "@/features/console/read";
import { proposalListText } from "@/features/console/status-guide";
import { easternMinute } from "@/features/console/time";
import { CommandList } from "@/features/console/ui/command-list";
import { plainNumber } from "@/features/console/ui/format";
import { ManualSellForm } from "@/features/console/ui/forms";
import { readAsOwner } from "@/features/console/web";
import { pageGuard, requireOwner } from "@/lib/auth/session";
import { loadRules } from "@/lib/policy/rules";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 卖出页（plan 2.5、4.6）：列出卖出建议（点进去确认），以及"主动卖出"：选档、填股数、输动态码，生成一条主动卖出指令，
// 核验后由 console.commands 经 createProposal（W-21）建一条已确认的建议，再由 trading 卖出。
// 建议和主动卖出指令的状态文字取 status-guide.ts（审查 r5）：主动卖出的历史按确认有效期和订单结果显示执行结果。
export default async function SellPage() {
  const owner = await pageGuard(await requireOwner());
  if (!owner) return <Denied />;
  const data = await readAsOwner(owner, readSellPage);
  const labels = new Map<string, string>(loadRules().tiers.map((t) => [t.id, t.label]));
  const held = data.positions.filter((p) => Number(p.shares) > 0).map((p) => ({ tier: p.tier, label: labels.get(p.tier) ?? p.tier, shares: plainNumber(p.shares) }));
  return (
    <PageBody>
      <PageTitle>{text("nav.sell")}</PageTitle>
      <Panel>
        <CardTitle>卖出建议</CardTitle>
        {data.proposals.length === 0 ? <Muted>现在没有卖出建议。</Muted> : null}
        <ul className="flex flex-col gap-1">
          {data.proposals.map((p) => (
            <li key={p.id}>
              <Link href={`/sell/${p.id}`} className="underline underline-offset-4">
                {p.tier}，{plainNumber(p.shares)} 股，{p.reason}
              </Link>
              <span className="text-muted-foreground">
                {" "}
                {proposalListText(p)}，有效期到 {easternMinute(p.validUntil)}
              </span>
            </li>
          ))}
        </ul>
      </Panel>
      <Panel>
        <CardTitle>{text("manualSell.title")}</CardTitle>
        {data.positionsError ? <p className="text-destructive">成交与订单对不上，持仓读不出，不能主动卖出。</p> : null}
        {held.length === 0 && !data.positionsError ? <Muted>没有持仓，不能主动卖出。</Muted> : null}
        {held.length > 0 ? (
          <>
            {data.reference && data.referenceFloor ? (
              <Muted>
                确认时价格按后台最近取得的报价 {data.reference} 计，价格下限 {data.referenceFloor}（报价的 98%，向上取到分）。提交时报价跌到让下限低于这个数，会请你看过新的价格下限再确认。
              </Muted>
            ) : null}
            <ManualSellForm positions={held} reference={data.reference} floor={data.referenceFloor} />
          </>
        ) : null}
        <CommandList title="提交过的主动卖出" commands={data.commands} contexts={data.contexts} describe={(c) => `${String(c.payload.tier ?? "")} ${String(c.payload.shares ?? "")} 股`} />
      </Panel>
    </PageBody>
  );
}
