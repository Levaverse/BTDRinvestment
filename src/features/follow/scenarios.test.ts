import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// follow 的任务在 PGlite 里按锁定场景实跑（与 trading 同一个办法：后台事务换成测试库，其余照旧，外部服务全是 Mock）。
// 这里只核对 e2e/acceptance/follow.spec.ts 里由任务完成的那部分断言；页面与接口的部分由 e2e 跑。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));

const { readBack, registerRun, runScenario } = await import("@/lib/debug/run");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

type Row = Record<string, unknown>;
let seq = 0;
const newScope = (name: string) => `e2e-follow-${++seq}-${name.replace(/^follow-/, "")}`.slice(0, 60);

async function play(scenario: string, opts: { variant?: string; step?: string; scope?: string; data?: Record<string, unknown> } = {}) {
  const scope = opts.scope ?? newScope(scenario);
  await registerRun(scope);
  await runScenario({ scope, scenario, variant: opts.variant, step: opts.step, data: opts.data });
  return scope;
}

async function view(scope: string) {
  const back = await readBack(scope);
  const rows = (t: string) => (back.tables[t] ?? []) as Row[];
  return { scope, back, rows, ref: (name: string) => back.refs[name] ?? "" };
}

describe("follow 锁定场景（任务部分）", () => {
  it("follow:approve", async () => {
    const v = await view(await play("follow-approve"));
    expect(v.rows("followers")).toHaveLength(1);
    expect(v.rows("followers")[0]).toMatchObject({ privy_user_id: "did:privy:candidate0000000000000000", signer_address: "0x00000000000000000000000000000000000000d1", email: "candidate@example.com", status: "approved", produced_by: "follow.commands" });
    expect(v.rows("notifications").filter((n) => n.template === "follower-approved-info" && n.recipient === "owner" && n.status === "pending")).toHaveLength(1);
    const info = JSON.stringify(v.rows("notifications").find((n) => n.template === "follower-approved-info")?.params ?? {}).toLowerCase();
    expect(info).toContain("0x00000000000000000000000000000000000000b0");
    expect(info).toContain("8453");
    expect(info).not.toContain("42161");
    for (const variant of ["no-wallet", "sms-only", "no-email"]) {
      const r = await view(await play("follow-approve", { variant }));
      expect(r.rows("followers"), variant).toEqual([]);
      const notes = r.rows("notifications").filter((n) => n.template === "follower-not-approved");
      expect(notes, variant).toHaveLength(1);
      expect(JSON.stringify(notes[0]?.params), variant).not.toBe("{}");
    }
  });

  it("follow:claim-once", async () => {
    const v = await view(await play("follow-claim-once"));
    const claims = v.rows("follow_claims");
    expect(claims.find((c) => c.payout_address === "0x00000000000000000000000000000000000000c3")).toMatchObject({ status: "confirmed" });
    expect(claims.find((c) => c.payout_address === "0x00000000000000000000000000000000000000c4")).toMatchObject({ status: "pending_review" });
  });

  it("follow:lock（截止之后：等待、重启、冻结、重跑，任务部分）", async () => {
    const scope = newScope("follow-lock");
    await registerRun(scope);
    // close 一步只跑 rules.decide（W-08，由 rules 板块交付，这个分支上还没有）：先用一次只跑 follow.lock 的步骤灌好场景（锁定仍开放，什么都不做），
    // 再照 close 那一步的结果手工截止，截止时刻就是那一步的时钟。
    await runScenario({ scope, scenario: "follow-lock", step: "restart" });
    await tdb.as("test_worker", (db) => db.query("update follow_locks set state = 'closed', closed_at = '2027-02-02T01:30:00Z' where scope = $1 and is_current", [scope]), { commit: true, viewer: "system" });
    for (const step of ["waiting", "restart"]) await runScenario({ scope, scenario: "follow-lock", step });
    expect((await view(scope)).rows("follow_locks").filter((l) => l.state === "frozen")).toEqual([]);
    await runScenario({ scope, scenario: "follow-lock", step: "freeze" });
    await runScenario({ scope, scenario: "follow-lock", step: "again" });
    const v = await view(scope);
    const frozen = v.rows("follow_locks").filter((l) => l.state === "frozen");
    expect(frozen).toHaveLength(1);
    expect(frozen[0]).toMatchObject({ produced_by: "follow.lock", is_current: true });
    expect(Number(frozen[0]?.owner_principal)).toBe(1000);
    expect(Number(frozen[0]?.total_principal)).toBe(1500);
    const shares = frozen[0]?.shares as Array<{ principal: string; numerator: string; denominator: string }>;
    expect(shares.map((x) => Number(x.principal)).sort((x, y) => x - y)).toEqual([500, 1000]);
    expect(shares.every((x) => Number(x.denominator) === 1500 && x.numerator === x.principal)).toBe(true);
    const refunds = v.rows("payouts").filter((p) => p.kind === "refund" && p.produced_by === "follow.lock");
    expect(refunds.map((p) => Number(p.amount)).sort((x, y) => x - y)).toEqual([200, 300]);
    // 已入账的迟到款（B 的 300）转为应退，账本合计不变。
    const b = v.rows("holder_ledger").find((h) => h.holder === v.ref("@follower-b"));
    expect(Number(b?.payable)).toBe(300);
    expect(Number(b?.available)).toBe(0);
  });

  it("follow:moved-in", async () => {
    const v = await view(await play("follow-moved-in"));
    expect(v.rows("follow_deposits")[0]).toMatchObject({ binance_deposit_id: "dep_0101", status: "credited", produced_by: "follow.commands" });
    expect(Number(v.rows("follow_deposits")[0]?.credited_amount)).toBe(499.5);
    expect(v.rows("holder_ledger_moves").filter((m) => m.kind === "credit" && m.produced_by === "follow.commands").map((m) => Number(m.amount))).toEqual([499.5]);
    for (const variant of ["pending", "larger"]) {
      const r = await view(await play("follow-moved-in", { variant }));
      const mine = r.rows("follow_deposits").filter((d) => d.produced_by === "follow.commands");
      expect(mine.length, variant).toBeGreaterThan(0);
      expect(mine.every((d) => d.status === "pending_review"), variant).toBe(true);
      expect(r.rows("holder_ledger_moves").filter((m) => m.kind === "credit"), variant).toEqual([]);
      expect(r.rows("notifications").filter((n) => n.produced_by === "follow.commands").length, variant).toBeGreaterThan(0);
    }
    const used = await view(await play("follow-moved-in", { variant: "used" }));
    expect(used.rows("follow_claims").find((c) => c.id === used.ref("@claim-a"))?.status).toBe("pending_review");
    const deps = used.rows("follow_deposits").filter((d) => d.binance_deposit_id === "dep_0101");
    expect(deps).toHaveLength(1);
    expect(deps[0]).toMatchObject({ status: "credited", produced_by: "fixture" });
    expect(used.rows("holder_ledger_moves").filter((m) => m.kind === "credit")).toEqual([]);
    expect(used.rows("notifications").filter((n) => n.produced_by === "follow.commands")).toHaveLength(1);

    const scope = newScope("move-in-reminder");
    const moveIn = async () => (await view(scope)).rows("notifications").filter((n) => n.template === "deposit-move-in");
    await play("follow-move-in-reminder", { scope, step: "early" });
    expect(await moveIn()).toHaveLength(0);
    await play("follow-move-in-reminder", { scope, step: "first" });
    expect(await moveIn()).toHaveLength(1);
    await play("follow-move-in-reminder", { scope, step: "again" });
    expect(await moveIn()).toHaveLength(1);
  });

  it("follow:redeem-cash", async () => {
    const v = await view(await play("follow-redeem-cash"));
    const a = v.rows("holder_ledger").find((h) => h.holder === v.ref("@follower-a"));
    expect(Number(a?.payable)).toBeCloseTo(399.18, 6);
    expect(Number(a?.available)).toBe(0);
    const locks = v.rows("follow_locks");
    expect(locks).toHaveLength(2);
    const current = locks.find((l) => l.is_current === true);
    expect(current).toMatchObject({ version: 2, produced_by: "follow.redemptions" });
    expect(Number(current?.total_principal) * 0.4).toBeCloseTo(400, 6);
    expect(locks.find((l) => l.version === 1)).toMatchObject({ is_current: false });
  });

  it("follow:passive", async () => {
    const expected: Record<string, string> = { cleared: "cleared", expiry: "expiry", "end-follow": "end_follow" };
    for (const [variant, kind] of Object.entries(expected)) {
      const v = await view(await play("follow-passive", { variant }));
      const red = v.rows("redemptions").filter((x) => x.produced_by === "follow.redemptions");
      expect(red, variant).toHaveLength(1);
      expect(red[0]?.trigger_kind, variant).toBe(kind);
    }
    expect((await view(await play("follow-passive-never-bought"))).rows("redemptions")).toEqual([]);
  });

  it("follow:settlement", async () => {
    const micro = (x: unknown) => Math.round(Number(x) * 1_000_000);
    const run = async (variant: string) => {
      const v = await view(await play("follow-settlement", { variant }));
      const p = v.rows("payouts").filter((x) => x.kind === "redemption" && x.produced_by === "follow.payouts");
      expect(p, variant).toHaveLength(1);
      const ownerTake = v.rows("holder_ledger_moves").filter((m) => m.holder === "owner" && m.produced_by === "follow.redemptions").reduce((s, m) => s + Number(m.amount), 0);
      const owner = v.rows("holder_ledger").find((h) => h.holder === "owner");
      const a = v.rows("holder_ledger").find((h) => h.holder === v.ref("@follower-a"));
      const aTotal = ["available", "reserved", "payable", "pending_review", "paid_out"].reduce((s, k) => s + micro(a?.[k] ?? 0), 0);
      return { amount: micro(p[0]?.amount), ownerTake: micro(ownerTake), ownerAvailable: micro(owner?.available), aTotal };
    };
    expect(await run("profit")).toEqual({ amount: 619_000_000, ownerTake: 30_000_000, ownerAvailable: 1_030_000_000, aTotal: 620_000_000 });
    expect(await run("loss")).toEqual({ amount: 449_000_000, ownerTake: 0, ownerAvailable: 1_000_000_000, aTotal: 450_000_000 });
    expect(await run("rounding")).toEqual({ amount: 619_000_000, ownerTake: 0, ownerAvailable: 1_000_000_000, aTotal: 620_005_000 });
  });

  it("follow:payout-sheet（任务部分）", async () => {
    const scope = newScope("payout-sheet");
    await play("follow-payout-sheet", { scope, step: "unsettled" });
    expect((await view(scope)).rows("payouts")).toEqual([]);
    await play("follow-payout-sheet", { scope, step: "not-withdrawable" });
    expect((await view(scope)).rows("payouts")).toEqual([]);
    await play("follow-payout-sheet", { scope, step: "settled" });
    const [p] = (await view(scope)).rows("payouts");
    expect(p).toMatchObject({ payout_address: "0x00000000000000000000000000000000000000c3", chain_id: 8453, usdc_contract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", status: "pending", produced_by: "follow.payouts" });
    expect(Number(p?.amount)).toBe(619);
  });

  it("follow:payout-verify", async () => {
    const v = await view(await play("follow-payout-verify"));
    const rows = v.rows("payouts");
    const byRef = (name: string) => rows.find((p) => p.id === v.ref(name));
    expect(byRef("@exact")).toMatchObject({ status: "paid" });
    expect(byRef("@short")).toMatchObject({ status: "mismatch", mismatch_reason: "short", tx_hash: "0x000000000000000000000000000000000000000000000000000000000000f002" });
    expect(rows.filter((p) => p.kind === "topup").map((p) => Number(p.amount))).toEqual([0.01]);
    expect(rows.filter((p) => p.kind === "topup").map((p) => p.redemption_id)).toEqual([byRef("@short")?.redemption_id]);
    expect(byRef("@over")).toMatchObject({ status: "overpaid" });
    const NOT_APPLIED: Record<string, [string, string]> = {
      "@wrong-address": ["0x000000000000000000000000000000000000000000000000000000000000f004", "wrong-address"],
      "@before-sheet": ["0x000000000000000000000000000000000000000000000000000000000000f005", "before-sheet"],
      "@wrong-chain": ["0x000000000000000000000000000000000000000000000000000000000000f008", "wrong-chain"],
    };
    for (const [name, [tx, reason]] of Object.entries(NOT_APPLIED)) {
      expect(byRef(name), name).toMatchObject({ status: "mismatch", mismatch_reason: reason });
      expect(byRef(name)?.tx_hash ?? null, name).not.toBe(tx);
    }
    expect(rows.filter((p) => p.status === "mismatch").map((p) => p.id).sort()).toEqual(["@short", ...Object.keys(NOT_APPLIED)].map((r) => v.ref(r)).sort());
    expect(byRef("@reused")).toBeDefined();
    expect(byRef("@reused")?.status).not.toBe("paid");
    expect(byRef("@reused")?.tx_hash ?? null).not.toBe("0x000000000000000000000000000000000000000000000000000000000000f001");
    const proof = v.rows("commands").find((c) => c.id === v.ref("@reused-proof"));
    expect(proof).toMatchObject({ exec_status: "failed" });
    expect(String(proof?.reason ?? "")).not.toBe("");
    expect(byRef("@frozen")).toMatchObject({ status: "void" });
    expect(rows.find((p) => p.previous_id === v.ref("@frozen"))).toMatchObject({ version: 2, payout_address: "0x00000000000000000000000000000000000000c7", produced_by: "follow.commands" });
    // 核销过账（W-33 payOutForPayoutSheet）：应付 → 已付出，含结算记录里的提现费；重跑不重复。
    const ledgerOf = async () => {
      const now = await view(v.scope);
      const holder = v.ref("@follower-a");
      const moves = now.rows("holder_ledger_moves").filter((m) => m.kind === "pay_out" && m.holder === holder);
      const ledger = now.rows("holder_ledger").find((h) => h.holder === holder);
      return { moves: moves.map((m) => Number(m.amount)).sort(), paidOut: Number(ledger?.paid_out), payable: Number(ledger?.payable) };
    };
    const posted = { moves: [619.99, 620, 620], paidOut: 1859.99, payable: 2581.01 };
    expect(await ledgerOf()).toEqual(posted);
    await play("follow-payout-verify", { scope: v.scope });
    expect(await ledgerOf()).toEqual(posted);
  });
});
