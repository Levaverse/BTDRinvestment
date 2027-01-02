import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// 地基修订 8（follow 审查 r1 F12，plan 2.9"谁能做什么""锁定与份额"、Q9）：W-35 登记写入与关开关、截止、撤销批准共用一个事务协调点。
// PGlite 只有一个会话，这里只证明顺序上的口径（关闭先提交 → 登记被拒；登记先提交 → 撤销被拒）和身份隔离（跟投人读不到锁定份额）；
// "一边没提交时另一边在等"的两条连接并发证明在 src/lib/db/run-gate-concurrency.test.ts（CI 的 PostgreSQL 上实跑）。
const h = vi.hoisted(() => ({ db: null as null | { as: <T>(role: string, fn: (q: Queryable) => Promise<T>) => Promise<T> } }));
vi.mock("@/lib/db/server", () => ({
  withWebTransaction: async <T,>(fn: (db: Queryable, ctx: unknown) => Promise<T>, options: { prepare?: (db: Queryable) => Promise<void> } = {}) => {
    if (!h.db) throw new Error("测试库没准备好");
    return h.db.as("test_web", async (q) => {
      await options.prepare?.(q);
      return fn(q, {});
    });
  },
}));

const { withFollowClaimGate } = await import("@/lib/auth/session");
const { beginFollowCutoff, checkFollowGateTx, closeLockOnFirstMet, revocationCheck } = await import("@/lib/contracts/follow");
const { FollowGateClosed, FollowGateIsolationError } = await import("@/lib/contracts/follow-gate");
const { transition } = await import("@/lib/state/system-state");

type Resolved = Parameters<typeof withFollowClaimGate>[0];
const follower = (scope: string, id: string, testAccount = false): Resolved => ({
  viewer: { userId: "did:privy:mockfollowera000000000000", scope, via: "mock", debug: false }, role: "follower",
  follower: { id, privyUserId: "did:privy:mockfollowera000000000000", signerAddress: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", testAccount },
});

describe("跟投登记的事务门禁（地基修订 8 F12，单连接顺序口径）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
    h.db = db;
  }, 120_000);
  afterAll(() => db.close());

  const worker = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn);
  /** 开关 on、锁定 v1 已冻结（快照里有 B 的本金）、当前 v2 开放；A、B 都在批准名单里。lock: false 不建锁定。 */
  const seed = (scope: string, opts: { followSwitch?: string; lock?: boolean; aTest?: boolean } = {}) =>
    worker(async (q) => {
      const A = crypto.randomUUID();
      const B = crypto.randomUUID();
      await q.query("insert into system_state (scope, produced_by, updated_by, follow_switch, follow_ever_on) values ($1, 'fixture', 'fixture', $2, true)", [scope, opts.followSwitch ?? "on"]);
      for (const [id, user, test] of [[A, "did:privy:mockfollowera000000000000", opts.aTest === true], [B, "did:privy:mockfollowerb000000000000", false]] as const) {
        await q.query(
          "insert into followers (id, scope, produced_by, privy_user_id, signer_address, email, approved_at, status, test_account) values ($1, $2, 'fixture', $3, '0x00000000000000000000000000000000000000d1', 'a@example.com', now(), 'approved', $4)",
          [id, scope, user, test],
        );
      }
      if (opts.lock === false) return { A, B };
      await q.query(
        "insert into follow_locks (scope, produced_by, version, is_current, state, frozen_at, owner_principal, total_principal, shares) values ($1, 'fixture', 1, false, 'frozen', now(), 1000, 1500, $2::jsonb)",
        [scope, JSON.stringify([{ holder: B, principal: "500.000000", numerator: "500", denominator: "1500", share: "1/3" }])],
      );
      await q.query("insert into follow_locks (scope, produced_by, version, is_current, state) values ($1, 'fixture', 2, true, 'open')", [scope]);
      return { A, B };
    });
  const claim = (scope: string, r: Resolved) =>
    withFollowClaimGate(r, async (q, gate) => {
      const locks = (await q.query("select * from follow_locks where scope = $1", [scope])).rows.length;
      const others = (await q.query("select id from followers where scope = $1", [scope])).rows.map((x) => String(x.id));
      const row = (await q.query<{ id: string }>(
        "insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status) values ($1, 'follow.web', $2, 8453, 500, '0x00000000000000000000000000000000000000c3', 'searching') returning id",
        [scope, r.follower.id],
      )).rows[0];
      return { gate, locks, others, id: row?.id };
    });
  const reason = async (p: Promise<unknown>) => {
    try {
      await p;
      return "ok";
    } catch (error) {
      return error instanceof FollowGateClosed ? error.reason : String(error);
    }
  };
  const claims = (scope: string) => worker(async (q) => (await q.query("select 1 from follow_claims where scope = $1", [scope])).rows.length);
  const revoke = (scope: string, id: string) =>
    worker(async (q) => {
      const check = await revocationCheck(q, scope, id, { forUpdate: true });
      if (check.revocable) await q.query("update followers set status = 'revoked', revoked_at = now() where scope = $1 and id = $2", [scope, id]);
      return check;
    });

  it("开放时登记写进去；登记的回调里以跟投人身份读不到任何 follow_locks 行（B 在旧快照里的本金也读不到），只读得到自己的批准记录；gate 只带开关、版本、测试账号标记", async () => {
    const s = "e2e-f12-open";
    const { A } = await seed(s);
    const out = await claim(s, follower(s, A));
    expect(out.gate).toEqual({ followSwitch: "on", lockVersion: 2, testAccount: false });
    expect(out.locks).toBe(0);
    expect(out.others).toEqual([A]);
    expect(out.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await claims(s)).toBe(1);
  });

  it("关开关（operator 经 transition）先提交：登记被拒 follow-switch-off，没有新登记；开关为 test 时只有测试账号能登记", async () => {
    const s = "e2e-f12-switch";
    const { A } = await seed(s);
    await worker((q) => transition(q, { kind: "follow-switch", scope: s, to: "off", actor: "operator", reason: "test", producedBy: "fixture", now: new Date() }));
    expect(await reason(claim(s, follower(s, A)))).toBe("follow-switch-off");
    expect(await claims(s)).toBe(0);
    const t = "e2e-f12-switch-test";
    const ids = await seed(t, { followSwitch: "test", aTest: true });
    expect(await reason(claim(t, follower(t, ids.B)))).toBe("follow-switch-off");
    expect(await reason(claim(t, follower(t, ids.A, true)))).toBe("ok");
    expect(await claims(t)).toBe(1);
  });

  it("截止（closeLockOnFirstMet）先提交：登记被拒 lock-closed；没有当前锁定：lock-missing", async () => {
    const s = "e2e-f12-cutoff";
    const { A } = await seed(s);
    await worker(async (q) => {
      const cut = await beginFollowCutoff(q, s, () => new Date());
      const d = (await q.query<{ id: string }>(
        "insert into decisions (scope, produced_by, decision_date, rule_version, results, condition_states, conclusion, tier, tranche, created_at) values ($1, 'rules.decide', '2027-01-05', 'v1', '{}'::jsonb, '{}'::jsonb, 'buy', 'scout-1', 1, $2) returning id",
        [s, cut.at.toISOString()],
      )).rows[0];
      expect(await closeLockOnFirstMet(q, s, String(d?.id), "rules.decide")).toMatchObject({ closed: true });
    });
    expect(await reason(claim(s, follower(s, A)))).toBe("lock-closed");
    expect(await claims(s)).toBe(0);
    const n = "e2e-f12-no-lock";
    const none = await seed(n, { lock: false });
    expect(await reason(claim(n, follower(n, none.A)))).toBe("lock-missing");
  });

  it("撤销批准先提交：登记被拒 not-approved；登记先提交：撤销判为不能撤销（follower-has-claims），批准状态不变", async () => {
    const s = "e2e-f12-revoke";
    const { A } = await seed(s);
    expect(await revoke(s, A)).toEqual({ revocable: true, followerId: A });
    expect(await reason(claim(s, follower(s, A)))).toBe("not-approved");
    expect(await claims(s)).toBe(0);
    const t = "e2e-f12-claim-first";
    const first = await seed(t);
    expect(await reason(claim(t, follower(t, first.A)))).toBe("ok");
    expect(await revoke(t, first.A)).toMatchObject({ revocable: false, reason: "follower-has-claims", basis: ["claims"] });
    expect(await worker(async (q) => (await q.query<{ status: string }>("select status from followers where scope = $1 and id = $2", [t, first.A])).rows[0]?.status)).toBe("approved");
  });

  it("调用方事务是 repeatable read：登记一侧（checkFollowGateTx）、撤销一侧（revocationCheck forUpdate）都抛 FollowGateIsolationError——锁之后的读可能用的是对方提交之前的快照", async () => {
    const s = "e2e-f12-isolation";
    const { A } = await seed(s);
    const raw: Queryable = {
      query: async <R,>(sql: string, params?: unknown[]) => {
        const r = await db.pg.query<R>(sql, params);
        return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
      },
    };
    for (const [role, run] of [
      ["test_web", () => checkFollowGateTx(raw, s, A)],
      ["test_worker", () => revocationCheck(raw, s, A, { forUpdate: true })],
    ] as const) {
      await db.pg.exec(`begin isolation level repeatable read; set local role ${role}; set local search_path to ${db.schema}, pg_catalog;`);
      try {
        await db.pg.query("select set_config('app.viewer', 'system', true)");
        await expect(run()).rejects.toBeInstanceOf(FollowGateIsolationError);
      } finally {
        await db.pg.exec("rollback");
      }
    }
  });
});
