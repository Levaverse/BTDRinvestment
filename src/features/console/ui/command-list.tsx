import { commandGuide, type CommandContext, type CommandRecord, type StatusLine } from "../status-guide";
import { KIND_TEXT } from "../kinds";
import { easternMinute } from "../time";

// 已提交的指令：核验状态和执行结果分开显示（plan 4.6；审查 r4 F3），文字取 status-guide.ts 的 COMMAND_GUIDE（审查 r5）。页面只显示状态，不显示码。
const Line = ({ line }: { line: StatusLine }) => <span className={line.alert ? "text-destructive" : undefined}>{line.text}</span>;

export function CommandStatus({ command, context = null }: { command: CommandRecord; context?: CommandContext | null }) {
  const g = commandGuide(command, context);
  return (
    <>
      <Line line={g.verify} />
      {g.exec ? <Line line={g.exec} /> : null}
    </>
  );
}

export function CommandList({
  title,
  commands,
  describe,
  contexts,
}: {
  title: string;
  commands: CommandRecord[];
  describe?: (c: CommandRecord) => string;
  /** 卖出类指令的确认有效期与订单结果（read.ts#readSellPage）。 */
  contexts?: Readonly<Record<string, CommandContext>>;
}) {
  return (
    <div className="flex flex-col gap-2">
      <h2 className="font-heading text-lg font-semibold">{title}</h2>
      {commands.length === 0 ? (
        <p className="text-sm text-muted-foreground">还没有提交过。</p>
      ) : (
        <ol className="flex flex-col gap-1 text-sm">
          {commands.map((c) => (
            <li key={c.id} className="flex flex-wrap gap-x-3">
              <span>{easternMinute(c.submittedAt)}</span>
              <span className="font-medium">{KIND_TEXT[c.kind]}</span>
              {describe ? <span className="break-all text-muted-foreground">{describe(c)}</span> : null}
              <CommandStatus command={c} context={contexts?.[c.id] ?? null} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
