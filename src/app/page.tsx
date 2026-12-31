import { Denied } from "@/components/shell/denied";
import { Badge } from "@/components/ui/badge";
import { CardTitle } from "@/components/ui/card";
import { Panel } from "@/features/console/ui/panel";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { readStatus, type StatusData } from "@/features/console/read";
import { easternMinute } from "@/features/console/time";
import { CONCLUSION_TEXT, CONDITION_LABEL, PAUSE_LABEL, plainNumber, usd2 } from "@/features/console/ui/format";
import { readAsOwner } from "@/features/console/web";
import { pageGuard, requireOwner } from "@/lib/auth/session";
import type { Decision } from "@/lib/contracts/decision";
import { loadRules } from "@/lib/policy/rules";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 状态页（plan 4.6 console:status）：运行模式与暂停级别、三档逐条条件、持仓、最近结论、异常，各放一个 <section>，
// 块标题取名称表（docs/wiring.md"场景约定·状态页的块"）。只给发起人看。
export default async function HomePage() {
  const owner = await pageGuard(await requireOwner());
  if (!owner) return <Denied />;
  let data: StatusData | null = null;
  try {
    data = await readAsOwner(owner, readStatus);
  } catch {
    data = null;
  }
  return (
    <PageBody>
      <PageTitle>{text("nav.home")}</PageTitle>
      {data === null ? <p className="text-destructive">状态没有读全，现在无法判断交易是否暂停。请稍后刷新；要确保停止交易，请到「{text("nav.controls")}」页确认。</p> : <StatusBlocks data={data} />}
    </PageBody>
  );
}

function StatusBlocks({ data }: { data: StatusData }) {
  // 按实际生效的级别显示（系统状态与未处理的暂停指令同一快照读出，审查 r1 F3）：有一条暂停指令等后台处理时已按全停。
  // 缺状态行时显示"无法判断"，不按默认值显示（W-03 readSystemState）；下单入口仍按全停处理（W-22 effectivePause）。
  const level = data.effective;
  return (
    <>
      <section aria-labelledby="status-mode">
        <Panel>
          <CardTitle id="status-mode">{text("status.mode")}</CardTitle>
          <p>
            模式：<span className="font-mono font-medium">{data.state?.mode ?? text("condition.unknown")}</span>
          </p>
          <p>
            暂停级别：<Badge tone={level === "none" ? "neutral" : "danger"}>{level ? text(PAUSE_LABEL[level]) : text("condition.unknown")}</Badge>
          </p>
          {data.state === null ? <Muted>还没有系统状态记录，状态无法判断；下单入口按全停处理，不会下单。</Muted> : null}
          {data.pendingPause ? <Muted>有一条暂停指令等待后台处理，下单入口已按全停处理。</Muted> : null}
          {data.state && data.state.pauseReasons.length > 0 ? (
            <ul className="text-sm">
              {data.state.pauseReasons.map((r, i) => (
                <li key={`${r.at}-${i}`}>
                  {easternMinute(r.at)} {r.reason}
                  {r.flag ? `（${r.flag}${r.basis ? `，依据 ${r.basis}` : ""}）` : ""}
                </li>
              ))}
            </ul>
          ) : null}
        </Panel>
      </section>

      <section aria-labelledby="status-tiers">
        <Panel>
          <CardTitle id="status-tiers">{text("status.tiers")}</CardTitle>
          {data.decisionError ? <p className="text-destructive">{data.decisionError}</p> : null}
          {data.decision ? <Tiers decision={data.decision} /> : <Muted>还没有决策。</Muted>}
        </Panel>
      </section>

      <section aria-labelledby="status-positions">
        <Panel>
          <CardTitle id="status-positions">{text("status.positions")}</CardTitle>
          {data.positionsError ? <p className="text-destructive">{data.positionsError}</p> : null}
          {data.positions && data.positions.length === 0 ? <Muted>没有持仓。</Muted> : null}
          {data.positions && data.positions.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {data.positions.map((p) => (
                <li key={p.tier}>
                  <span className="font-medium">{p.tier}</span>：{plainNumber(p.shares)} 股，成本 {usd2(p.cost)} USDC{p.boughtOn ? `，首次买入 ${p.boughtOn}` : ""}
                </li>
              ))}
            </ul>
          ) : null}
          {data.close ? (
            <Muted>
              最近收盘（{data.close.day}）：{data.close.price}
            </Muted>
          ) : (
            <Muted>还没有可用的收盘价。</Muted>
          )}
        </Panel>
      </section>

      <section aria-labelledby="status-latest">
        <Panel>
          <CardTitle id="status-latest">{text("status.latest")}</CardTitle>
          {data.decision ? (
            <p>
              {data.decision.decisionDate}：{CONCLUSION_TEXT[data.decision.conclusion] ?? data.decision.conclusion}
              {data.decision.tier ? `（${data.decision.tier}）` : ""}
              {data.decision.redFlags.length > 0 ? `，红线 ${data.decision.redFlags.join("、")}` : ""}
              <span className="text-muted-foreground">（规则 {data.decision.ruleRevision}）</span>
            </p>
          ) : (
            <Muted>还没有结论。</Muted>
          )}
        </Panel>
      </section>

      <section aria-labelledby="status-issues">
        <Panel>
          <CardTitle id="status-issues">{text("status.issues")}</CardTitle>
          {data.issues.length === 0 ? <Muted>没有异常。</Muted> : null}
          <ul className="flex flex-col gap-1">
            {data.issues.map((i, n) => (
              <li key={n} className="flex flex-wrap gap-x-2">
                {i.kind === "delivery" ? <span className="font-medium text-destructive">{text("status.deliveryFailed")}</span> : null}
                <span>{i.text}</span>
                {i.at ? <span className="text-muted-foreground">{easternMinute(i.at)}</span> : null}
              </li>
            ))}
          </ul>
        </Panel>
      </section>
    </>
  );
}

function Tiers({ decision }: { decision: Decision }) {
  const rules = loadRules();
  const order: string[] = [];
  for (const r of decision.results) if (!order.includes(r.tier)) order.push(r.tier);
  return (
    <div className="flex flex-col gap-3">
      <Muted>
        决策日 {decision.decisionDate}，规则 {decision.ruleRevision}
      </Muted>
      {order.map((tier) => (
        <div key={tier} data-tier={tier} className="flex flex-col gap-1">
          <h3 className="font-heading font-semibold">
            {rules.tiers.find((t) => t.id === tier)?.label ?? tier}
            <span className="text-muted-foreground">（{tier}）</span>
          </h3>
          <ul className="flex flex-col gap-1">
            {decision.results
              .filter((r) => r.tier === tier)
              .map((r) => (
                <li key={`${r.tier}-${r.key}`} className="flex flex-wrap gap-x-2">
                  <span className="font-mono text-sm">{r.key}</span>
                  <Badge tone={r.state === "met" ? "strong" : "neutral"}>{text(CONDITION_LABEL[r.state])}</Badge>
                  <span className="break-all text-sm text-muted-foreground">依据：{r.basis}</span>
                </li>
              ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
