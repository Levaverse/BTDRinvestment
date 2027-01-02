import { Secret, TOTP } from "otpauth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toCommand } from "@/lib/contracts/command";
import type { Queryable } from "@/lib/db/types";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { executeOne } from "./execute";
import { jobs } from "./jobs";
import { readControls, readPayouts } from "./read";
import { SnapshotUnstable } from "./snapshot";
import { insertCommand, type SubmitInput } from "./submit";
import { payoutBoard } from "./status-guide";
import { cleanupCodes, verifyOne } from "./verify";

// PR #70 审查 r3（docs/decisions/console.md C19）在 PGlite 上走一遍：F1 付款单页、F2 凭证查重（提交与核验复核）、F3 锁次序、F4 暂停恢复页。
// "另一个事务在两次查询之间提交"按 review-r1 F3 的写法模拟：包一层 Queryable，在某条查询返回之后用迁移角色改库，再切回原角色，
// 后面的语句（read committed）就看得到这次改动。合成密钥、合成地址、合成交易编号，只在单元测试里用。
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
const worker = <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { viewer: "system" });
const submit = (scope: string, input: SubmitInput) => web((db) => insertCommand(db, scope, input));
const written = async (scope: string) => ({
  commands: (await sql("select 1 from commands where scope = $1", [scope])).length,
  secrets: (await sql("select 1 from command_secrets where scope = $1", [scope])).length,
});
const commandRow = async (id: string) => (await sql("select verify_status, exec_status, reason from commands where id = $1", [id]))[0];
const ctxOf = (scope: string, now = new Date()): JobContext => ({
  scope, cycleId: `unit-${now.getTime()}`, now, clock: { now: () => now }, adapters: {} as JobContext["adapters"], rules: loadRules(),
  db: <T,>(fn: (db: Queryable) => Promise<T>) => worker(fn),
  fault: () => undefined, totpSecret: () => SECRET, ensureRunnerLock: async () => true, scenario: null,
});
const runJob = (scope: string, name = "console.commands") => jobs.find((j) => j.name === name)!.run(ctxOf(scope));

/** 在 match 的查询返回之后，以迁移角色执行 act（模拟另一个事务在这之间提交），再切回 role。times 次之后不再插入。 */
function racing(db: Queryable, role: "test_web" | "test_worker", match: RegExp, act: (q: Queryable) => Promise<void>, times = 1): Queryable & { fired: () => number } {
  let fired = 0;
  return {
    fired: () => fired,
    async query(text, params) {
      const r = await db.query(text, params);
      if (fired < times && match.test(text)) {
        fired += 1;
        await db.query("reset role");
        await act(db);
        await db.query(`set local role ${role}`);
      }
      return r as never;
    },
  };
}

let n = 0;
const txHash = () => "0x" + (0xe3000 + ++n).toString(16).padStart(64, "0");
const pendingPayout = async (scope: string, amount = "120") =>
  (await sql<{ id: string }>(
    `insert into payouts (scope, produced_by, version, kind, redemption_id, payout_address, chain_id, usdc_contract, amount, status)
     values ($1, 'fixture', 1, 'redemption', gen_random_uuid(), $2, 8453, $3, $4, 'pending') returning id`,
    [scope, "0x" + "c3".repeat(20), "0x" + "a1".repeat(20), amount],
  ))[0]!.id;
const proof = (scope: string, id: string, tx: string, code = "000000") => submit(scope, { kind: "payout-proof", target: id, payload: { payoutId: id, txHash: tx }, code });
/** follow 核销付款单 A：付款单记已付和交易编号，它那条凭证指令记已执行（同一个事务）。 */
const settle = async (q: Queryable, payoutId: string, tx: string, commandId?: string) => {
  await q.query("update payouts set status = 'paid', tx_hash = $2 where id = $1", [payoutId, tx]);
  if (commandId) await q.query("update commands set verify_status = 'verified', verified_at = now(), exec_status = 'done', executed_at = now() where id = $1", [commandId]);
};
const PAYOUT_READ = /^select \* from payouts where scope/;

describe("F1 付款单页：付款单与在途指令同一份，待付与历史从同一份记录划分", () => {
  it("核销恰好在读付款单之后提交：整组重读，这张单只在历史里（已付），不再出现在待付、也不再给表单", async () => {
    const scope = "e2e-console-r3-page";
    const a = await pendingPayout(scope, "619");
    const tx = txHash();
    const r = await proof(scope, a, tx);
    if (!r.ok) throw new Error(r.reason);
    const data = await web(async (db) => {
      const q = racing(db, "test_web", PAYOUT_READ, (m) => settle(m, a, tx, r.commandId));
      const out = await readPayouts(q, scope);
      expect(q.fired()).toBe(1);
      return out;
    });
    const board = payoutBoard(data.payouts, data.commands, data.inFlight).filter((x) => x.payout.id === a);
    expect(board.map((x) => [x.payout.status, x.guide.group])).toEqual([["paid", "history"]]);
    expect(board[0]!.guide.actions).not.toContain("mark-paid");
    expect(data.inFlight).toEqual([]);
    expect(data.occupied.used).toContain(`8453:${tx}`);
  });

  it("一张单同一时刻只落在待付或历史一边", async () => {
    const scope = "e2e-console-r3-split";
    await pendingPayout(scope);
    const paid = await pendingPayout(scope);
    await sql("update payouts set status = 'paid', tx_hash = $2 where id = $1", [paid, txHash()]);
    const data = await web((db) => readPayouts(db, scope));
    const ids = payoutBoard(data.payouts, data.commands, data.inFlight).map((x) => x.payout.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(2);
  });

  it("一直在变、读不到稳定的一份：报错，不拿拼起来的数据显示", async () => {
    const scope = "e2e-console-r3-unstable";
    const a = await pendingPayout(scope);
    const bump = (q: Queryable) => q.query("update payouts set void_reason = null where id = $1", [a]).then(() => undefined);
    await expect(web((db) => readPayouts(racing(db, "test_web", PAYOUT_READ, bump, 100), scope))).rejects.toBeInstanceOf(SnapshotUnstable);
  });
});

describe("F2 凭证查重：付款历史与在途指令同一份；runner 核验时复核已核销编号", () => {
  it("A 的核销在查重的两次查询之间提交：B 用同一交易编号被拒 409 tx-already-used，指令和动态码都不写", async () => {
    const scope = "e2e-console-r3-submit";
    const a = await pendingPayout(scope);
    const b = await pendingPayout(scope);
    const tx = txHash();
    const ra = await proof(scope, a, tx);
    if (!ra.ok) throw new Error(ra.reason);
    const before = await written(scope);
    const rb = await web(async (db) => {
      const q = racing(db, "test_web", PAYOUT_READ, (m) => settle(m, a, tx, ra.commandId));
      const out = await insertCommand(q, scope, { kind: "payout-proof", target: b, payload: { payoutId: b, txHash: tx }, code: "000000" });
      expect(q.fired()).toBe(1);
      return out;
    });
    expect(rb).toEqual({ ok: false, status: 409, reason: "tx-already-used" });
    expect(await written(scope)).toEqual(before);
  });

  it("依据一直在变：409 snapshot-unstable，不写", async () => {
    const scope = "e2e-console-r3-submit-unstable";
    const a = await pendingPayout(scope);
    const bump = (q: Queryable) => q.query("update payouts set void_reason = null where id = $1", [a]).then(() => undefined);
    const r = await web((db) => insertCommand(racing(db, "test_web", PAYOUT_READ, bump, 100), scope, { kind: "payout-proof", target: a, payload: { payoutId: a, txHash: txHash() }, code: "000000" }));
    expect(r).toEqual({ ok: false, status: 409, reason: "snapshot-unstable" });
    expect(await written(scope)).toEqual({ commands: 0, secrets: 0 });
  });

  it("提交之后、核验之前这个编号被别的付款单核销了：核验记 failed（tx-already-used）、执行跳过、删码，不占周期", async () => {
    const scope = "e2e-console-r3-verify-used";
    const a = await pendingPayout(scope);
    const b = await pendingPayout(scope);
    const tx = txHash();
    const rb = await proof(scope, b, tx, totp.generate());
    if (!rb.ok) throw new Error(rb.reason);
    await tdb.as("test_migrator", (q) => settle(q, a, tx));
    await runJob(scope);
    expect(await commandRow(rb.commandId)).toEqual({ verify_status: "failed", exec_status: "skipped", reason: "tx-already-used" });
    expect(await sql("select 1 from command_secrets where scope = $1", [scope])).toHaveLength(0);
    expect(await sql("select 1 from totp_uses where scope = $1", [scope])).toHaveLength(0);
  });

  it("两条凭证同时待核验、用同一交易编号：先提交的放行，后提交的记 failed（tx-in-flight）", async () => {
    const scope = "e2e-console-r3-verify-race";
    const a = await pendingPayout(scope);
    const b = await pendingPayout(scope);
    const tx = txHash();
    const ra = await proof(scope, a, tx, totp.generate());
    if (!ra.ok) throw new Error(ra.reason);
    // 提交查重拦得住第二条；这里绕过提交，直接写一条后到的（模拟核验之前已经存在的两条）。
    const later = (await sql<{ id: string }>(
      "insert into commands (scope, produced_by, kind, target, payload, submitted_at) values ($1, 'console.web', 'payout-proof', $2, $3::jsonb, now() + interval '1 second') returning id",
      [scope, b, JSON.stringify({ payoutId: b, payoutVersion: "1", txHash: tx })],
    ))[0]!.id;
    await runJob(scope);
    expect(await commandRow(ra.commandId)).toMatchObject({ verify_status: "verified", exec_status: "pending" });
    expect(await commandRow(later)).toEqual({ verify_status: "failed", exec_status: "skipped", reason: "tx-in-flight" });
  });

  it("核验时复核的依据一直在变：这一条什么都不写，留到下一轮（unstable）", async () => {
    const scope = "e2e-console-r3-verify-unstable";
    const a = await pendingPayout(scope);
    const r = await proof(scope, a, txHash(), totp.generate());
    if (!r.ok) throw new Error(r.reason);
    const bump = (q: Queryable) => q.query("update payouts set void_reason = null where id = $1", [a]).then(() => undefined);
    const out = await worker((db) => verifyOne(racing(db, "test_worker", PAYOUT_READ, bump, 100), ctxOf(scope), r.commandId));
    expect(out).toBe("unstable");
    expect(await commandRow(r.commandId)).toEqual({ verify_status: "pending", exec_status: "pending", reason: null });
    expect(await written(scope)).toEqual({ commands: 1, secrets: 1 });
  });
});

describe("F3 核验、清码、执行先取同一个范围锁，再按 指令 → 动态码 的次序锁行", () => {
  const TWO_HOURS = 2 * 60 * 60 * 1000;
  /** 记下每条语句。 */
  const recording = (db: Queryable, log: string[]): Queryable => ({
    async query(text, params) {
      log.push(text.replace(/\s+/g, " ").trim());
      return db.query(text, params) as never;
    },
  });
  const SCOPE_LOCK = /^select pg_advisory_xact_lock\(hashtextextended\('console-commands:' \|\| \$1, 0\)\)$/;
  const firstIndex = (log: string[], re: RegExp) => log.findIndex((s) => re.test(s));
  const LOCK_COMMANDS = /from commands where .* for update/;
  const LOCK_SECRETS = /delete from command_secrets|from command_secrets .* for update/;
  const expired = async (scope: string) => {
    const back = TWO_HOURS + 60_000;
    const r = await submit(scope, { kind: "end-follow", target: null, payload: {}, code: totp.generate({ timestamp: Date.now() - back }) });
    if (!r.ok) throw new Error(r.reason);
    await sql("update commands set submitted_at = submitted_at - make_interval(secs => $2) where id = $1", [r.commandId, back / 1000]);
    await sql("update command_secrets set created_at = created_at - make_interval(secs => $2) where command_id = $1", [r.commandId, back / 1000]);
    return r.commandId;
  };

  it("核验与清码：第一条语句都是同一个范围锁，之后先锁指令行、再碰动态码", async () => {
    const scope = "e2e-console-r3-lock-order";
    const id = await expired(scope);
    const cleanupLog: string[] = [];
    const verifyLog: string[] = [];
    await worker((db) => cleanupCodes(recording(db, cleanupLog), scope, new Date()));
    const other = await expired(scope);
    await worker((db) => verifyOne(recording(db, verifyLog), ctxOf(scope), other));
    for (const log of [cleanupLog, verifyLog]) {
      expect(log[0]).toMatch(SCOPE_LOCK);
      const lockCmd = firstIndex(log, LOCK_COMMANDS);
      expect(lockCmd).toBeGreaterThan(0);
      // 会锁住或删掉动态码行的语句，都在锁指令行之后（清码在范围锁之后先按过期码列出编号，只读、不锁）。
      const secretLocks = log.flatMap((s, i) => (LOCK_SECRETS.test(s) ? [i] : []));
      expect(secretLocks.length).toBeGreaterThan(0);
      for (const i of secretLocks) expect(i).toBeGreaterThan(lockCmd);
    }
    expect(await commandRow(id)).toEqual({ verify_status: "expired", exec_status: "skipped", reason: "code-cleaned-up" });
    expect(await commandRow(other)).toEqual({ verify_status: "expired", exec_status: "skipped", reason: "code-cleaned-up" });
  });

  it("执行也先取同一个范围锁", async () => {
    const scope = "e2e-console-r3-exec-lock";
    await sql("insert into system_state (scope, produced_by, updated_by) values ($1, 'fixture', 'fixture')", [scope]);
    const row = (await sql("insert into commands (scope, produced_by, kind, payload, verify_status, verified_at) values ($1, 'console.web', 'pause', '{}'::jsonb, 'verified', now()) returning *", [scope]))[0]!;
    const log: string[] = [];
    const out = await worker((db) => executeOne(recording(db, log), { scope, now: new Date(), rules: loadRules() }, toCommand(scope, row)));
    expect(out.result).toBe("done");
    expect(log[0]).toMatch(SCOPE_LOCK);
  });

  it("执行前按这一刻复核：列出之后已被另一轮处理掉的指令直接跳过，不再改状态", async () => {
    const scope = "e2e-console-r3-exec-recheck";
    await sql("insert into system_state (scope, produced_by, updated_by) values ($1, 'fixture', 'fixture')", [scope]);
    const row = (await sql("insert into commands (scope, produced_by, kind, payload, verify_status, verified_at) values ($1, 'console.web', 'pause', '{}'::jsonb, 'verified', now()) returning *", [scope]))[0]!;
    await sql("update commands set exec_status = 'done', executed_at = now() where id = $1", [row.id]);
    const out = await worker((db) => executeOne(db, { scope, now: new Date(), rules: loadRules() }, toCommand(scope, row)));
    expect(out).toMatchObject({ result: "skipped", reason: "already-handled" });
    expect((await sql("select pause_level from system_state where scope = $1", [scope]))[0]).toEqual({ pause_level: "none" });
  });

  it("同一条过期记录先清码、再核验：只记一次过期，核验读到已处理（gone），不重复改、不占周期", async () => {
    const scope = "e2e-console-r3-once-a";
    const id = await expired(scope);
    expect(await worker((db) => cleanupCodes(db, scope, new Date()))).toBe(1);
    const after = await sql("select verify_status, exec_status, reason, executed_at from commands where id = $1", [id]);
    expect(await worker((db) => verifyOne(db, ctxOf(scope), id))).toBe("gone");
    expect(await worker((db) => cleanupCodes(db, scope, new Date()))).toBe(0);
    expect(await sql("select verify_status, exec_status, reason, executed_at from commands where id = $1", [id])).toEqual(after);
    expect(after[0]).toMatchObject({ verify_status: "expired", exec_status: "skipped", reason: "code-cleaned-up" });
    expect(await sql("select 1 from totp_uses where scope = $1", [scope])).toHaveLength(0);
  });

  it("同一条过期记录先核验、再清码（含再核验一轮）：只记一次过期，清码不再改它", async () => {
    const scope = "e2e-console-r3-once-b";
    const id = await expired(scope);
    expect(await worker((db) => verifyOne(db, ctxOf(scope), id))).toBe("expired");
    const after = await sql("select verify_status, exec_status, reason, executed_at from commands where id = $1", [id]);
    expect(await worker((db) => cleanupCodes(db, scope, new Date()))).toBe(0);
    expect(await worker((db) => verifyOne(db, ctxOf(scope), id))).toBe("gone");
    expect(await sql("select verify_status, exec_status, reason, executed_at from commands where id = $1", [id])).toEqual(after);
    expect(await sql("select 1 from command_secrets where scope = $1", [scope])).toHaveLength(0);
  });
});

describe("F4 暂停恢复页：按实际生效级别显示；暂停指令待后台处理时不收恢复", () => {
  const reasons = JSON.stringify([{ level: "buy", reason: "合成原因", at: "2026-12-30T15:00:00.000Z" }]);

  it("状态还是正常、暂停指令待处理：实际生效为全停，并知道指令还在等后台", async () => {
    const scope = "e2e-console-r3-controls";
    await sql("insert into system_state (scope, produced_by, updated_by) values ($1, 'fixture', 'fixture')", [scope]);
    const r = await submit(scope, { kind: "pause", target: null, payload: {} });
    expect(r).toMatchObject({ ok: true });
    const data = await web((db) => readControls(db, scope));
    expect({ level: data.state?.pauseLevel, effective: data.effective, pendingPause: data.pendingPause, resumeInFlight: data.resumeInFlight }).toEqual({
      level: "none", effective: "all", pendingPause: true, resumeInFlight: false,
    });
  });

  it("暂停指令在读状态之后被落实：整组重读，级别与指令列表是同一份", async () => {
    const scope = "e2e-console-r3-controls-race";
    await sql("insert into system_state (scope, produced_by, updated_by) values ($1, 'fixture', 'fixture')", [scope]);
    const r = await submit(scope, { kind: "pause", target: null, payload: {} });
    if (!r.ok) throw new Error(r.reason);
    const data = await web(async (db) => {
      const q = racing(db, "test_web", /system_state/, async (m) => {
        await m.query("update system_state set pause_level = 'all', pause_reasons = $2::jsonb where scope = $1", [scope, JSON.stringify([{ level: "all", reason: "发起人暂停全部交易", at: new Date().toISOString() }])]);
        await m.query("update commands set verify_status = 'verified', verified_at = now(), exec_status = 'done', executed_at = now() where id = $1", [r.commandId]);
      });
      const out = await readControls(q, scope);
      expect(q.fired()).toBe(1);
      return out;
    });
    expect({ level: data.state?.pauseLevel, effective: data.effective, pendingPause: data.pendingPause }).toEqual({ level: "all", effective: "all", pendingPause: false });
    expect(data.commands.find((c) => c.id === r.commandId)).toMatchObject({ execStatus: "done" });
  });

  it("停买中、又有一条暂停指令待处理：提交恢复 409 pause-pending，不写", async () => {
    const scope = "e2e-console-r3-resume-pending";
    await sql("insert into system_state (scope, produced_by, updated_by, pause_level, pause_reasons) values ($1, 'fixture', 'fixture', 'buy', $2::jsonb)", [scope, reasons]);
    const p = await submit(scope, { kind: "pause", target: null, payload: {} });
    expect(p).toMatchObject({ ok: true });
    const before = await written(scope);
    const snapshot = (await web((db) => readControls(db, scope))).state!;
    const { pauseSnapshot } = await import("./pause-snapshot");
    const r = await submit(scope, { kind: "resume", target: null, payload: { pauseSnapshot: pauseSnapshot(snapshot) }, code: "000000" });
    expect(r).toEqual({ ok: false, status: 409, reason: "pause-pending" });
    expect(await written(scope)).toEqual(before);
  });
});
