import { Badge } from "@/components/ui/badge";
import { Card, CardDescription, CardTitle } from "@/components/ui/card";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { pageGuard, requireVisitor, withViewer } from "@/lib/auth/session";
import { showcase } from "@/lib/contracts/showcase";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 展示页（plan 4.8"展示页"）：任何登录的人都能看；策略说明、三档条件进度、最近结论（已过期也显示）。
// 只读 W-32 的展示视图：视图里没有金额、股数、地址列，页面上也不写这些。
// 三档固定都列（plan 4.8"三档条件进度"，审查 r2 F8）：某一档还没有读数也照样出现，状态写"无法判断"。
const TIERS = [
  { name: "先锋仓", keys: ["scout", "scout-1", "scout-2"] },
  { name: "确认仓", keys: ["confirm"] },
  { name: "升级仓", keys: ["upgrade"] },
];
// 条件状态复用名称表的 condition.*（审查 F17）；档名、结论和说明文字还没有条目，按接线流程登记（见 docs/decisions/follow.md）。
const STATE: Record<string, string> = { met: text("condition.met"), unmet: text("condition.unmet"), pending: text("condition.pending"), unknown: text("condition.unknown") };
const CONCLUSION: Record<string, string> = { buy: "买入", "no-buy": "不买", no_buy: "不买", hold: "不动", sell: "卖出" };

export default async function StrategyPage() {
  const visitor = await pageGuard(await requireVisitor());
  if (!visitor) return null;
  const view = await withViewer({ kind: "system" }, (db) => showcase(db, visitor.viewer.scope), { readOnly: true });

  return (
    <PageBody>
      <PageTitle>{text("nav.strategy")}</PageTitle>
      <Card>
        <div className="flex flex-col gap-2">
          <CardTitle>{text("strategy.about")}</CardTitle>
          <CardDescription>
            只做一只股票，分三档买入：先锋仓、确认仓、升级仓。每个交易日收盘后按公开的规则逐条核对条件，条件都满足才买；任何一条拿不准就按不满足处理。
            卖出要发起人逐笔确认。跟投人的钱和发起人的钱放在同一个账户里按份额记账，可以随时赎回。
          </CardDescription>
        </div>
      </Card>

      <Card>
        <div className="flex flex-col gap-3">
          <CardTitle>{text("strategy.tiers")}</CardTitle>
          {TIERS.map((tier) => {
            const conditions = view.conditions.filter((c) => tier.keys.includes(c.tier));
            return (
              <div key={tier.name} className="flex flex-col gap-2">
                <h3 className="font-heading text-sm font-semibold">{tier.name}</h3>
                <ul className="flex flex-wrap gap-2">
                  {conditions.length === 0 ? (
                    <li className="text-sm">
                      <Badge tone="neutral">{STATE.unknown}</Badge>
                    </li>
                  ) : (
                    conditions.map((c) => (
                      <li key={`${c.tier}:${c.key}`} className="flex items-center gap-1 text-sm">
                        <span>{c.key}</span>
                        <Badge tone={c.state === "met" ? "strong" : "neutral"}>{STATE[c.state] ?? c.state}</Badge>
                      </li>
                    ))
                  )}
                </ul>
              </div>
            );
          })}
        </div>
      </Card>

      <Card>
        <div className="flex flex-col gap-2">
          <CardTitle>{text("strategy.latest")}</CardTitle>
          {view.latest ? (
            <p className="text-sm">
              <span className="font-mono">{view.latest.decisionDate}</span> · {CONCLUSION[view.latest.conclusion] ?? view.latest.conclusion} · 规则版本 {view.latest.ruleVersion}
            </p>
          ) : (
            <Muted>还没有决策记录。</Muted>
          )}
        </div>
      </Card>
    </PageBody>
  );
}
