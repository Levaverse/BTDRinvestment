import { Denied } from "@/components/shell/denied";
import { CardTitle } from "@/components/ui/card";
import { Panel } from "@/features/console/ui/panel";
import { Muted, PageBody, PageTitle } from "@/components/ui/page";
import { readControls } from "@/features/console/read";
import { easternMinute } from "@/features/console/time";
import { CommandList } from "@/features/console/ui/command-list";
import { PAUSE_LABEL } from "@/features/console/ui/format";
import { NoCodeButton, ResumeForm } from "@/features/console/ui/forms";
import { readAsOwner } from "@/features/console/web";
import { pageGuard, requireOwner } from "@/lib/auth/session";
import { text } from "@/lib/ui/labels";

export const dynamic = "force-dynamic";

// 暂停与恢复（plan 1.5、4.6 console:pause、console:resume）。
// "暂停全部交易"不要动态码：网页写一条暂停指令，下单入口见到还没处理的暂停指令就按全停（W-22），所以后台处理之前页面已显示"暂停已生效"。
// "恢复"要动态码：页面先列出暂停原因和红线，指令带上页面列出的最新一条暂停原因的时刻（payload.pauseSeenAt），由 runner 核验后经 transition 恢复。
export default async function ControlsPage() {
  const owner = await pageGuard(await requireOwner());
  if (!owner) return <Denied />;
  const data = await readAsOwner(owner, readControls);
  const level = data.state?.pauseLevel ?? "all";
  const reasons = data.state?.pauseReasons ?? [];
  const latestAt = reasons.reduce<string | null>((acc, r) => (acc === null || new Date(r.at).getTime() > new Date(acc).getTime() ? r.at : acc), null);
  const flags = reasons.filter((r) => r.flag);
  return (
    <PageBody>
      <PageTitle>{text("nav.controls")}</PageTitle>
      <Panel>
        <CardTitle>暂停</CardTitle>
        <p>当前暂停级别：{text(PAUSE_LABEL[level])}</p>
        {data.effective === "all" ? <p className="font-medium">{text("controls.paused")}</p> : <NoCodeButton kind="pause" target={null} labelKey="controls.pause" variant="destructive" />}
        <Muted>暂停只能自动升级，不能自动降级；恢复必须由你确认并输入动态码。</Muted>
      </Panel>
      {level !== "none" ? (
        <Panel>
          <CardTitle>恢复</CardTitle>
          <div className="flex flex-col gap-1">
            <h3 className="font-heading font-semibold">暂停原因</h3>
            {reasons.length === 0 ? <Muted>没有记下原因。</Muted> : null}
            <ul className="flex flex-col gap-1">
              {reasons.map((r, i) => (
                <li key={`${r.at}-${i}`}>
                  {easternMinute(r.at)}　{r.reason}（{text(PAUSE_LABEL[r.level])}）
                </li>
              ))}
            </ul>
          </div>
          <div className="flex flex-col gap-1">
            <h3 className="font-heading font-semibold">红线</h3>
            {flags.length === 0 ? <Muted>没有红线。</Muted> : null}
            <ul className="flex flex-col gap-1">
              {flags.map((r, i) => (
                <li key={`${r.flag}-${i}`}>
                  {r.flag}，依据披露 {r.basis ?? "（没有记下）"}
                </li>
              ))}
            </ul>
            <Muted>恢复后这些红线记为已知晓：同一条依据不再触发暂停，有新依据才会重新触发。</Muted>
          </div>
          <ResumeForm pauseSeenAt={latestAt} />
        </Panel>
      ) : null}
      <Panel>
        <CommandList title="提交过的暂停与恢复" commands={data.commands} />
      </Panel>
    </PageBody>
  );
}
