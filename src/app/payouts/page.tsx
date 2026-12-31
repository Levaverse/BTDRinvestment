import { Denied } from "@/components/shell/denied";
import { CardTitle } from "@/components/ui/card";
import { Panel } from "@/features/console/ui/panel";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { readPayouts } from "@/features/console/read";
import { easternMinute } from "@/features/console/time";
import { CommandList } from "@/features/console/ui/command-list";
import { usd2 } from "@/features/console/ui/format";
import { MarkPaidForm, ReaddressForm, SettleForm } from "@/features/console/ui/forms";
import { readAsOwner } from "@/features/console/web";
import { pageGuard, requireOwner } from "@/lib/auth/session";
import type { Command } from "@/lib/contracts/command";
import type { Payout } from "@/lib/contracts/payout";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 付款单页（plan 2.9"算账与付款"、4.6 console:payout-mark、console:payout-readdress）。付款单由 follow 生成（W-29），这里只读和写指令：
// 待付的填交易编号、输动态码"提交付款凭证"；冻结的"登记新收款地址"；多付的"人工结清"。都要动态码，由 runner 核验后 follow 执行。
// 已经出现在付款历史里的交易编号，页面直接拒绝，不写指令。每张付款单一个列表项，列表外面不套 section/article。
const MISMATCH_TEXT: Record<string, string> = {
  short: "少付，已按差额生成补付单",
  "wrong-address": "收款地址不对",
  "wrong-chain": "链不对",
  "wrong-token": "币种不对",
  "before-sheet": "转账早于付款单生成",
  unreadable: "金额或时间读不出",
};

function statusOf(p: Payout, proofPending: boolean) {
  if (p.status === "paid") return <span className="font-medium">{text("payouts.paid")}</span>;
  if (p.status === "mismatch") return <span className="font-medium text-destructive">{text("payouts.mismatch")}</span>;
  if (p.status === "overpaid") return <span className="font-medium">{text("payouts.overpaid")}</span>;
  if (p.status === "awaiting_chain" || proofPending) return <span className="font-medium">{text("payouts.waitingChain")}</span>;
  const other: Record<string, string> = { pending: "待付", frozen: "冻结（等发起人核实跟投人身份后登记新地址）", void: "已作废", settled: "已人工结清" };
  return <span className="font-medium">{other[p.status] ?? p.status}</span>;
}

/** 这张付款单有没有一条还没被拒的付款凭证在等核对。 */
function proofWaiting(commands: Command[], payoutId: string): boolean {
  return commands.some((c) => c.kind === "payout-proof" && c.target === payoutId && (c.verifyStatus === "pending" || (c.verifyStatus === "verified" && c.execStatus === "pending")));
}

function PayoutItem({ p, commands, usedTx, actions }: { p: Payout; commands: Command[]; usedTx: string[]; actions: boolean }) {
  const waiting = proofWaiting(commands, p.id);
  const pendingOf = (kind: Command["kind"]) => commands.some((c) => c.kind === kind && c.target === p.id && c.verifyStatus === "pending");
  return (
    <li className="flex flex-col gap-2 rounded-md border border-border p-3">
      <p>
        应付 <span className="font-medium">{usd2(p.amount)}</span> USDC　{statusOf(p, waiting)}
        {p.mismatchReason ? <span className="text-muted-foreground">（{MISMATCH_TEXT[p.mismatchReason] ?? p.mismatchReason}）</span> : null}
      </p>
      <dl className="flex flex-col gap-1 text-sm">
        <dt className="text-muted-foreground">收款地址</dt>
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
            <dt className="text-muted-foreground">交易编号</dt>
            <dd className="break-all font-mono">{p.txHash}</dd>
          </>
        ) : null}
        {p.voidReason ? (
          <>
            <dt className="text-muted-foreground">作废原因</dt>
            <dd>{p.voidReason}</dd>
          </>
        ) : null}
      </dl>
      {actions && p.status === "pending" && !waiting ? <MarkPaidForm payoutId={p.id} usedTx={usedTx} /> : null}
      {actions && p.status === "frozen" ? pendingOf("payout-readdress") ? <Muted>新收款地址已提交，等待核验。</Muted> : <ReaddressForm payoutId={p.id} /> : null}
      {actions && p.status === "overpaid" ? pendingOf("settle-manually") ? <Muted>人工结清已提交，等待核验。</Muted> : <SettleForm payoutId={p.id} /> : null}
    </li>
  );
}

export default async function PayoutsPage() {
  const owner = await pageGuard(await requireOwner());
  if (!owner) return <Denied />;
  const data = await readAsOwner(owner, readPayouts);
  const usedTx = [
    ...data.history.map((p) => p.txHash).filter((t): t is string => typeof t === "string"),
    ...data.commands.filter((c) => c.kind === "payout-proof" && c.verifyStatus !== "failed" && typeof c.payload.txHash === "string").map((c) => String(c.payload.txHash)),
  ];
  const waitingIds = new Set(["pending", "frozen", "awaiting_chain"]);
  const open = data.open.filter((p) => waitingIds.has(p.status));
  const history = data.history.filter((p) => !waitingIds.has(p.status));
  return (
    <PageBody>
      <PageTitle>{text("nav.payouts")}</PageTitle>
      <Panel>
        <CardTitle>待付款单</CardTitle>
        <Muted>先在币安把收款地址加进提现白名单，按付款单提现转账，再回到这里填交易编号。</Muted>
        {open.length === 0 ? <Muted>没有待付的付款单。</Muted> : null}
        <ul className="flex flex-col gap-3">
          {open.map((p) => (
            <PayoutItem key={p.id} p={p} commands={data.commands} usedTx={usedTx} actions />
          ))}
        </ul>
      </Panel>
      <Panel>
        <CardTitle>历史</CardTitle>
        {history.length === 0 ? <Muted>还没有付款历史。</Muted> : null}
        <ul className="flex flex-col gap-3">
          {history.map((p) => (
            <PayoutItem key={p.id} p={p} commands={data.commands} usedTx={usedTx} actions />
          ))}
        </ul>
      </Panel>
      <Panel>
        <CommandList title="提交过的付款指令" commands={data.commands} describe={(c) => String(c.payload.txHash ?? c.payload.newAddress ?? "")} />
      </Panel>
    </PageBody>
  );
}
