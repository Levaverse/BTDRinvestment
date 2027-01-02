import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, localPostgresUrl, type TestDb } from "@/lib/testing/pglite";

// E1b 第二轮收尾（G2-g3-03、G2-g7-06 的并发一半，l1 报告"需要别的线配合"第 3 条）：网页写入（W-35 到 W-37 经 withSessionWrite）与 S-03 清理
// 在两条真正的数据库连接上并发。PGlite 只有一个会话，测不出"清理改成 cleaning 要等写事务提交"，所以这份只在设了 TEST_POSTGRES_URL
// （CI 的 PostgreSQL 服务容器，只许本机回环地址）时跑：一条连接是网页事务（createTestDb 的连接），另一条是后台连接（清理用）。
// 证明三件事：先拿到锁的写入提交之前清理在等；清理随后把它写的行收回、读回为空；清理开始之后的写入抛 RunClosedError，两张表都不写。
const URL = process.env.TEST_POSTGRES_URL;
const h = vi.hoisted(() => ({
  web: null as null | { as: <T>(role: string, fn: (q: Queryable) => Promise<T>, opts?: { viewer?: string }) => Promise<T> },
  worker: null as null | (<T>(fn: (q: Queryable) => Promise<T>, prepare?: (q: Queryable) => Promise<void>) => Promise<T>),
  /** 第二条连接上的网页事务（test_web，绑定这位跟投人）：fn 抛错就回滚。 */
  webOnSecond: null as null | (<T>(followerId: string, fn: (q: Queryable) => Promise<T>) => Promise<T>),
}));
vi.mock("@/lib/db/server", () => ({
  withWebTransaction: async <T,>(fn: (db: Queryable, ctx: unknown) => Promise<T>, options: { prepare?: (db: Queryable) => Promise<void> } = {}) => {
    if (!h.web) throw new Error("网页连接没准备好");
    return h.web.as("test_web", async (q) => {
      await options.prepare?.(q);
      return fn(q, {});
    });
  },
}));
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) => {
    if (!h.worker) throw new Error("后台连接没准备好");
    return h.worker((q) => fn(q, { slot: null }), opts.prepare);
  },
  workerConnectionUrl: () => undefined,
}));

const { RunClosedError, withFollowClaimGate, withSessionWrite } = await import("@/lib/auth/session");
const { beginFollowCutoff, closeLockOnFirstMet, revocationCheck } = await import("@/lib/contracts/follow");
const { FollowGateClosed } = await import("@/lib/contracts/follow-gate");
const { transition } = await import("@/lib/state/system-state");
const { cleanupRun, readBack, registerRun } = await import("@/lib/debug/run");
const { ActionAuthRejected, beginActionAuth, consumeActionAuth, mockStepUp, verifyActionAuth } = await import("@/lib/auth/step-up");
type Resolved = Parameters<typeof withSessionWrite>[0];
const owner = (scope: string): Resolved => ({ viewer: { userId: "mock-owner", scope, via: "mock", debug: false }, role: "owner", follower: null });
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

describe.skipIf(!URL)("网页写入与清理在两条连接上并发（只在 TEST_POSTGRES_URL 的 PostgreSQL 上跑）", () => {
  let db: TestDb;
  let close: () => Promise<void> = async () => {};
  beforeAll(async () => {
    if (!URL || !localPostgresUrl(URL)) throw new Error("TEST_POSTGRES_URL 只许指向本机");
    db = await createTestDb("test");
    h.web = db;
    const { Client } = await import("pg");
    const second = new Client({ connectionString: URL });
    await second.connect();
    close = () => second.end();
    const wrap: Queryable = {
      query: async <R,>(sql: string, params?: unknown[]) => {
        const r = await second.query(sql, params);
        return { rows: r.rows as R[], rowCount: r.rowCount ?? r.rows.length };
      },
    } as Queryable;
    h.worker = async (fn, prepare) => {
      await second.query("begin");
      await second.query("set local role test_worker");
      await second.query(`set local search_path to ${db.schema}, pg_catalog`);
      try {
        if (prepare) await prepare(wrap);
        const out = await fn(wrap);
        await second.query("commit");
        return out;
      } catch (error) {
        await second.query("rollback");
        throw error;
      }
    };
    h.webOnSecond = async (followerId, fn) => {
      await second.query("begin");
      await second.query("set local role test_web");
      await second.query(`set local search_path to ${db.schema}, pg_catalog`);
      await second.query("select set_config('app.follower_id', $1, true)", [followerId]);
      try {
        const out = await fn(wrap);
        await second.query("commit");
        return out;
      } catch (error) {
        await second.query("rollback");
        throw error;
      }
    };
  }, 120_000);
  afterAll(async () => {
    await close();
    await db?.close();
  });

  const count = (scope: string) =>
    db.as("test_worker", async (q) => ({
      commands: (await q.query("select 1 from commands where scope = $1", [scope])).rows.length,
      secrets: (await q.query("select 1 from command_secrets where scope = $1", [scope])).rows.length,
    }));

  it("G2-g3-03/G2-g7-06 先拿到锁的网页写入：清理等它提交，再把它写的两行收回；清理之后同一会话再写回 RunClosedError，两张表都不写", async () => {
    const s = "e2e-wrap2-race";
    await registerRun(s);
    const inserted = deferred();
    const release = deferred();
    const write = withSessionWrite(owner(s), async (q) => {
      const c = (await q.query<{ id: string }>("insert into commands (scope, produced_by, kind, target, payload) values ($1, 'console.web', 'moved-in', 'x', '{}'::jsonb) returning id", [s])).rows[0];
      await q.query("insert into command_secrets (scope, produced_by, command_id, code) values ($1, 'console.web', $2, '123456')", [s, c?.id]);
      inserted.resolve();
      await release.promise;
      return c?.id;
    });
    await inserted.promise;
    let settled = false;
    const cleanup = cleanupRun(s).finally(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(settled, "写事务还没提交，清理改不了 cleaning，要等").toBe(false);
    release.resolve();
    expect(await write).toMatch(/^[0-9a-f-]{36}$/);
    expect(await cleanup).toMatchObject({ status: "cleaned" });
    expect(await count(s)).toEqual({ commands: 0, secrets: 0 });
    const back = await readBack(s);
    expect(back.status).toBe("cleaned");
    await expect(withSessionWrite(owner(s), async (q) => q.query("insert into commands (scope, produced_by, kind, payload) values ($1, 'console.web', 'moved-in', '{}'::jsonb)", [s]))).rejects.toBeInstanceOf(RunClosedError);
    expect(await count(s)).toEqual({ commands: 0, secrets: 0 });
  }, 60_000);

  // ── 地基修订 8（follow 审查 r1 F12）：W-35 登记与关开关、截止、撤销批准在两条连接上争同一个协调点（跟投门禁的咨询锁） ──
  // 网页连接（第一条）经 withFollowClaimGate 写登记；后台连接（第二条）改开关、截止、撤销批准，先拿到锁的那一边提交之前另一边在等。
  const follower = (scope: string, id: string): Parameters<typeof withFollowClaimGate>[0] => ({
    viewer: { userId: "did:privy:mockfollowera000000000000", scope, via: "mock", debug: false }, role: "follower",
    follower: { id, privyUserId: "did:privy:mockfollowera000000000000", signerAddress: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", testAccount: false },
  });
  /** 开关 on；锁定 v1 已冻结（快照里有 B 的本金）、当前 v2 开放；A、B 在批准名单里。 */
  const seedFollow = (scope: string) =>
    db.as("test_worker", async (q) => {
      const ids = { A: crypto.randomUUID(), B: crypto.randomUUID() };
      await q.query("insert into system_state (scope, produced_by, updated_by, follow_switch, follow_ever_on) values ($1, 'fixture', 'fixture', 'on', true)", [scope]);
      for (const [id, user] of [[ids.A, "did:privy:mockfollowera000000000000"], [ids.B, "did:privy:mockfollowerb000000000000"]] as const) {
        await q.query(
          "insert into followers (id, scope, produced_by, privy_user_id, signer_address, email, approved_at, status) values ($1, $2, 'fixture', $3, '0x00000000000000000000000000000000000000d1', 'a@example.com', now(), 'approved')",
          [id, scope, user],
        );
      }
      await q.query(
        "insert into follow_locks (scope, produced_by, version, is_current, state, frozen_at, owner_principal, total_principal, shares) values ($1, 'fixture', 1, false, 'frozen', now(), 1000, 1500, $2::jsonb)",
        [scope, JSON.stringify([{ holder: ids.B, principal: "500.000000", numerator: "500", denominator: "1500", share: "1/3" }])],
      );
      await q.query("insert into follow_locks (scope, produced_by, version, is_current, state) values ($1, 'fixture', 2, true, 'open')", [scope]);
      return ids;
    });
  const insertClaim = (q: Queryable, scope: string, id: string) =>
    q.query("insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status) values ($1, 'follow.web', $2, 8453, 500, '0x00000000000000000000000000000000000000c3', 'searching')", [scope, id]);
  const insertDecision = async (q: Queryable, scope: string, at: Date) => String((await q.query<{ id: string }>(
    "insert into decisions (scope, produced_by, decision_date, rule_version, results, condition_states, conclusion, tier, tranche, created_at) values ($1, 'rules.decide', '2027-01-05', 'v1', '{}'::jsonb, '{}'::jsonb, 'buy', 'scout-1', 1, $2) returning id",
    [scope, at.toISOString()],
  )).rows[0]?.id);
  const claimCount = (scope: string) => db.as("test_worker", async (q) => (await q.query("select 1 from follow_claims where scope = $1", [scope])).rows.length);
  const outcome = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof FollowGateClosed ? e.reason : String(e)));
  const settledAfter = async (p: Promise<unknown>, ms: number) => {
    let done = false;
    void p.finally(() => (done = true)).catch(() => undefined);
    await new Promise((r) => setTimeout(r, ms));
    return done;
  };
  /** 后台连接上的关闭一侧：执行 close 之后不提交，等 release 再提交。 */
  const holdClosing = (close: (q: Queryable) => Promise<unknown>) => {
    const locked = deferred();
    const release = deferred();
    const done = h.worker!(async (q) => {
      await close(q);
      locked.resolve();
      await release.promise;
    });
    return { locked: locked.promise, release: release.resolve, done };
  };
  const claimWhileClosing = async (scope: string, id: string, close: (q: Queryable) => Promise<unknown>) => {
    const closing = holdClosing(close);
    await closing.locked;
    const attempt = outcome(withFollowClaimGate(follower(scope, id), (q) => insertClaim(q, scope, id)));
    expect(await settledAfter(attempt, 500), "关闭一侧没提交时登记应在等门禁").toBe(false);
    closing.release();
    await closing.done;
    return attempt;
  };

  it("F12 关开关先拿到门禁：登记等它提交，之后被拒 follow-switch-off，没有新登记", async () => {
    const s = "e2e-f12-race-switch";
    const { A } = await seedFollow(s);
    const r = await claimWhileClosing(s, A, (q) => transition(q, { kind: "follow-switch", scope: s, to: "off", actor: "operator", reason: "race", producedBy: "fixture", now: new Date() }));
    expect(r).toBe("follow-switch-off");
    expect(await claimCount(s)).toBe(0);
  }, 60_000);

  it("F12 截止（closeLockOnFirstMet）先拿到门禁：登记等它提交，之后被拒 lock-closed，没有新登记", async () => {
    const s = "e2e-f12-race-cutoff";
    const { A } = await seedFollow(s);
    const r = await claimWhileClosing(s, A, async (q) => {
      const cut = await beginFollowCutoff(q, s, () => new Date());
      const decision = await insertDecision(q, s, cut.at);
      expect(await closeLockOnFirstMet(q, s, decision, "rules.decide")).toMatchObject({ closed: true });
    });
    expect(r).toBe("lock-closed");
    expect(await claimCount(s)).toBe(0);
  }, 60_000);

  // 地基修订 8 返修（PR #92 r1 F5）：截止时间在门禁排他锁之内定。登记先拿到共享锁时，截止一侧等它提交之后才取时钟，
  // 所以已收下的登记时间都早于截止时间，决策写入时间就是截止时间。
  it("F5 登记先拿到门禁：截止等登记提交之后才定截止时间；收下的登记时间早于截止时间，截止时间等于决策写入时间", async () => {
    const s = "e2e-f5-race-cutoff-time";
    const { A } = await seedFollow(s);
    const inserted = deferred();
    const release = deferred();
    const claimed = withFollowClaimGate(follower(s, A), async (q) => {
      await insertClaim(q, s, A);
      inserted.resolve();
      await release.promise;
    });
    await inserted.promise;
    let clockRead = false;
    const closing = h.worker!(async (q) => {
      const cut = await beginFollowCutoff(q, s, () => {
        clockRead = true;
        return new Date();
      });
      const decision = await insertDecision(q, s, cut.at);
      return closeLockOnFirstMet(q, s, decision, "rules.decide");
    });
    expect(await settledAfter(closing, 500), "登记没提交时截止应在等门禁").toBe(false);
    expect(clockRead, "拿到门禁锁之前不该取截止时间").toBe(false);
    release.resolve();
    await claimed;
    expect(await closing).toMatchObject({ closed: true });
    const times = await db.as("test_worker", async (q) => (await q.query<{ claimed: boolean; same: boolean }>(
      `select (select created_at from follow_claims where scope = $1) < l.closed_at as claimed, l.closed_at = d.created_at as same
         from follow_locks l join decisions d on d.id = l.decision_id where l.scope = $1 and l.is_current`,
      [s],
    )).rows[0]);
    expect(times).toEqual({ claimed: true, same: true });
    expect(await claimCount(s)).toBe(1);
  }, 60_000);

  // 地基修订 8 返修第 2 轮 F6：登记时间与截止用同一个时钟来源。没有场景时钟时登记按数据库 now() 写，截止也取拿到锁之后的数据库时间，
  // 不调任务进程的时钟：这里任务时钟故意落后一小时，先提交的登记 registered_at 仍早于 closed_at（按任务时钟截止时会晚于截止）。
  it("返修第 2 轮 F6 登记先拿到门禁、任务时钟落后于数据库：截止等登记提交后取数据库时间，registered_at < closed_at，截止时间等于决策写入时间", async () => {
    const s = "e2e-f6-race-registered-at";
    const { A } = await seedFollow(s);
    const inserted = deferred();
    const release = deferred();
    const claimed = withFollowClaimGate(follower(s, A), async (q) => {
      await insertClaim(q, s, A);
      inserted.resolve();
      await release.promise;
    });
    await inserted.promise;
    let clockRead = false;
    const closing = h.worker!(async (q) => {
      const cut = await beginFollowCutoff(q, s, () => {
        clockRead = true;
        return new Date(Date.now() - 3_600_000);
      });
      const decision = await insertDecision(q, s, cut.at);
      return closeLockOnFirstMet(q, s, decision, "rules.decide");
    });
    expect(await settledAfter(closing, 500), "登记没提交时截止应在等门禁").toBe(false);
    release.resolve();
    await claimed;
    expect(await closing).toMatchObject({ closed: true });
    expect(clockRead, "没有场景时钟时截止不取任务时钟").toBe(false);
    const times = await db.as("test_worker", async (q) => (await q.query<{ registered: boolean; same: boolean }>(
      `select (select registered_at from follow_claims where scope = $1) < l.closed_at as registered, l.closed_at = d.created_at as same
         from follow_locks l join decisions d on d.id = l.decision_id where l.scope = $1 and l.is_current`,
      [s],
    )).rows[0]);
    expect(times).toEqual({ registered: true, same: true });
    expect(await claimCount(s)).toBe(1);
  }, 60_000);

  // 地基修订 8 返修第 2 轮 F3：同一条挑战的两笔消费。先持锁的一笔（第二条连接）在挑战到期之后才回滚；等着的一笔（网页连接）拿到锁时已过期，
  // 要按拿到锁之后的时间判断，拒 challenge-expired，挑战仍是未用。原来在等锁之前取时间，会用旧时刻收下已过期的挑战。
  it("返修第 2 轮 F3 先持锁的消费到期后回滚：等待者拿到锁时已过期，拒 challenge-expired，挑战仍未用", async () => {
    const s = "e2e-f3-race-expired";
    const { A } = await seedFollow(s);
    const who = follower(s, A);
    const session = { via: "mock" as const, ref: "a".repeat(64), accessToken: null };
    const adapter = mockStepUp("mock-session-secret-for-race-tests-000001");
    const c = await beginActionAuth(who, "follow-claim", { method: "passkey" }, { session, adapter });
    const verified = await verifyActionAuth(who, "follow-claim", { challengeId: c.challengeId, ...c.mockProof }, { session, adapter });
    await db.as("test_migrator", (q) => q.query("update action_auth_challenges set expires_at = clock_timestamp() + interval '1500 milliseconds' where id = $1", [c.challengeId]));
    const locked = deferred();
    const release = deferred();
    const first = h.webOnSecond!(A, async (q) => {
      await consumeActionAuth(q, who, verified, "follow-claim");
      locked.resolve();
      await release.promise;
      throw new Error("先持锁的一笔回滚");
    });
    const firstOutcome = first.then(() => "committed", (e: unknown) => String(e));
    await locked.promise;
    const waiting = withSessionWrite(who, async (q) => {
      await consumeActionAuth(q, who, verified, "follow-claim");
      return "written";
    }).then((x) => x, (e: unknown) => (e instanceof ActionAuthRejected ? e.reason : String(e)));
    expect(await settledAfter(waiting, 500), "先持锁的一笔没结束时应在等行锁").toBe(false);
    await new Promise((r) => setTimeout(r, 1_500));
    release.resolve();
    expect(await firstOutcome).toContain("先持锁的一笔回滚");
    expect(await waiting).toBe("challenge-expired");
    const left = await db.as("test_migrator", async (q) => (await q.query<{ used_at: unknown }>("select used_at from action_auth_challenges where id = $1", [c.challengeId])).rows[0]);
    expect(left?.used_at).toBeNull();
  }, 60_000);

  it("F12 撤销批准先拿到门禁：登记等它提交，之后被拒 not-approved，没有新登记", async () => {
    const s = "e2e-f12-race-revoke";
    const { A } = await seedFollow(s);
    const r = await claimWhileClosing(s, A, async (q) => {
      expect(await revocationCheck(q, s, A, { forUpdate: true })).toEqual({ revocable: true, followerId: A });
      await q.query("update followers set status = 'revoked', revoked_at = now() where scope = $1 and id = $2", [s, A]);
    });
    expect(r).toBe("not-approved");
    expect(await claimCount(s)).toBe(0);
  }, 60_000);

  it("F12 登记先拿到门禁：撤销等登记提交，之后读到这条登记、判为不能撤销；登记的回调里跟投人读不到任何锁定行（含 B 的份额）", async () => {
    const s = "e2e-f12-race-claim-first";
    const { A } = await seedFollow(s);
    const inserted = deferred();
    const release = deferred();
    const claimed = withFollowClaimGate(follower(s, A), async (q, gate) => {
      const locks = (await q.query("select shares from follow_locks where scope = $1", [s])).rows;
      await insertClaim(q, s, A);
      inserted.resolve();
      await release.promise;
      return { gate, locks };
    });
    await inserted.promise;
    const revoking = h.worker!(async (q) => {
      const check = await revocationCheck(q, s, A, { forUpdate: true });
      if (check.revocable) await q.query("update followers set status = 'revoked' where scope = $1 and id = $2", [s, A]);
      return check;
    });
    expect(await settledAfter(revoking, 500), "登记没提交时撤销应在等门禁").toBe(false);
    release.resolve();
    expect(await claimed).toEqual({ gate: { followSwitch: "on", lockVersion: 2, testAccount: false }, locks: [] });
    expect(await revoking).toMatchObject({ revocable: false, reason: "follower-has-claims", basis: ["claims"] });
    expect(await claimCount(s)).toBe(1);
  }, 60_000);
});

describe("本机没有 TEST_POSTGRES_URL 时：上面一组跳过，这里只核对它的前提写在接线里", () => {
  it("契约补充写明并发证明放在 src/lib/db/run-gate-concurrency.test.ts、只在 CI 的 PostgreSQL 上跑", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync("docs/wiring.md", "utf8");
    expect(text).toContain("src/lib/db/run-gate-concurrency.test.ts");
  });

  // 合并前全量审查预跑（3.2b r13）F2：verify 那一步没有 TEST_POSTGRES_URL，上面一组在 CI 里原来一直被跳过。
  // 举一反三：凡是"没有 TEST_POSTGRES_URL 就跳过"的测试文件，都要在 ci.yml 里某个设了 TEST_POSTGRES_URL 的步骤中点名执行。
  it("r13-F2 CI 在设了 TEST_POSTGRES_URL 的步骤里点名跑每个只在 PostgreSQL 上跑的测试文件（含这一份）", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".test.ts") ? [join(dir, e.name)] : []));
    const gated = [...walk("src"), ...walk("e2e/support")].filter((f) => {
      const t = readFileSync(f, "utf8");
      return /process\.env\.TEST_POSTGRES_URL/.test(t) && /\.skipIf\(!/.test(t);
    });
    expect(gated).toContain("src/lib/db/run-gate-concurrency.test.ts");
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    // 按步骤切开（"      - " 开头），只看同时有 run 与 env.TEST_POSTGRES_URL 的步骤。
    const steps = ci.split(/\n(?=      - )/).filter((step) => /\n        env:\n(?:          .*\n)*?          TEST_POSTGRES_URL: postgres:\/\/[^@\s]+@localhost:5432\//.test(step + "\n"));
    for (const f of gated) expect(steps.some((step) => new RegExp(`(?:^|\\n)(?:      - |        )run: corepack pnpm exec vitest run [^\\n]*\\b${f.replace(/[.]/g, "\\.")}\\b`).test(step)), f).toBe(true);
    // verify 本身不设 TEST_POSTGRES_URL（单元测试照旧用 PGlite）；并发用例的那一步按文件串行跑。
    expect(steps.some((step) => /run: corepack pnpm verify/.test(step))).toBe(false);
    expect(steps.some((step) => /run-gate-concurrency\.test\.ts[^\n]*--no-file-parallelism/.test(step))).toBe(true);
  });
});
