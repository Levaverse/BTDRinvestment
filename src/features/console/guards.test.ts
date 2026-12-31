import { Secret, TOTP } from "otpauth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { transition } from "@/lib/state/system-state";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { jobs } from "./jobs";
import { pauseSnapshot } from "./pause-snapshot";
import { readProposal, readState } from "./read";
import { insertCommand, RATE_MAX, type SubmitInput } from "./submit";

// 审查意见 F2、F3、F6、F7（docs/decisions/console.md C12）在数据库上走一遍。合成密钥，只在单元测试里用。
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
const count = async (scope: string) => (await sql("select 1 from commands where scope = $1", [scope])).length;
const runJob = (scope: string) => {
  const now = new Date();
  const ctx: JobContext = {
    scope, cycleId: `unit-${now.getTime()}`, now, clock: { now: () => now }, adapters: {} as JobContext["adapters"], rules: loadRules(),
    db: <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { viewer: "system" }),
    fault: () => undefined, totpSecret: () => "JBSWY3DPEHPK3PXP", ensureRunnerLock: async () => true, scenario: null,
  };
  return jobs.find((j) => j.name === "console.commands")!.run(ctx);
};

async function seedQuote(scope: string, price: string) {
  await sql(
    `insert into job_runs (scope, produced_by, cycle_id, job, status, details, started_at, finished_at)
     values ($1, 'fixture', $2, 'trading.reconcile', 'ok', $3::jsonb, clock_timestamp(), clock_timestamp())`,
    [scope, `quote-${price}`, JSON.stringify({ confirmQuote: { price, capturedAt: new Date(Date.now() - 1000).toISOString(), source: "fixture-synthetic" } })],
  );
}

describe("没有价格下限的建议（W-21 voidAndReask，F2）", () => {
  it("页面给出候选下限；没带、或报价变了就要求重新看过；一致时能确认，下限写进建议", async () => {
    const scope = "e2e-console-guard-floor";
    const id = (await sql<{ id: string }>(
      `insert into sell_proposals (scope, produced_by, source, tier, shares, reason, reason_key, price_floor, valid_until, status)
       values ($1, 'fixture', 'rules', 'scout-1', 32, 'R4', 'R4:x', null, now() + interval '20 hours', 'open') returning id`,
      [scope],
    ))[0]!.id;
    const page = () => web((db) => readProposal(db, scope, id));
    const sell = (priceFloor?: string) => submit(scope, { kind: "sell", target: id, payload: { proposalId: id, ...(priceFloor ? { priceFloor } : {}) }, code: totp.generate() });
    expect((await page()).candidateFloor).toBeNull();
    expect(await sell("2.94")).toMatchObject({ ok: false, status: 409, reason: "no-confirm-quote" });
    await seedQuote(scope, "3.00");
    const seen = (await page()).candidateFloor;
    expect(seen).toBe("2.94");
    expect(await sell()).toMatchObject({ ok: false, status: 409, reason: "floor-changed" });
    await seedQuote(scope, "2.50");
    expect(await sell(seen!)).toMatchObject({ ok: false, status: 409, reason: "floor-changed" });
    expect(await count(scope)).toBe(0);
    const again = (await page()).candidateFloor!;
    expect(again).toBe("2.45");
    const ok = await sell(again);
    expect(ok.ok).toBe(true);
    await runJob(scope);
    const [p] = await sql("select * from sell_proposals where scope = $1", [scope]);
    expect(p).toMatchObject({ status: "confirmed" });
    expect([Number(p!.price_floor), Number(p!.confirmed_price)]).toEqual([2.45, 2.5]);
  });
});

describe("恢复只解除发起人看过的原因（F6）", () => {
  const redFlag = (scope: string, basis: string, now: Date) =>
    tdb.as("test_worker", (db) => transition(db, { kind: "pause", scope, level: "buy", reason: "R4 新公告", actor: "auto", flag: "R4", basis, producedBy: "rules.red-flags", now }), { viewer: "system" });
  const snapshot = (scope: string) => web(async (db) => pauseSnapshot((await readState(db, scope))!));
  const state = async (scope: string) => (await sql("select pause_level, acknowledged_flags from system_state where scope = $1", [scope]))[0]!;
  const resume = (scope: string, pauseSnapshot?: string) => submit(scope, { kind: "resume", target: null, payload: pauseSnapshot ? { pauseSnapshot } : {}, code: totp.generate() });

  it("打开页面之后、提交之前来了新红线：拒绝，不写指令；重新看过就能恢复", async () => {
    const scope = "e2e-console-guard-resume-page";
    await redFlag(scope, "basis-1", new Date(Date.now() - 3_600_000));
    const seen = await snapshot(scope);
    await redFlag(scope, "basis-2", new Date(Date.now() - 60_000));
    expect(await resume(scope, seen)).toMatchObject({ ok: false, status: 409, reason: "pause-changed" });
    expect(await resume(scope)).toMatchObject({ ok: false, status: 409, reason: "pause-changed" });
    expect(await count(scope)).toBe(0);
    expect((await resume(scope, await snapshot(scope))).ok).toBe(true);
    await runJob(scope);
    expect((await state(scope)).pause_level).toBe("none");
    expect(await state(scope)).toMatchObject({ acknowledged_flags: [{ basis: "basis-1" }, { basis: "basis-2" }] });
  });

  it("提交之后才写进来、时刻却早于提交的新红线：不恢复，也不记成已知晓", async () => {
    const scope = "e2e-console-guard-resume-late";
    await redFlag(scope, "basis-1", new Date(Date.now() - 3_600_000));
    const r = await resume(scope, await snapshot(scope));
    if (!r.ok) throw new Error(r.reason);
    await redFlag(scope, "basis-2", new Date(Date.now() - 60_000));
    await runJob(scope);
    expect(await state(scope)).toMatchObject({ pause_level: "buy", acknowledged_flags: [] });
    expect((await sql("select verify_status, exec_status, reason from commands where id = $1", [r.commandId]))[0]).toEqual({ verify_status: "verified", exec_status: "failed", reason: "pause-changed" });
  });
});

describe("付款凭证的交易编号（F3）", () => {
  it("还在处理的编号再提交，另给原因；核验没过之后可以再交", async () => {
    const scope = "e2e-console-guard-tx";
    const [a, b] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const proof = (target: string) => submit(scope, { kind: "payout-proof", target, payload: { payoutId: target, txHash: "0x" + "d9".repeat(32) }, code: "000000" });
    const first = await proof(a);
    if (!first.ok) throw new Error(first.reason);
    expect(await proof(b)).toMatchObject({ ok: false, status: 409, reason: "tx-in-flight" });
    await sql("update commands set verify_status = 'failed', exec_status = 'skipped' where id = $1", [first.commandId]);
    expect((await proof(b)).ok).toBe(true);
  });
});

describe("提交频率（F7）", () => {
  it("一分钟到上限后拒绝，不写指令也不存码；紧急暂停照样能提交；过了一分钟恢复", async () => {
    const scope = "e2e-console-guard-rate";
    const end = () => submit(scope, { kind: "end-follow", target: null, payload: {}, code: "000000" });
    for (let i = 0; i < RATE_MAX; i++) expect((await end()).ok).toBe(true);
    expect(await end()).toMatchObject({ ok: false, status: 429, reason: "too-many-requests" });
    expect(await count(scope)).toBe(RATE_MAX);
    expect(await sql("select 1 from command_secrets where scope = $1", [scope])).toHaveLength(RATE_MAX);
    expect((await submit(scope, { kind: "pause", target: null, payload: {} })).ok).toBe(true);
    await sql("update commands set submitted_at = submitted_at - interval '2 minutes' where scope = $1", [scope]);
    expect((await end()).ok).toBe(true);
  });
});
