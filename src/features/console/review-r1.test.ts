import { Secret, TOTP } from "otpauth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { jobs } from "./jobs";
import { readSellPage, readStatus } from "./read";
import { insertCommand, type SubmitInput } from "./submit";

// PR #70 审查 r1 的三条必修（docs/decisions/console.md C17）在 PGlite 上走一遍。合成密钥、合成地址，只在单元测试里用。
const totp = new TOTP({ secret: Secret.fromBase32("JBSWY3DPEHPK3PXP"), digits: 6, period: 30, algorithm: "SHA1" });
type Row = Record<string, unknown>;
let tdb: TestDb;
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

const sql = <T extends Row = Row>(text: string, params: unknown[] = []) => tdb.as("test_migrator", async (q) => (await q.query<T>(text, params)).rows);
const web = <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_web", fn, { viewer: "owner" });
const submit = (scope: string, input: SubmitInput) => web((db) => insertCommand(db, scope, input));
const written = async (scope: string) => ({
  commands: (await sql("select 1 from commands where scope = $1", [scope])).length,
  secrets: (await sql("select 1 from command_secrets where scope = $1", [scope])).length,
});
const runJob = (scope: string) => {
  const now = new Date();
  const ctx: JobContext = {
    scope, cycleId: `unit-${now.getTime()}`, now, clock: { now: () => now }, adapters: {} as JobContext["adapters"], rules: loadRules(),
    db: <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { viewer: "system" }),
    fault: () => undefined, totpSecret: () => "JBSWY3DPEHPK3PXP", ensureRunnerLock: async () => true, scenario: null,
  };
  return jobs.find((j) => j.name === "console.commands")!.run(ctx);
};

describe("F1 付款单指令按付款单当前版本和状态校验", () => {
  const payout = async (scope: string, status: string, previousId: string | null = null) =>
    (await sql<{ id: string }>(
      `insert into payouts (scope, produced_by, version, previous_id, kind, redemption_id, payout_address, chain_id, usdc_contract, amount, status)
       values ($1, 'fixture', $2, $3, 'redemption', gen_random_uuid(), $4, 8453, $5, 120, $6) returning id`,
      [scope, previousId ? 2 : 1, previousId, "0x" + "c3".repeat(20), "0x" + "a1".repeat(20), status],
    ))[0]!.id;
  let n = 0;
  const tx = () => "0x" + (++n).toString(16).padStart(64, "0");
  const proof = (scope: string, id: string, code = "000000") => submit(scope, { kind: "payout-proof", target: id, payload: { payoutId: id, txHash: tx() }, code });
  const readdress = (scope: string, id: string, code = "000000") =>
    submit(scope, { kind: "payout-readdress", target: id, payload: { payoutId: id, newAddress: "0x" + "c9".repeat(20) }, code });
  const settle = (scope: string, id: string, code = "000000") => submit(scope, { kind: "settle-manually", target: id, payload: { payoutId: id, reason: "合成原因" }, code });

  it("冻结单不收付款凭证、只有冻结单能改址、只有多付单能人工结清；拒绝时指令和动态码都不写", async () => {
    const scope = "e2e-console-r1-payout-status";
    const ids = Object.fromEntries(await Promise.all(["pending", "frozen", "overpaid", "paid", "awaiting_chain", "settled"].map(async (s) => [s, await payout(scope, s)] as const)));
    const changed = { ok: false, status: 409, reason: "payout-changed" };
    for (const s of ["frozen", "overpaid", "paid", "awaiting_chain", "settled"]) expect(await proof(scope, ids[s]!), `proof ${s}`).toMatchObject(changed);
    for (const s of ["pending", "overpaid", "paid", "awaiting_chain", "settled"]) expect(await readdress(scope, ids[s]!), `readdress ${s}`).toMatchObject(changed);
    for (const s of ["pending", "frozen", "paid", "awaiting_chain", "settled"]) expect(await settle(scope, ids[s]!), `settle ${s}`).toMatchObject(changed);
    expect(await written(scope)).toEqual({ commands: 0, secrets: 0 });
    expect((await proof(scope, ids.pending!)).ok).toBe(true);
    expect((await readdress(scope, ids.frozen!)).ok).toBe(true);
    expect((await settle(scope, ids.overpaid!)).ok).toBe(true);
    expect(await written(scope)).toEqual({ commands: 3, secrets: 3 });
    // 指令带上提交时核对过的付款单版本，执行方可以再比一次。
    const payloads = await sql<{ payload: Row }>("select payload from commands where scope = $1", [scope]);
    expect(payloads.map((r) => r.payload.payoutVersion)).toEqual(["1", "1", "1"]);
  });

  it("已被新版本取代的旧版本（作废留痕）不收任何付款单指令", async () => {
    const scope = "e2e-console-r1-payout-version";
    const old = await payout(scope, "frozen");
    await payout(scope, "pending", old);
    expect(await readdress(scope, old)).toMatchObject({ ok: false, status: 409, reason: "payout-changed" });
    expect(await written(scope)).toEqual({ commands: 0, secrets: 0 });
  });

  it("提交之后、核验之前付款单状态变了：runner 核验时再复核，不放行，也不算动态码连错", async () => {
    const scope = "e2e-console-r1-payout-runner";
    const frozen = await payout(scope, "frozen");
    const r = await readdress(scope, frozen, totp.generate());
    if (!r.ok) throw new Error(r.reason);
    await sql("update payouts set status = 'pending' where id = $1", [frozen]);
    await runJob(scope);
    expect((await sql("select verify_status, exec_status, reason from commands where id = $1", [r.commandId]))[0]).toEqual({ verify_status: "failed", exec_status: "skipped", reason: "payout-changed" });
    expect(await sql("select 1 from command_secrets where scope = $1", [scope])).toHaveLength(0);
    expect(await sql("select failures from totp_locks where scope = $1 and failures > 0", [scope])).toHaveLength(0);
  });

  it("状态没变的照常核验通过", async () => {
    const scope = "e2e-console-r1-payout-runner-ok";
    const over = await payout(scope, "overpaid");
    const r = await settle(scope, over, totp.generate());
    if (!r.ok) throw new Error(r.reason);
    await runJob(scope);
    expect((await sql("select verify_status from commands where id = $1", [r.commandId]))[0]).toEqual({ verify_status: "verified" });
  });
});

describe("F2 主动卖出绑定页面展示的价格下限", () => {
  async function seedQuote(scope: string, price: string) {
    await sql(
      `insert into job_runs (scope, produced_by, cycle_id, job, status, details, started_at, finished_at)
       values ($1, 'fixture', $2, 'trading.reconcile', 'ok', $3::jsonb, clock_timestamp(), clock_timestamp())`,
      [scope, `quote-${price}`, JSON.stringify({ confirmQuote: { price, capturedAt: new Date(Date.now() - 1000).toISOString(), source: "fixture-synthetic" } })],
    );
  }
  async function seedPosition(scope: string) {
    const order = (await sql<{ id: string }>(
      `insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status, fee)
       values ($1, 'fixture', 'scout-1', 1, 'scout-1-1-0000000000000000000000000', 'BUY', 'buy', 3.06, 32, 'filled', 0.17) returning id`,
      [scope],
    ))[0]!.id;
    await sql(
      `insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at)
       values ($1, 'fixture', 'exec-scout', $2, 'scout-1-1', 32, 3.05, now() - interval '10 days')`,
      [scope, order],
    );
  }
  const manual = (scope: string, priceFloor?: string) =>
    submit(scope, { kind: "manual-sell", target: null, payload: { tier: "scout-1", shares: "10", ...(priceFloor ? { priceFloor } : {}) }, code: totp.generate() });

  it("页面看到 3.00（下限 2.94）后报价跌到 2.50：409，不写指令；页面刷新后看到新下限，确认后用新下限", async () => {
    const scope = "e2e-console-r1-manual-floor";
    await seedPosition(scope);
    await seedQuote(scope, "3.00");
    const seen = await web((db) => readSellPage(db, scope));
    expect([seen.reference, seen.referenceFloor]).toEqual(["3.00", "2.94"]);
    await seedQuote(scope, "2.50");
    expect(await manual(scope, seen.referenceFloor!)).toMatchObject({ ok: false, status: 409, reason: "floor-changed" });
    // 没带页面上的下限（旧页面）也不收：要求看过再确认。
    expect(await manual(scope)).toMatchObject({ ok: false, status: 409, reason: "floor-changed" });
    expect(await written(scope)).toEqual({ commands: 0, secrets: 0 });
    const again = await web((db) => readSellPage(db, scope));
    expect(again.referenceFloor).toBe("2.45");
    const ok = await manual(scope, again.referenceFloor!);
    if (!ok.ok) throw new Error(ok.reason);
    const [cmd] = await sql<{ payload: Row }>("select payload from commands where id = $1", [ok.commandId]);
    expect(cmd!.payload).toMatchObject({ priceFloor: "2.45", confirmedPrice: "2.5" });
  });

  it("报价上涨：下限只会更高，用这一刻的价格和下限，不低于页面看到的", async () => {
    const scope = "e2e-console-r1-manual-up";
    await seedPosition(scope);
    await seedQuote(scope, "3.00");
    const seen = (await web((db) => readSellPage(db, scope))).referenceFloor!;
    await seedQuote(scope, "3.20");
    const ok = await manual(scope, seen);
    if (!ok.ok) throw new Error(ok.reason);
    const [cmd] = await sql<{ payload: Row }>("select payload from commands where id = $1", [ok.commandId]);
    expect(cmd!.payload).toMatchObject({ priceFloor: "3.14", confirmedPrice: "3.2" });
  });
});

describe("F3 首页的暂停状态与待执行暂停指令取自同一快照", () => {
  /** 在网页事务里第一次读到 system_state 之后，模拟 runner 在中间落实全停并把暂停指令标为已执行（另一个事务在两次查询之间提交）。 */
  const racing = (db: Queryable, scope: string): Queryable => {
    let fired = false;
    return {
      async query(text, params) {
        const r = await db.query(text, params);
        if (!fired && /system_state/.test(text)) {
          fired = true;
          await db.query("reset role");
          await db.query("update system_state set pause_level = 'all', pause_reasons = $2::jsonb where scope = $1", [scope, JSON.stringify([{ level: "all", reason: "发起人暂停全部交易", at: new Date().toISOString() }])]);
          await db.query("update commands set verify_status = 'verified', verified_at = now(), exec_status = 'done', executed_at = now() where scope = $1 and kind = 'pause'", [scope]);
          await db.query("set local role test_web");
        }
        return r as never;
      },
    };
  };

  it("暂停指令在两次查询之间被落实：首页仍按全停显示，不显示正常", async () => {
    const scope = "e2e-console-r1-home-snapshot";
    await sql("insert into system_state (scope, produced_by, updated_by) values ($1, 'fixture', 'fixture')", [scope]);
    await sql("insert into commands (scope, produced_by, kind, payload, submitted_at) values ($1, 'console.web', 'pause', '{}'::jsonb, now())", [scope]);
    const data = await web((db) => readStatus(racing(db, scope), scope));
    // 读到的是同一快照：状态 none 时一定还看得到那条待执行的暂停指令。
    expect(data.pendingPause ? "all" : data.state?.pauseLevel).toBe("all");
    expect(data.effective).toBe("all");
  });

  it("没有状态行：实际生效级别读不出（页面显示无法判断，下单入口按全停）", async () => {
    const scope = "e2e-console-r1-home-missing";
    const data = await web((db) => readStatus(db, scope));
    expect([data.state, data.effective, data.pendingPause]).toEqual([null, null, false]);
  });
});
