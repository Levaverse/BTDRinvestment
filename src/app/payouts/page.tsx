import { Denied } from "@/components/shell/denied";
import { CardTitle } from "@/components/ui/card";
import { Panel } from "@/features/console/ui/panel";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { readPayouts, type PayoutsData } from "@/features/console/read";
import { payoutBoard, type PayoutGroup, type PayoutGuide } from "@/features/console/status-guide";
import { easternMinute } from "@/features/console/time";
import { CommandList } from "@/features/console/ui/command-list";
import { amountText } from "@/features/console/ui/format";
import { MarkPaidForm, ReaddressForm, SettleForm } from "@/features/console/ui/forms";
import { readAsOwner } from "@/features/console/web";
import { pageGuard, requireOwner } from "@/lib/auth/session";
import type { Payout } from "@/lib/contracts/payout";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 付款单页（plan 2.9"算账与付款"、4.6 console:payout-mark、console:payout-readdress）。付款单由 follow 生成（W-29），这里只读和写指令。
// 每张付款单的状态文字、放在哪一栏、地址怎么标、给哪个表单、下一步怎么做，全部取 status-guide.ts 的 PAYOUT_GUIDE（审查 r5 按类别）：
// 只有"待付款单"一栏的单给转账步骤；冻结、核对中的单单列一栏，明确不要付款（审查 r5 F1）。每张付款单一个列表项，列表外面不套 section/article。
function PayoutItem({ p, g, priors, data }: { p: Payout; g: PayoutGuide; priors: Payout[]; data: PayoutsData }) {
  return (
    <li className="flex flex-col gap-2 rounded-md border border-border p-3">
      <p>
        应付 <span className="font-medium">{amountText(p.amount)}</span> USDC
        <span className={g.alert ? "font-medium text-destructive" : "font-medium"}>{g.label}</span>
        {g.detail ? <span className="text-muted-foreground">（{g.detail}）</span> : null}
      </p>
      <dl className="flex flex-col gap-1 text-sm">
        <dt className="text-muted-foreground">{g.addressLabel}</dt>
        <dd className="break-all font-mono">{p.payoutAddress}</dd>
        <dt className="text-muted-foreground">链</dt>
        <dd>{p.chainId}</dd>
        <dt className="text-muted-foreground">USDC 合约</dt>
        <dd className="break-all font-mono">{p.usdcContract}</dd>
        <dt className="text-muted-foreground">版本</dt>
        <dd>
          第 {p.version} 版{p.kind === "refund" ? "，退款" : p.kind === "topup" ? "，补付" : ""}，生成于 {easternMinute(p.createdAt)}
        </dd>
        {p.txHash ? (
          <>
            <dt className="text-muted-foreground">{g.txLabel}</dt>
            <dd className="break-all font-mono">{p.txHash}</dd>
          </>
        ) : null}
      </dl>
      {priors.length > 0 ? (
        <div className="flex flex-col gap-1 text-sm">
          <p className="font-medium">付款前核对这些旧版本的到账和退款（不要再按原单或旧版本付款）</p>
          {priors.map((old) => (
            <p key={old.id} className="break-all">
              第 {old.version} 版{old.status === "void" ? "（已作废）" : "（原单）"}：链 {old.chainId}，地址 <span className="font-mono">{old.payoutAddress}</span>
            </p>
          ))}
          <p className="break-all">
            核对清楚、确认仍然欠款后，才按当前这张单付款：链 {p.chainId}，地址 <span className="font-mono">{p.payoutAddress}</span>，付 {amountText(p.amount)} USDC；没查清之前暂停转账。
          </p>
        </div>
      ) : null}
      {g.next ? <Muted className="break-all">{g.next}</Muted> : null}
      {g.actions.includes("mark-paid") ? <MarkPaidForm payoutId={p.id} chainId={p.chainId} occupied={data.occupied} /> : null}
      {g.actions.includes("readdress") ? <ReaddressForm payoutId={p.id} /> : null}
      {g.actions.includes("settle") ? <SettleForm payoutId={p.id} /> : null}
    </li>
  );
}

const GROUPS: ReadonlyArray<{ group: PayoutGroup; title: string; intro: string | null; empty: string }> = [
  { group: "pay", title: "待付款单", intro: "只有这一栏的单可以付款，每张单下面写着下一步。", empty: "没有待付的付款单。" },
  { group: "hold", title: "冻结或核对中（现在不要付款）", intro: "这一栏的单现在不要转账：冻结的先核实跟投人身份、登记新收款地址，核对中的等结果。", empty: "没有冻结或核对中的付款单。" },
  { group: "history", title: "历史", intro: null, empty: "还没有付款历史。" },
];

/** 指令历史只列最近这些条；各张单的状态按全部记录推断。 */
const HISTORY_LIMIT = 30;

export default async function PayoutsPage() {
  const owner = await pageGuard(await requireOwner());
  if (!owner) return <Denied />;
  // 付款单、提交过的指令、在途指令是同一份（read.ts#readPayouts）；每张单只按状态表归到一栏（审查 r3 F1、r5 F1）。
  const data = await readAsOwner(owner, readPayouts);
  const items = payoutBoard(data.payouts, data.commands, data.inFlight).map(({ payout, guide, priors }) => ({ p: payout, g: guide, priors }));
  return (
    <PageBody>
      <PageTitle>{text("nav.payouts")}</PageTitle>
      {GROUPS.map(({ group, title, intro, empty }) => {
        const list = items.filter((x) => x.g.group === group);
        return (
          <Panel key={group}>
            <CardTitle>{title}</CardTitle>
            {intro && list.length > 0 ? <Muted>{intro}</Muted> : null}
            {list.length === 0 ? <Muted>{empty}</Muted> : null}
            <ul className="flex flex-col gap-3">
              {list.map(({ p, g, priors }) => (
                <PayoutItem key={p.id} p={p} g={g} priors={priors} data={data} />
              ))}
            </ul>
          </Panel>
        );
      })}
      <Panel>
        <CommandList
          title="提交过的付款指令"
          commands={data.commands.slice(0, HISTORY_LIMIT)}
          describe={(c) => (typeof c.payload.txHash === "string" ? `提交的交易编号 ${c.payload.txHash}` : typeof c.payload.newAddress === "string" ? `新收款地址 ${c.payload.newAddress}` : "")}
        />
      </Panel>
    </PageBody>
  );
}
