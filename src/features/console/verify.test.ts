import { Secret, TOTP } from "otpauth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STEP_CLOCK_REF } from "@/lib/contracts/web-clock";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { insertCommand } from "./submit";
import { cleanupCodes, MAX_FAILURES, verifyOne } from "./verify";

// 网页（test_web、发起人）写指令，runner（test_worker、后台）核验；都在 PGlite 里跑。
// 合成密钥，只在单元测试里用。
const SECRET = "JBSWY3DPEHPK3PXP";
const totp = new TOTP({ secret: Secret.fromBase32(SECRET), digits: 6, period: 30, algorithm: "SHA1" });
const FOLLOWER = "did:privy:cm0000000000000000000test";

let tdb: TestDb;
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

function ctx(scope: string, secret: string | null = SECRET): Pick<JobContext, "scope" | "now" | "fault" | "totpSecret"> {
  return { scope, now: new Date(), fault: () => undefined, totpSecret: () => secret };
}

async function submit(scope: string, kind: string, code?: string, payload: Record<string, string> = { privyUserId: FOLLOWER }): Promise<string> {
  const r = await tdb.as("test_web", (db) => insertCommand(db, scope, { kind, payload, code }), { viewer: "owner" });
  if (!r.ok) throw new Error(r.reason);
  return r.commandId;
}

const verify = (scope: string, id: string, secret: string | null = SECRET) => tdb.as("test_worker", (db) => verifyOne(db, ctx(scope, secret), id), { viewer: "system" });
const row = (scope: string, id: string) =>
  tdb.as("test_migrator", async (q) => (await q.query<{ verify_status: string; exec_status: string; reason: string | null }>("select verify_status, exec_status, reason from commands where scope = $1 and id = $2", [scope, id])).rows[0]);
const secrets = (scope: string) => tdb.as("test_migrator", async (q) => Number((await q.query<{ n: string }>("select count(*)::text as n from command_secrets where scope = $1", [scope])).rows[0]?.n));

// 用离现在 5 个周期以外、又不在过期回看范围里的码，确保"不对"。
function wrongCode(): string {
  const valid = new Set<string>();
  const now = Date.now();
  for (let d = -25; d <= 2; d++) valid.add(totp.generate({ timestamp: now + d * 30_000 }));
  for (let n = 0; n < 1_000_000; n++) {
    const c = String(n).padStart(6, "0");
    if (!valid.has(c)) return c;
  }
  throw new Error("unreachable");
}

describe("console.commands 核验（plan 4.6）", () => {
  it("不要动态码的指令直接记已核验，不留码", async () => {
    const scope = "e2e-console-unit-nocode";
    const id = await submit(scope, "pause", undefined, {});
    expect(await verify(scope, id)).toBe("verified");
    expect(await row(scope, id)).toMatchObject({ verify_status: "verified", exec_status: "pending" });
    expect(await secrets(scope)).toBe(0);
  });

  it("免码的指令带了码就拒绝，什么都不写（W-36 补充）", async () => {
    const scope = "e2e-console-unit-nocode-with-code";
    const r = await tdb.as("test_web", (db) => insertCommand(db, scope, { kind: "pause", payload: {}, code: "123456" }), { viewer: "owner" });
    expect(r).toMatchObject({ ok: false, status: 400, reason: "code-not-allowed" });
    const n = await tdb.as("test_migrator", async (q) => Number((await q.query<{ n: string }>("select count(*)::text as n from commands where scope = $1", [scope])).rows[0]?.n));
    expect(n).toBe(0);
    expect(await secrets(scope)).toBe(0);
  });

  it("码对就核验通过；同一周期的码再用一次被拒（防重放）；两次都删码", async () => {
    const scope = "e2e-console-unit-replay";
    const code = totp.generate();
    const a = await submit(scope, "approve-follower", code);
    const b = await submit(scope, "approve-follower", code);
    expect(await verify(scope, a)).toBe("verified");
    expect(await verify(scope, b)).toBe("failed");
    expect(await row(scope, b)).toMatchObject({ verify_status: "failed", exec_status: "skipped", reason: "code-reused" });
    expect(await secrets(scope)).toBe(0);
    // 已经处理过的不再核验。
    expect(await verify(scope, a)).toBe("gone");
  });

  it("连错 5 次锁 1 小时并通知；锁着的时候正确的码也拒绝", async () => {
    const scope = "e2e-console-unit-lock";
    const bad = wrongCode();
    for (let i = 0; i < MAX_FAILURES; i++) expect(await verify(scope, await submit(scope, "approve-follower", bad))).toBe("failed");
    const lock = await tdb.as("test_migrator", async (q) => (await q.query<{ failures: number; locked_until: Date | null }>("select failures, locked_until from totp_locks where scope = $1", [scope])).rows[0]);
    expect(lock?.failures).toBe(MAX_FAILURES);
    expect(lock?.locked_until).not.toBeNull();
    const notes = await tdb.as("test_migrator", async (q) => (await q.query<{ template: string }>("select template from notifications where scope = $1", [scope])).rows);
    expect(notes.map((n) => n.template)).toEqual(["totp-locked"]);
    const good = await submit(scope, "approve-follower", totp.generate());
    expect(await verify(scope, good)).toBe("locked");
    expect(await row(scope, good)).toMatchObject({ verify_status: "locked", exec_status: "skipped" });
    expect(await secrets(scope)).toBe(0);
  });

  it("没配密钥时要动态码的指令留在待核验，码也留着", async () => {
    const scope = "e2e-console-unit-nosecret";
    const id = await submit(scope, "approve-follower", totp.generate());
    expect(await verify(scope, id, null)).toBe("no-secret");
    expect(await row(scope, id)).toMatchObject({ verify_status: "pending" });
    expect(await secrets(scope)).toBe(1);
  });

  it("超过 2 小时的码被删掉，对应指令记过期", async () => {
    const scope = "e2e-console-unit-cleanup";
    const id = await submit(scope, "approve-follower", totp.generate());
    await tdb.as("test_migrator", (q) => q.query("update command_secrets set created_at = now() - interval '3 hours' where scope = $1", [scope]));
    expect(await tdb.as("test_worker", (db) => cleanupCodes(db, scope, new Date()), { viewer: "system" })).toBe(1);
    expect(await row(scope, id)).toMatchObject({ verify_status: "expired", exec_status: "skipped" });
    expect(await secrets(scope)).toBe(0);
  });

  it("场景时钟与数据库时间相差很远：刚提交指令的码不被清理、核验通过；按场景时钟过了 2 小时照删", async () => {
    const scope = "e2e-console-unit-step-clock";
    const step = new Date(Date.now() + 30 * 86_400_000);
    await tdb.as("test_migrator", (q) => q.query("insert into e2e_runs (scope, produced_by, refs) values ($1, 'fixture', $2::jsonb)", [scope, JSON.stringify({ [STEP_CLOCK_REF]: step.toISOString() })]));
    const id = await submit(scope, "approve-follower", totp.generate({ timestamp: step.getTime() }));
    const times = await tdb.as("test_migrator", async (q) => (await q.query<{ submitted_at: Date; created_at: Date }>("select c.submitted_at, s.created_at from commands c join command_secrets s on s.scope = c.scope and s.command_id = c.id where c.scope = $1 and c.id = $2", [scope, id])).rows[0]);
    expect(new Date(times!.submitted_at).toISOString()).toBe(step.toISOString());
    expect(new Date(times!.created_at).toISOString()).toBe(step.toISOString());

    const later = new Date(step.getTime() + 5 * 60_000);
    expect(await tdb.as("test_worker", (db) => cleanupCodes(db, scope, later), { viewer: "system" })).toBe(0);
    expect(await tdb.as("test_worker", (db) => verifyOne(db, { ...ctx(scope), now: later }, id), { viewer: "system" })).toBe("verified");
    expect(await row(scope, id)).toMatchObject({ verify_status: "verified", exec_status: "pending" });

    const stale = await submit(scope, "approve-follower", totp.generate({ timestamp: step.getTime() }));
    expect(await tdb.as("test_worker", (db) => cleanupCodes(db, scope, new Date(step.getTime() + 3 * 3_600_000)), { viewer: "system" })).toBe(1);
    expect(await row(scope, stale)).toMatchObject({ verify_status: "expired", exec_status: "skipped" });
  });

  it("网页拒绝格式不对的码，不写指令", async () => {
    const scope = "e2e-console-unit-badcode";
    const r = await tdb.as("test_web", (db) => insertCommand(db, scope, { kind: "approve-follower", payload: { privyUserId: FOLLOWER }, code: "12ab" }), { viewer: "owner" });
    expect(r.ok).toBe(false);
    expect(await tdb.as("test_migrator", async (q) => (await q.query("select 1 from commands where scope = $1", [scope])).rows.length)).toBe(0);
  });
});
