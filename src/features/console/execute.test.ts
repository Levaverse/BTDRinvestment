import { Secret, TOTP } from "otpauth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { loadRules } from "@/lib/policy/rules";
import { SimulatedCrash, type JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { jobs } from "./jobs";
import { pauseSnapshot } from "./pause-snapshot";
import { readState } from "./read";
import { insertCommand, type SubmitInput } from "./submit";
import { nextSessionEnd } from "./time";

// console.commands 整条走一遍（plan 4.6）：网页（test_web、发起人）写指令，任务（test_worker、后台）核验再执行归 console 的指令。
// 合成密钥，只在单元测试里用。
const SECRET = "JBSWY3DPEHPK3PXP";
const totp = new TOTP({ secret: Secret.fromBase32(SECRET), digits: 6, period: 30, algorithm: "SHA1" });
const codeAt = (offsetPeriods = 0) => totp.generate({ timestamp: Date.now() + offsetPeriods * 30_000 });
type Row = Record<string, unknown>;

let tdb: TestDb;
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

const job = jobs.find((j) => j.name === "console.commands")!;

function ctx(scope: string, crashAt?: string): JobContext {
  const now = new Date();
  return {
    scope,
    cycleId: `unit-${now.getTime()}`,
    now,
    clock: { now: () => now },
    adapters: {} as JobContext["adapters"],
    rules: loadRules(),
    db: <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { viewer: "system" }),
    fault(point: string) {
      if (point === crashAt) throw new SimulatedCrash(point);
    },
    totpSecret: () => SECRET,
    ensureRunnerLock: async () => true,
    scenario: null,
  };
}

const sql = <T extends Row = Row>(text: string, params: unknown[] = []) => tdb.as("test_migrator", async (q) => (await q.query<T>(text, params)).rows);
const submit = (scope: string, input: SubmitInput) => tdb.as("test_web", (db) => insertCommand(db, scope, input), { viewer: "owner" });

async function seedProposal(scope: string, key: string): Promise<string> {
  const [p] = await sql<{ id: string }>(
    `insert into sell_proposals (scope, produced_by, source, tier, shares, reason, reason_key, price_floor, valid_until, status)
     values ($1, 'fixture', 'rules', 'scout-1', 32, 'R4：新的可转债公告', $2, 2.94, now() + interval '20 hours', 'open') returning id`,
    [scope, key],
  );
  return p!.id;
}

async function seedQuote(scope: string, capturedAt = new Date()) {
  await sql(
    `insert into job_runs (scope, produced_by, cycle_id, job, status, details, started_at, finished_at)
     values ($1, 'fixture', $2, 'trading.reconcile', 'ok', $3::jsonb, now(), now())`,
    [scope, `quote-${capturedAt.getTime()}`, JSON.stringify({ confirmQuote: { price: "3.00", capturedAt: capturedAt.toISOString(), source: "fixture-synthetic" } })],
  );
}

async function seedPosition(scope: string) {
  const [o] = await sql<{ id: string }>(
    `insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status, fee)
     values ($1, 'fixture', 'scout-1', 1, 'scout-1-1-0000000000000000000000000', 'BUY', 'buy', 3.06, 32, 'filled', 0.17) returning id`,
    [scope],
  );
  await sql(
    `insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at)
     values ($1, 'fixture', 'exec-scout', $2, 'scout-1-1', 32, 3.05, now() - interval '10 days')`,
    [scope, o!.id],
  );
}

const command = async (scope: string, id: string) => (await sql("select * from commands where scope = $1 and id = $2", [scope, id]))[0]!;
const proposal = async (scope: string, id: string) => (await sql("select * from sell_proposals where scope = $1 and id = $2", [scope, id]))[0]!;

describe("console.commands 执行（plan 4.6）", () => {
  it("同意卖出：确认时价格取确认报价，绑定股数、价格下限和有效期；核验后那一条建议记下担保它的指令；重跑不变", async () => {
    const scope = "e2e-console-exec-sell";
    const id = await seedProposal(scope, "R4:one");
    await seedQuote(scope);
    const r = await submit(scope, { kind: "sell", target: id, payload: { proposalId: id }, code: codeAt() });
    if (!r.ok) throw new Error(r.reason);
    const cmd = await command(scope, r.commandId);
    expect(cmd).toMatchObject({ kind: "sell", target: id, verify_status: "pending", produced_by: "console.web" });
    const payload = cmd.payload as Row;
    expect(payload).toMatchObject({ proposalId: id, shares: "32", priceFloor: "2.94", confirmedPrice: "3" });
    expect(payload.expiresAt).toBe(nextSessionEnd(new Date(String(cmd.submitted_at))).toISOString());

    expect((await job.run(ctx(scope))).status).toBe("ok");
    expect(await command(scope, r.commandId)).toMatchObject({ verify_status: "verified", exec_status: "pending" });
    const p = await proposal(scope, id);
    expect(p).toMatchObject({ status: "confirmed", command_id: r.commandId });
    expect(Number(p.confirmed_price)).toBe(3);
    expect(Number(p.price_floor)).toBe(2.94);

    await job.run(ctx(scope));
    expect(await sql("select id from sell_proposals where scope = $1 and command_id = $2", [scope, r.commandId])).toHaveLength(1);
    expect(await command(scope, r.commandId)).toMatchObject({ exec_status: "pending" });
    expect(await sql("select 1 from command_secrets where scope = $1", [scope])).toEqual([]);
  });

  it("报价超过 2 分钟：不能确认卖出，什么都不写", async () => {
    const scope = "e2e-console-exec-stale";
    const id = await seedProposal(scope, "R4:stale");
    await seedQuote(scope, new Date(Date.now() - 10 * 60_000));
    expect(await submit(scope, { kind: "sell", target: id, payload: { proposalId: id }, code: codeAt() })).toMatchObject({ ok: false, status: 409, reason: "quote-stale" });
    expect(await sql("select 1 from commands where scope = $1", [scope])).toEqual([]);
  });

  it("稍后、拒绝：不要动态码，建议状态随之改变，指令记已执行", async () => {
    const scope = "e2e-console-exec-later";
    const a = await seedProposal(scope, "R4:a");
    const b = await seedProposal(scope, "R4:b");
    const later = await submit(scope, { kind: "later", target: a, payload: { proposalId: a } });
    const reject = await submit(scope, { kind: "reject", target: b, payload: { proposalId: b } });
    if (!later.ok || !reject.ok) throw new Error("submit failed");
    await job.run(ctx(scope));
    expect((await proposal(scope, a)).status).toBe("later");
    expect((await proposal(scope, b)).status).toBe("rejected");
    expect(await command(scope, later.commandId)).toMatchObject({ verify_status: "verified", exec_status: "done" });
    expect(await command(scope, reject.commandId)).toMatchObject({ verify_status: "verified", exec_status: "done" });
  });

  it("主动卖出：超过持仓拒绝；核验后由 console.commands 建一条已确认的建议，内容与指令一致；重跑不建第二条", async () => {
    const scope = "e2e-console-exec-manual";
    await sql("insert into system_state (scope, produced_by, mode, updated_by) values ($1, 'fixture', 'live', 'fixture')", [scope]);
    await seedPosition(scope);
    await seedQuote(scope);
    expect(await submit(scope, { kind: "manual-sell", target: null, payload: { tier: "scout-1", shares: "33" }, code: codeAt() })).toMatchObject({ ok: false, status: 400, reason: "exceeds-position" });
    // 带上页面展示的价格下限（报价 3.00 的 98%，审查 r1 F2）。
    const r = await submit(scope, { kind: "manual-sell", target: null, payload: { tier: "scout-1", shares: "10", priceFloor: "2.94" }, code: codeAt() });
    if (!r.ok) throw new Error(r.reason);
    expect(await sql("select 1 from sell_proposals where scope = $1", [scope])).toEqual([]);
    const first = await job.run(ctx(scope));
    expect(first).toMatchObject({ status: "ok", details: { execute: { confirmed: 1 } } });
    await job.run(ctx(scope));
    const manual = await sql("select * from sell_proposals where scope = $1 and source = 'manual'", [scope]);
    expect(manual).toHaveLength(1);
    const cmd = await command(scope, r.commandId);
    const payload = cmd.payload as Row;
    expect(manual[0]).toMatchObject({ tier: "scout-1", status: "confirmed", command_id: r.commandId, produced_by: "console.commands" });
    expect(Number(manual[0]!.shares)).toBe(10);
    expect(Number(manual[0]!.confirmed_price)).toBe(Number(payload.confirmedPrice));
    expect(Number(manual[0]!.price_floor)).toBe(Number(payload.priceFloor));
    expect(new Date(String(manual[0]!.valid_until)).toISOString()).toBe(String(payload.expiresAt));
    expect(cmd).toMatchObject({ verify_status: "verified", exec_status: "pending" });
  });

  it("恢复：要动态码；核验后恢复为正常，红线记为已知晓", async () => {
    const scope = "e2e-console-exec-resume";
    const at = new Date(Date.now() - 3_600_000).toISOString();
    await sql(
      `insert into system_state (scope, produced_by, mode, pause_level, pause_reasons, updated_by) values ($1, 'fixture', 'live', 'all', $2::jsonb, 'fixture')`,
      [scope, JSON.stringify([{ level: "buy", reason: "R4 新的可转债公告", at, flag: "R4", basis: "0001899123-27-000022" }])],
    );
    const seen = await tdb.as("test_web", async (db) => pauseSnapshot((await readState(db, scope))!), { viewer: "owner" });
    expect(await submit(scope, { kind: "resume", target: null, payload: { pauseSnapshot: seen } })).toMatchObject({ ok: false, reason: "code-format" });
    const r = await submit(scope, { kind: "resume", target: null, payload: { pauseSnapshot: seen }, code: codeAt() });
    if (!r.ok) throw new Error(r.reason);
    expect((await command(scope, r.commandId)).payload).toEqual({ pauseSnapshot: seen, pauseSeenAt: at });
    await job.run(ctx(scope));
    const [state] = await sql("select * from system_state where scope = $1", [scope]);
    expect(state).toMatchObject({ pause_level: "none" });
    expect(JSON.stringify(state!.acknowledged_flags)).toContain("0001899123-27-000022");
    expect(await command(scope, r.commandId)).toMatchObject({ verify_status: "verified", exec_status: "done" });
  });

  it("核验途中中断（领到之后、写完提交之前）整体回滚；再跑结果和没中断一样", async () => {
    const scope = "e2e-console-exec-crash";
    const id = await seedProposal(scope, "R4:crash");
    await seedQuote(scope);
    const r = await submit(scope, { kind: "sell", target: id, payload: { proposalId: id }, code: codeAt() });
    if (!r.ok) throw new Error(r.reason);
    for (const point of ["console.commands.after-claim", "console.commands.after-verify-writes"]) {
      await expect(job.run(ctx(scope, point))).rejects.toBeInstanceOf(SimulatedCrash);
      expect(await command(scope, r.commandId)).toMatchObject({ verify_status: "pending" });
      expect(await sql("select 1 from totp_uses where scope = $1", [scope])).toEqual([]);
      expect(await sql("select 1 from command_secrets where scope = $1", [scope])).toHaveLength(1);
      expect(await sql("select 1 from totp_locks where scope = $1 and failures > 0", [scope])).toEqual([]);
    }
    await job.run(ctx(scope));
    expect(await command(scope, r.commandId)).toMatchObject({ verify_status: "verified" });
    expect((await proposal(scope, id)).status).toBe("confirmed");
    expect(await sql("select command_id from totp_uses where scope = $1", [scope])).toEqual([{ command_id: r.commandId }]);
  });

  // 两轮真正并发（咨询锁 + totp_uses 唯一约束）要两条连接，PGlite 只有一条；这里按先后跑两轮核对结果，并发由锁定用例 console:totp-replay 在 CI 上验。
  it("两条指令用同一个码：只有一条有效，另一条被拒并写明原因；再跑一轮不变", async () => {
    const scope = "e2e-console-exec-race";
    const a = await seedProposal(scope, "R4:ra");
    const b = await seedProposal(scope, "R4:rb");
    await seedQuote(scope);
    const code = codeAt();
    const ra = await submit(scope, { kind: "sell", target: a, payload: { proposalId: a }, code });
    const rb = await submit(scope, { kind: "sell", target: b, payload: { proposalId: b }, code });
    if (!ra.ok || !rb.ok) throw new Error("submit failed");
    await job.run(ctx(scope));
    await job.run(ctx(scope));
    const statuses = [(await command(scope, ra.commandId)).verify_status, (await command(scope, rb.commandId)).verify_status];
    expect(statuses).toEqual(["verified", "failed"]);
    expect((await command(scope, rb.commandId)).reason).toBe("code-reused");
    expect(await sql("select 1 from totp_uses where scope = $1", [scope])).toHaveLength(1);
    expect(await sql("select 1 from command_secrets where scope = $1", [scope])).toEqual([]);
  });
});
