import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { credit, openHolder, release, reservationsFor, reserve } from "@/lib/ledger/holder-ledger";
import { jobIssues } from "@/lib/runner/job-runs";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { markCommandExecuted } from "./command";
import { answerProposal, confirmedProposal, markProposalUsed, voidProposal } from "./sell-proposal";

// E1b 返修（收尾）：E1c 参考实现（trading、console）暂时直接读写的表，地基补上对应的读写函数（docs/contract-gaps.md
// "E1c 参考实现发现的缺口"，G-e1c-01 起）。每条先在旧代码上失败（导出不存在），再补。数据照锁定场景的形状写
// （trading-sell-confirmed、console-base 的建议与指令；trading-buy 的预留；console-status 的任务记录），不依赖场景文件本身。

const NOW = new Date("2027-01-12T15:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
/** 主键在各范围之间也唯一：每条用例取自己的一组编号。 */
const ids = () => ({ P1: randomUUID(), P2: randomUUID(), C1: randomUUID(), C2: randomUUID(), C3: randomUUID() });

describe("E1b 收尾：E1c 参考实现发现的缺口（真实表结构）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());
  const w = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn);

  async function proposal(q: Queryable, scope: string, id: string, fields: Record<string, unknown>) {
    const f = { source: "rules", tier: "scout-1", shares: "32", reason: "R4", reason_key: `R4:${id}`, price_floor: null, confirmed_price: null, valid_until: at(360), status: "open", command_id: null, ...fields };
    await q.query(
      `insert into sell_proposals (id, scope, produced_by, source, tier, shares, reason, reason_key, price_floor, confirmed_price, valid_until, status, command_id)
       values ($1, $2, 'fixture', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [id, scope, f.source, f.tier, f.shares, f.reason, f.reason_key, f.price_floor, f.confirmed_price, f.valid_until, f.status, f.command_id],
    );
  }
  async function command(q: Queryable, scope: string, id: string, kind: string, target: string | null, payload: Record<string, unknown>, verify = "verified", exec = "pending") {
    await q.query(
      `insert into commands (id, scope, produced_by, kind, target, payload, submitted_at, verify_status, exec_status, verified_at)
       values ($1, $2, 'fixture', $3, $4, $5, $6, $7, $8, $9)`,
      [id, scope, kind, target, JSON.stringify(payload), at(-20), verify, exec, verify === "verified" ? at(-15) : null],
    );
  }
  const statusOf = async (q: Queryable, scope: string, id: string) =>
    (await q.query<{ status: string; confirmed_price: string | null; price_floor: string | null; command_id: string | null; remind_after: unknown }>(
      "select status, confirmed_price::text, price_floor::text, command_id::text, remind_after from sell_proposals where scope = $1 and id = $2",
      [scope, id],
    )).rows[0];
  const execOf = async (q: Queryable, scope: string, id: string) =>
    (await q.query<{ exec_status: string; reason: string | null; executed_at: unknown }>("select exec_status, reason, executed_at from commands where scope = $1 and id = $2", [scope, id])).rows[0];

  // G-e1c-01：trading:sell-confirmed、trading:paused、trading:expiry 要读确认时价格（openProposal 不返回），卖出前把确认记为已用。
  it("G-e1c-01 confirmedProposal：只给已确认、没过期、有确认时价格的建议，带确认价与指令；其余写明原因", async () => {
    const { P1, P2 } = ids();
    await w(async (q) => {
      const s = "e2e-e1c-confirmed";
      await proposal(q, s, P1, { status: "confirmed", price_floor: "2.94", confirmed_price: "3.00" });
      await proposal(q, s, P2, { status: "confirmed", price_floor: "2.94", confirmed_price: null, reason_key: "R4:no-price" });
      const ok = await confirmedProposal(q, s, P1, NOW);
      expect(ok).toMatchObject({ id: P1, status: "confirmed", shares: "32.00000000", priceFloor: "2.940000", confirmedPrice: "3.000000", commandId: null });
      expect(await confirmedProposal(q, s, P2, NOW)).toEqual({ status: "invalid", reason: "no-confirmed-price" });
      expect(await confirmedProposal(q, s, P1, new Date(NOW.getTime() + 361 * 60_000))).toEqual({ status: "invalid", reason: "expired" });
      expect(await confirmedProposal(q, "e2e-e1c-confirmed-other", P1, NOW)).toEqual({ status: "invalid", reason: "no-proposal" });
      expect(await confirmedProposal(q, s, "not-a-uuid", NOW)).toEqual({ status: "invalid", reason: "no-proposal" });
      await q.query("update sell_proposals set status = 'open' where scope = $1 and id = $2", [s, P1]);
      expect(await confirmedProposal(q, s, P1, NOW)).toEqual({ status: "invalid", reason: "not-confirmed" });
    });
  });

  it("G-e1c-01 markProposalUsed：已确认、没过期、由这条卖出指令担保的建议记为已用，只能一次；别的指令、过期的不改", async () => {
    const { P1, P2, C1, C2 } = ids();
    await w(async (q) => {
      const s = "e2e-e1c-used";
      await proposal(q, s, P1, { status: "confirmed", price_floor: "2.94", confirmed_price: "3.00" });
      await command(q, s, C1, "sell", P1, { proposalId: P1, shares: "32", priceFloor: "2.94", confirmedPrice: "3.00", expiresAt: at(360) });
      await command(q, s, C2, "sell", P2, { proposalId: P2, shares: "32", priceFloor: "2.94", confirmedPrice: "3.00", expiresAt: at(360) });
      expect(await markProposalUsed(q, { scope: s, proposalId: P1, commandId: C2 }, NOW)).toEqual({ applied: false, reason: "command-mismatch" });
      expect((await statusOf(q, s, P1))?.status).toBe("confirmed");
      expect(await markProposalUsed(q, { scope: s, proposalId: P1, commandId: C1 }, new Date(NOW.getTime() + 361 * 60_000))).toEqual({ applied: false, reason: "expired" });
      const used = await markProposalUsed(q, { scope: s, proposalId: P1, commandId: C1 }, NOW);
      expect(used).toMatchObject({ applied: true, proposal: { id: P1, status: "used" } });
      expect(await markProposalUsed(q, { scope: s, proposalId: P1, commandId: C1 }, NOW)).toEqual({ applied: false, reason: "not-confirmed" });
    });
  });

  it("G-e1c-01 voidProposal：未处理或已确认的建议作废；已用、已拒绝的不改", async () => {
    const { P1, P2 } = ids();
    await w(async (q) => {
      const s = "e2e-e1c-void";
      await proposal(q, s, P1, { status: "confirmed", price_floor: "2.94", confirmed_price: "3.00" });
      await proposal(q, s, P2, { status: "used", reason_key: "R4:used" });
      expect(await voidProposal(q, { scope: s, proposalId: P1 })).toMatchObject({ applied: true, proposal: { id: P1, status: "void" } });
      expect(await voidProposal(q, { scope: s, proposalId: P2 })).toEqual({ applied: false, reason: "not-open-or-confirmed" });
      expect((await statusOf(q, s, P2))?.status).toBe("used");
    });
  });

  // G-e1c-02：trading.sell、console.commands 执行指令后直接改 commands.exec_status。
  it("G-e1c-02 markCommandExecuted：只从 pending 改一次；done 要已核验；failed、skipped 要写简短原因；别的范围不改", async () => {
    const { P1, P2, C1, C2, C3 } = ids();
    await w(async (q) => {
      const s = "e2e-e1c-exec";
      await command(q, s, C1, "sell", P1, { proposalId: P1, expiresAt: at(360) });
      await command(q, s, C2, "sell", P2, { proposalId: P2, expiresAt: at(360) }, "pending");
      await command(q, s, C3, "later", P1, { proposalId: P1 });
      expect(await markCommandExecuted(q, { scope: s, commandId: C2, status: "done", at: NOW })).toEqual({ applied: false, reason: "not-verified" });
      expect((await execOf(q, s, C2))?.exec_status).toBe("pending");
      await expect(markCommandExecuted(q, { scope: s, commandId: C1, status: "failed", at: NOW })).rejects.toThrow(/原因/);
      await expect(markCommandExecuted(q, { scope: s, commandId: C1, status: "failed", reason: "x".repeat(201), at: NOW })).rejects.toThrow(/原因/);
      expect(await markCommandExecuted(q, { scope: "e2e-e1c-exec-other", commandId: C1, status: "done", at: NOW })).toEqual({ applied: false, reason: "no-command" });
      expect(await markCommandExecuted(q, { scope: s, commandId: C1, status: "failed", reason: "price-below-confirmed-98pct", at: NOW })).toEqual({ applied: true });
      expect(await execOf(q, s, C1)).toMatchObject({ exec_status: "failed", reason: "price-below-confirmed-98pct" });
      expect(new Date(String((await execOf(q, s, C1))?.executed_at)).toISOString()).toBe(NOW.toISOString());
      expect(await markCommandExecuted(q, { scope: s, commandId: C1, status: "done", at: NOW })).toEqual({ applied: false, reason: "not-pending" });
      expect(await markCommandExecuted(q, { scope: s, commandId: C3, status: "done", at: NOW })).toEqual({ applied: true });
      expect((await execOf(q, s, C3))?.exec_status).toBe("done");
    });
  });

  // G-e1c-07：console.commands 执行"稍后""拒绝""同意卖出"时直接改 sell_proposals（console 参考实现 execute.ts）。
  it("G-e1c-07 answerProposal：稍后记暂缓截止、拒绝停止；同意卖出写确认价、价格下限和指令编号；指令要已核验、没执行、指向这一条", async () => {
    const { P1, P2, C1, C2, C3 } = ids();
    await w(async (q) => {
      const s = "e2e-e1c-answer";
      await proposal(q, s, P1, { price_floor: "2.94" });
      await proposal(q, s, P2, { reason_key: "R4:second" });
      await command(q, s, C1, "later", P1, { proposalId: P1 });
      await command(q, s, C2, "reject", P2, { proposalId: P2 });
      // 指令种类和回答对不上、建议对不上：不改。
      expect(await answerProposal(q, { scope: s, proposalId: P1, commandId: C2, answer: "reject" }, NOW)).toEqual({ applied: false, reason: "command-invalid" });
      expect(await answerProposal(q, { scope: s, proposalId: P1, commandId: C1, answer: "reject" }, NOW)).toEqual({ applied: false, reason: "command-invalid" });
      expect(await answerProposal(q, { scope: s, proposalId: P1, commandId: C1, answer: "later" }, NOW)).toEqual({ applied: false, reason: "remind-after-invalid" });
      const later = await answerProposal(q, { scope: s, proposalId: P1, commandId: C1, answer: "later", remindAfter: at(7 * 24 * 60) }, NOW);
      expect(later).toMatchObject({ applied: true, proposal: { id: P1, status: "later" } });
      expect(new Date(String((await statusOf(q, s, P1))?.remind_after)).toISOString()).toBe(at(7 * 24 * 60));
      expect(await answerProposal(q, { scope: s, proposalId: P2, commandId: C2, answer: "reject" }, NOW)).toMatchObject({ applied: true, proposal: { status: "rejected" } });
      // 已拒绝的不能再回答。
      expect(await answerProposal(q, { scope: s, proposalId: P2, commandId: C2, answer: "reject" }, NOW)).toEqual({ applied: false, reason: "proposal-invalid" });

      // 同意卖出（sell 指令绑定这一条）：建议上已有价格下限的，指令里的必须一致。
      await command(q, s, C3, "sell", P1, { proposalId: P1, shares: "32", priceFloor: "2.90", confirmedPrice: "3.00", expiresAt: at(360) });
      expect(await answerProposal(q, { scope: s, proposalId: P1, commandId: C3, answer: "confirm" }, NOW)).toEqual({ applied: false, reason: "price-mismatch" });
      await q.query("update commands set payload = jsonb_set(payload, '{priceFloor}', '\"2.94\"') where scope = $1 and id = $2", [s, C3]);
      expect(await answerProposal(q, { scope: s, proposalId: P1, commandId: C3, answer: "confirm", confirmedPrice: "3.01" }, NOW)).toEqual({ applied: false, reason: "price-mismatch" });
      const confirmed = await answerProposal(q, { scope: s, proposalId: P1, commandId: C3, answer: "confirm" }, NOW);
      expect(confirmed).toMatchObject({ applied: true, proposal: { id: P1, status: "confirmed", priceFloor: "2.940000" } });
      expect(await statusOf(q, s, P1)).toMatchObject({ status: "confirmed", confirmed_price: "3.000000", price_floor: "2.940000", command_id: C3 });
      // 指令不动：卖出由 trading 执行后再记已执行。
      expect((await execOf(q, s, C3))?.exec_status).toBe("pending");
      expect(await confirmedProposal(q, s, P1, NOW)).toMatchObject({ confirmedPrice: "3.000000", commandId: C3 });
      // 卖出确认过期了不能用来确认。
      const s2 = "e2e-e1c-answer-expired";
      const x = ids();
      await proposal(q, s2, x.P1, { price_floor: null });
      await command(q, s2, x.C1, "sell", x.P1, { proposalId: x.P1, shares: "32", priceFloor: "2.94", confirmedPrice: "3.00", expiresAt: at(-1) });
      expect(await answerProposal(q, { scope: s2, proposalId: x.P1, commandId: x.C1, answer: "confirm" }, NOW)).toEqual({ applied: false, reason: "command-invalid" });
      // 股数对不上不能确认。
      await q.query("update commands set payload = jsonb_set(jsonb_set(payload, '{expiresAt}', to_jsonb($3::text)), '{shares}', '\"33\"') where scope = $1 and id = $2", [s2, x.C1, at(360)]);
      expect(await answerProposal(q, { scope: s2, proposalId: x.P1, commandId: x.C1, answer: "confirm" }, NOW)).toEqual({ applied: false, reason: "command-invalid" });
    });
  });

  // G-e1c-03：trading 结算按原预留对上，参考实现直接读 holder_ledger_moves。
  it("G-e1c-03 reservationsFor：按关联单号读每位持有人的预留、快照版本和是否已了结；别的单号、别的范围不混进来", async () => {
    await w(async (q) => {
      const s = "e2e-e1c-reserve";
      for (const h of ["owner", "f-a"]) await openHolder(q, s, h, "fixture");
      await credit(q, { scope: s, holder: "owner", ref: "owner-principal", reason: "本金", lockVersion: 1, producedBy: "fixture", amount: "1000" });
      await credit(q, { scope: s, holder: "f-a", ref: "a-principal", reason: "本金", lockVersion: 1, producedBy: "fixture", amount: "500" });
      const intent = "66666666-6666-4666-8666-666666666666";
      await reserve(q, { scope: s, holder: "owner", ref: intent, reason: "买入预留", lockVersion: 1, producedBy: "trading.buy", amount: "66.67" });
      await reserve(q, { scope: s, holder: "f-a", ref: intent, reason: "买入预留", lockVersion: 1, producedBy: "trading.buy", amount: "33.33" });
      await reserve(q, { scope: s, holder: "owner", ref: "other-intent", reason: "买入预留", lockVersion: 1, producedBy: "trading.buy", amount: "10" });
      expect(await reservationsFor(q, s, intent)).toEqual([
        { holder: "f-a", amount: "33.330000", lockVersion: 1, closed: null },
        { holder: "owner", amount: "66.670000", lockVersion: 1, closed: null },
      ]);
      await release(q, { scope: s, holder: "f-a", ref: intent, reason: "撤单释放", lockVersion: 1, producedBy: "trading.recover", amount: "33.33" });
      expect((await reservationsFor(q, s, intent)).map((r) => [r.holder, r.closed])).toEqual([["f-a", "released"], ["owner", null]]);
      expect(await reservationsFor(q, "e2e-e1c-reserve-other", intent)).toEqual([]);
    });
  });

  // G-e1c-06：console:status 的"异常"一块要列失败与中断的任务，参考实现直接读 job_runs。
  it("G-e1c-06 jobIssues：列出失败、中断和开始后久未结束的任务，按时间倒序，不给 details；成功、跳过、别的范围不列", async () => {
    await w(async (q) => {
      const s = "e2e-e1c-jobs";
      const rows: Array<[string, string, string, string | null, string | null, string | null]> = [
        ["c1", "trading.buy", "failed", "exchange-451", at(-60), at(-59)],
        ["c1", "notify.deliver", "ok", null, at(-60), at(-59)],
        ["c2", "console.commands", "crashed", "crash:console.commands.after-claim", at(-30), null],
        ["c2", "notify.heartbeat", "skipped", "cycle-unhealthy", at(-30), at(-29)],
        ["c3", "rules.decide", "pending", null, at(-50), null],
        ["c4", "prices.daily", "pending", null, at(-5), null],
      ];
      for (const [cycle, job, status, reason, started, finished] of rows) {
        await q.query(
          "insert into job_runs (scope, produced_by, cycle_id, job, status, reason, details, started_at, finished_at) values ($1, 'fixture', $2, $3, $4, $5, $6, $7, $8)",
          [s, cycle, job, status, reason, JSON.stringify({ secretish: "不该返回" }), started, finished],
        );
      }
      await q.query("insert into job_runs (scope, produced_by, cycle_id, job, status, reason, started_at) values ('e2e-e1c-jobs-other', 'fixture', 'c1', 'trading.buy', 'failed', 'x', $1)", [at(-1)]);
      const issues = await jobIssues(q, s, NOW);
      expect(issues.map((i) => [i.job, i.kind, i.reason])).toEqual([
        ["console.commands", "crashed", "crash:console.commands.after-claim"],
        ["rules.decide", "stuck", null],
        ["trading.buy", "failed", "exchange-451"],
      ]);
      expect(issues[0]).toEqual({ cycleId: "c2", job: "console.commands", kind: "crashed", reason: "crash:console.commands.after-claim", at: at(-30), producedBy: "fixture" });
      expect(JSON.stringify(issues)).not.toContain("不该返回");
      expect(await jobIssues(q, s, NOW, { limit: 1 })).toHaveLength(1);
      // 开始不到 30 分钟、还没结束的不算中断（可能正在跑）。
      expect(issues.some((i) => i.job === "prices.daily")).toBe(false);
    });
  });
});
