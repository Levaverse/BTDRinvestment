import type { Command } from "@/lib/contracts/command";
import { text } from "@/lib/ui/labels";
import { KIND_TEXT } from "../kinds";
import { easternMinute } from "../time";

// 已提交的指令和它们的核验状态（plan 4.6）。页面只显示状态，不显示码。
export function CommandStatus({ command }: { command: Command }) {
  switch (command.verifyStatus) {
    case "pending":
      return <span>{text("sell.submitted")}</span>;
    case "verified":
      return <span>{text("sell.verified")}</span>;
    case "locked":
      return <span className="text-destructive">动态码连错次数过多，已锁定</span>;
    case "expired":
      return <span className="text-destructive">动态码在提交时已过期，没有通过核验</span>;
    default:
      return <span className="text-destructive">动态码没有通过核验</span>;
  }
}

export function CommandList({ title, commands, describe }: { title: string; commands: Command[]; describe?: (c: Command) => string }) {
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
              <CommandStatus command={c} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
