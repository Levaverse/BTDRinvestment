import { Secret, TOTP } from "otpauth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { jobs } from "./jobs";
import { insertCommand, type SubmitInput } from "./submit";

// PR #70 审查 r2 的三条必修（docs/decisions/console.md C18）在 PGlite 上走一遍。合成密钥、合成地址，只在单元测试里用。
const SECRET = "JBSWY3DPEHPK3PXP";
const totp = new TOTP({ secret: Secret.fromBase32(SECRET), digits: 6, period: 30, algorithm: "SHA1" });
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
const runJob = (scope: string, name = "console.commands", now = new Date()) => {
  const ctx: JobContext = {
    scope, cycleId: `unit-${now.getTime()}`, now, clock: { now: () => now }, adapters: {} as JobContext["adapters"], rules: loadRules(),
    db: <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { viewer: "system" }),
    fault: () => undefined, totpSecret: () => SECRET, ensureRunnerLock: async () => true, scenario: null,
  };
  return jobs.find((j) => j.name === name)!.run(ctx);
};
const commandRow = async (id: string) => (await sql("select verify_status, exec_status, reason from commands where id = $1", [id]))[0];

describe("F1 凭证没核销的金额不符：未换版的付款单可以更正凭证", () => {
  let n = 0;
  const tx = () => "0x" + (0xf1000 + ++n).toString(16).padStart(64, "0");
  const mismatch = async (scope: string, reason: string, opts: { txHash?: string; previousId?: string } = {}) =>
    (await sql<{ id: string }>(
      `insert into payouts (scope, produced_by, version, previous_id, kind, redemption_id, payout_address, chain_id, usdc_contract, amount, status, mismatch_reason, tx_hash)
       values ($1, 'fixture', 1, $2, 'redemption', gen_random_uuid(), $3, 8453, $4, 120, 'mismatch', $5, $6) returning id`,
      [scope, opts.previousId ?? null, "0x" + "c3".repeat(20), "0x" + "a1".repeat(20), reason, opts.txHash ?? null],
    ))[0]!.id;
  const proof = (scope: string, id: string, txHash = tx(), code = "000000") => submit(scope, { kind: "payout-proof", target: id, payload: { payoutId: id, txHash }, code });

  it("收款地址、链、币种不对、早于付款单、读不出的（不核销）：收下正确的交易编号，带上付款单版本", async () => {
    const scope = "e2e-console-r2-proof-fix";
    for (const reason of ["wrong-address", "wrong-chain", "wrong-token", "before-sheet", "unreadable"]) {
      const id = await mismatch(scope, reason);
      const r = await proof(scope, id);
      expect(r, reason).toMatchObject({ ok: true });
    }
    const payloads = await sql<{ payload: Row }>("select payload from commands where scope = $1", [scope]);
    expect(payloads.map((p) => p.payload.payoutVersion)).toEqual(["1", "1", "1", "1", "1"]);
    expect(await written(scope)).toEqual({ commands: 5, secrets: 5 });
  });

  it("少付（已核销、差额走补付单）和已被换版的不收；拒绝时指令和动态码都不写", async () => {
    const scope = "e2e-console-r2-proof-closed";
    const short = await mismatch(scope, "short", { txHash: tx() });
    // follow 按差额生成的补付单以原单为上一版本（W-29）。
    await sql(
      `insert into payouts (scope, produced_by, version, previous_id, kind, redemption_id, payout_address, chain_id, usdc_contract, amount, status)
       values ($1, 'fixture', 1, $2, 'topup', gen_random_uuid(), $3, 8453, $4, 0.01, 'pending')`,
      [scope, short, "0x" + "c3".repeat(20), "0x" + "a1".repeat(20)],
    );
    const replaced = await mismatch(scope, "wrong-address");
    await mismatch(scope, "wrong-address", { previousId: replaced });
    expect(await proof(scope, short)).toMatchObject({ ok: false, status: 409, reason: "payout-changed" });
    expect(await proof(scope, replaced)).toMatchObject({ ok: false, status: 409, reason: "payout-changed" });
    expect(await written(scope)).toEqual({ commands: 0, secrets: 0 });
  });

  it("更正提交后 runner 核验时复核仍放行（不当成付款单变了）", async () => {
    const scope = "e2e-console-r2-proof-runner";
    const id = await mismatch(scope, "wrong-chain");
    const r = await proof(scope, id, tx(), totp.generate());
    if (!r.ok) throw new Error(r.reason);
    await runJob(scope);
    expect(await commandRow(r.commandId)).toEqual({ verify_status: "verified", exec_status: "pending", reason: null });
  });
});

describe("F2 runner 停跑超过两小时：核验时先判动态码存放期限", () => {
  const TWO_HOURS = 2 * 60 * 60 * 1000;
  const endFollow = (scope: string, at: Date) => submit(scope, { kind: "end-follow", target: null, payload: {}, code: totp.generate({ timestamp: at.getTime() }) });
  /** 把指令和存下的码一起挪到 age 毫秒之前（码在提交那一刻是对的）。 */
  const age = async (id: string, ms: number) => {
    await sql("update commands set submitted_at = submitted_at - make_interval(secs => $2) where id = $1", [id, ms / 1000]);
    await sql("update command_secrets set created_at = created_at - make_interval(secs => $2) where command_id = $1", [id, ms / 1000]);
  };

  it("码存了超过两小时：按正常顺序恢复（先核验、后清理），记过期、跳过执行、删码，不占周期", async () => {
    const scope = "e2e-console-r2-code-age";
    const back = TWO_HOURS + 60_000;
    const r = await endFollow(scope, new Date(Date.now() - back));
    if (!r.ok) throw new Error(r.reason);
    await age(r.commandId, back);
    await runJob(scope, "console.commands");
    await runJob(scope, "console.codes-cleanup");
    expect(await commandRow(r.commandId)).toEqual({ verify_status: "expired", exec_status: "skipped", reason: "code-cleaned-up" });
    expect(await sql("select 1 from command_secrets where scope = $1", [scope])).toHaveLength(0);
    expect(await sql("select 1 from totp_uses where scope = $1", [scope])).toHaveLength(0);
    expect(await sql("select failures from totp_locks where scope = $1 and failures > 0", [scope])).toHaveLength(0);
  });

  it("没到两小时的照旧按提交时刻验码（runner 晚了 1 小时 50 分仍通过）", async () => {
    const scope = "e2e-console-r2-code-fresh";
    const back = TWO_HOURS - 10 * 60_000;
    const r = await endFollow(scope, new Date(Date.now() - back));
    if (!r.ok) throw new Error(r.reason);
    await age(r.commandId, back);
    await runJob(scope);
    expect(await commandRow(r.commandId)).toMatchObject({ verify_status: "verified", reason: null });
  });

  it("没配动态码密钥时过期的码也照样记过期、删码", async () => {
    const scope = "e2e-console-r2-code-age-nosecret";
    const back = TWO_HOURS + 60_000;
    const r = await endFollow(scope, new Date(Date.now() - back));
    if (!r.ok) throw new Error(r.reason);
    await age(r.commandId, back);
    const now = new Date();
    const ctx: JobContext = {
      scope, cycleId: `unit-${now.getTime()}`, now, clock: { now: () => now }, adapters: {} as JobContext["adapters"], rules: loadRules(),
      db: <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { viewer: "system" }),
      fault: () => undefined, totpSecret: () => null, ensureRunnerLock: async () => true, scenario: null,
    };
    await jobs.find((j) => j.name === "console.commands")!.run(ctx);
    expect(await commandRow(r.commandId)).toEqual({ verify_status: "expired", exec_status: "skipped", reason: "code-cleaned-up" });
    expect(await sql("select 1 from command_secrets where scope = $1", [scope])).toHaveLength(0);
  });
});

describe("F3 已转入子账户：target 与 payload.claimId 都要显式给出同一个登记编号", () => {
  const claim = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
  const other = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d";
  const movedIn = (scope: string, target: unknown, payload: Row) => submit(scope, { kind: "moved-in", target, payload: { binanceTxId: "bn-synthetic-1", ...payload }, code: "000000" });

  it("缺 target、缺 payload.claimId、两处不一致、不是 UUID：400，不写指令和动态码", async () => {
    const scope = "e2e-console-r2-moved-in";
    expect(await movedIn(scope, null, { claimId: claim })).toMatchObject({ ok: false, status: 400, reason: "claim-required" });
    expect(await movedIn(scope, undefined, { claimId: claim })).toMatchObject({ ok: false, status: 400, reason: "claim-required" });
    expect(await movedIn(scope, claim, {})).toMatchObject({ ok: false, status: 400, reason: "claim-required" });
    expect(await movedIn(scope, claim, { claimId: other })).toMatchObject({ ok: false, status: 400, reason: "claim-mismatch" });
    expect(await movedIn(scope, "c", { claimId: "c" })).toMatchObject({ ok: false, status: 400, reason: "claim-required" });
    expect(await written(scope)).toEqual({ commands: 0, secrets: 0 });
    const ok = await movedIn(scope, claim, { claimId: claim });
    expect(ok).toMatchObject({ ok: true });
    expect(await written(scope)).toEqual({ commands: 1, secrets: 1 });
  });
});
