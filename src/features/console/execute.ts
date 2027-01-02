import { markCommandExecuted, verifiedCommands, type Command } from "@/lib/contracts/command";
import { answerProposal, createProposal, proposalByCommand, ProposalRejected, SellProposalSchema } from "@/lib/contracts/sell-proposal";
import type { Queryable } from "@/lib/db/types";
import type { Rules } from "@/lib/policy/rules";
import { transition } from "@/lib/state/system-state";
import { CONSOLE_EXECUTES } from "./kinds";
import { lockConsoleScope } from "./verify";

// console.commands 自己执行的指令（plan 4.6 范围：卖出确认、主动卖出、暂停、恢复、稍后、拒绝）。每条一个事务，可重复运行。
//   - sell：经 W-11 answerProposal 把那一条建议标为已确认（写确认时价格和指令编号），指令留给 trading 执行卖出（W-10、W-11）；
//   - manual-sell：经地基的 createProposal（W-21）建一条已确认的主动卖出建议，指令同样留给 trading；
//   - pause、resume：经 src/lib/state/system-state.ts#transition（W-03）；
//   - later、reject：经 answerProposal 改建议状态（稍后停 7 天再提醒，plan 2.5）。
// 执行结果只经 W-10 markCommandExecuted 回写（G-e1c-02）：它只从 pending 改一次；已经被别处改过的（not-pending）整笔撤回、记跳过。
export type ExecOutcome = { id: string; kind: string; result: "done" | "confirmed" | "failed" | "skipped"; reason?: string };

type Ctx = { scope: string; now: Date; rules: Rules };
const PRODUCER = "console.commands";

/** 回写时发现指令已被处理：抛出让调用方的事务回滚（这一轮做的改动不留下），任务记跳过。 */
export class AlreadyHandled extends Error {
  constructor(readonly commandId: string) {
    super("command-already-handled");
  }
}

async function finish(db: Queryable, scope: string, id: string, status: "done" | "failed", at: Date, reason?: string): Promise<void> {
  const r = await markCommandExecuted(db, { scope, commandId: id, status, reason, at });
  if (!r.applied) throw new AlreadyHandled(id);
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

export async function executeOne(db: Queryable, ctx: Ctx, cmd: Command): Promise<ExecOutcome> {
  const { scope } = ctx;
  // 先取和核验、清码同一个范围级事务锁（verify.ts 的锁次序，审查 r3 F3）。cmd 是在另一个只读事务里列出的：拿到锁后按这一刻复核一次，
  // 已被同时跑的另一轮处理掉的（不再是已核验、待执行）直接跳过，什么都不做。这里只读、不加行锁：执行不碰动态码，
  // 对象与指令的行锁沿用地基的次序（W-03 transition、W-11 answerProposal 先锁状态或建议，回写时 markCommandExecuted 再锁指令），不另起一种次序。
  await lockConsoleScope(db, scope);
  const live = (await db.query<{ verify_status: string; exec_status: string }>("select verify_status, exec_status from commands where scope = $1 and id = $2", [scope, cmd.id])).rows[0];
  if (!live || live.verify_status !== "verified" || live.exec_status !== "pending") return { id: cmd.id, kind: cmd.kind, result: "skipped", reason: "already-handled" };
  const fail = async (reason: string): Promise<ExecOutcome> => {
    await finish(db, scope, cmd.id, "failed", ctx.now, reason);
    return { id: cmd.id, kind: cmd.kind, result: "failed", reason };
  };

  switch (cmd.kind) {
    case "pause": {
      await transition(db, { kind: "pause", scope, level: "all", reason: "发起人暂停全部交易", actor: "owner", commandId: cmd.id, producedBy: PRODUCER, now: ctx.now });
      await finish(db, scope, cmd.id, "done", ctx.now);
      return { id: cmd.id, kind: cmd.kind, result: "done" };
    }
    case "resume": {
      // 提交之后、执行之前状态又变了（新的原因或红线，发起人没看过）：不恢复，也不记成已知晓。W-03 transition 锁住状态行后
      // 按指令里的暂停快照统一核对（缺快照 resume-needs-pause-snapshot、不一致 pause-changed，地基修订 5 #69），这里不再重复比。
      // transition 成功时自己把这条恢复指令记为已执行（W-03）；失败时由这里记失败，原因照 transition 给的写。
      const r = await transition(db, { kind: "resume", scope, commandId: cmd.id, actor: "owner", producedBy: PRODUCER, now: ctx.now });
      if (!r.ok) return fail(r.reason);
      return { id: cmd.id, kind: cmd.kind, result: "done" };
    }
    case "later":
    case "reject": {
      const proposalId = cmd.target ?? str(cmd.payload.proposalId) ?? "";
      const remindAfter = new Date(ctx.now.getTime() + ctx.rules.sell.laterDays * 86_400_000).toISOString();
      const r = await answerProposal(db, { scope, proposalId, commandId: cmd.id, answer: cmd.kind, ...(cmd.kind === "later" ? { remindAfter } : {}) }, ctx.now);
      if (!r.applied) return fail(r.reason);
      await finish(db, scope, cmd.id, "done", ctx.now);
      return { id: cmd.id, kind: cmd.kind, result: "done" };
    }
    case "sell": {
      const proposalId = cmd.target ?? str(cmd.payload.proposalId) ?? "";
      // 确认只对这一条建议有效，绑定股数与价格下限（plan 4.6 console:bound）：answerProposal 核对指令里的数和建议一致。
      // 这条指令已经担保过一条建议（上一轮或同时跑的另一轮做的），指令留给 trading 卖出时再记：不再改（W-11 proposalByCommand）。
      if (await proposalByCommand(db, scope, cmd.id)) return { id: cmd.id, kind: cmd.kind, result: "skipped", reason: "already-confirmed" };
      const confirmedPrice = str(cmd.payload.confirmedPrice);
      if (!confirmedPrice) return fail("confirmation-mismatch");
      const r = await answerProposal(db, { scope, proposalId, commandId: cmd.id, answer: "confirm", confirmedPrice }, ctx.now);
      if (r.applied) return { id: cmd.id, kind: cmd.kind, result: "confirmed" };
      // answerProposal 锁过这条建议：同时跑的另一轮刚确认完的，这里读到的是它提交后的状态。
      if (await proposalByCommand(db, scope, cmd.id)) return { id: cmd.id, kind: cmd.kind, result: "skipped", reason: "already-confirmed" };
      return fail(r.reason);
    }
    case "manual-sell": {
      // 这条指令建过建议的（W-11 proposalByCommand），指令留给 trading。
      const confirmedBefore = async () => (await proposalByCommand(db, scope, cmd.id)) !== null;
      if (await confirmedBefore()) return { id: cmd.id, kind: cmd.kind, result: "skipped", reason: "already-confirmed" };
      const expiresAt = str(cmd.payload.expiresAt);
      const tier = SellProposalSchema.shape.tier.safeParse(cmd.payload.tier);
      if (!expiresAt || !tier.success) return fail("confirmation-mismatch");
      // 保存点：createProposal 撞上唯一索引时那条语句会让整个事务失效，回到保存点后才能接着查、接着回写。
      await db.query("savepoint console_manual_sell");
      try {
        await createProposal(
          db,
          {
            scope,
            producedBy: PRODUCER,
            source: "manual",
            tier: tier.data,
            shares: String(cmd.payload.shares),
            reason: "主动卖出",
            reasonKey: `manual:${cmd.id}`,
            priceFloor: str(cmd.payload.priceFloor),
            confirmedPrice: str(cmd.payload.confirmedPrice),
            validUntil: expiresAt,
            status: "confirmed",
            commandId: cmd.id,
          },
          ctx.now,
        );
        await db.query("release savepoint console_manual_sell");
      } catch (error) {
        if (!(error instanceof ProposalRejected)) throw error;
        await db.query("rollback to savepoint console_manual_sell");
        // 同时跑的另一轮先建好了（唯一索引 sell_proposals_command_once 让这一条被拒）：不是失败。
        if (await confirmedBefore()) return { id: cmd.id, kind: cmd.kind, result: "skipped", reason: "already-confirmed" };
        return fail(error.code);
      }
      return { id: cmd.id, kind: cmd.kind, result: "confirmed" };
    }
    default:
      return { id: cmd.id, kind: cmd.kind, result: "skipped", reason: "not-console" };
  }
}

/** 列出 console 要执行的已核验指令（W-10：未核验、过期、已用的不返回）。 */
export async function consoleCommands(db: Queryable, scope: string, now: Date): Promise<Command[]> {
  return verifiedCommands(db, scope, now, [...CONSOLE_EXECUTES]);
}
