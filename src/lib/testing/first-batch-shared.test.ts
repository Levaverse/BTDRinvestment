import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdapters, type MockSpec } from "@/lib/adapters";
import { MOCK_USERS, SESSION_COOKIE } from "@/lib/auth/identities";
import { CommandSubmission, markCommandExecuted, verifiedCommands } from "@/lib/contracts/command";
import type { Queryable } from "@/lib/db/types";
import { enqueue } from "@/lib/notify/outbox";
import { acquireRunnerLock } from "@/lib/runner/lock";
import { createTestDb, localPostgresUrl, rejected, type TestDb } from "./pglite";

// 最终审查 r14 F5（原 R11-F5、RK-040、RK-041）：第一批 disclosures、console、notify 按测试身份调用地基共享接口的最小用例，
// 以及 console 用同一条合成指令走"审批 → 入队 → 中断 → 恢复"。和 admit-concurrency.test.ts 一样只在设了 TEST_POSTGRES_URL
// （CI 的 PostgreSQL 服务容器，只许本机回环地址）时跑：会话级咨询锁（runner 锁）、两条连接争同一行，PGlite 只有一个会话测不出来。
// 测试身份：范围 e2e-first-batch，网页角色 test_web（预览上是 preview_web）、后台角色 test_worker（预览上是 preview_worker）；
// 无权角色：生产角色 prod_web、prod_worker（不能进 business_test），以及网页角色写 live 范围（行级权限只放行 e2e- 范围）。
// 只用 docs/wiring.md 的 W 行（W-16 EDGAR 适配器、W-13 requireOwner、W-04 enqueue、W-10/W-36 指令契约）和 runner 锁；
// 板块自己的那一段（disclosures 写 disclosures 表、console 核验指令）在这里用一句 SQL 代替，写法照迁移里的列。
const URL = process.env.TEST_POSTGRES_URL;
const SCOPE = "e2e-first-batch";
const SECRET = "first-batch-mock-session-secret-0123456789";

let db: TestDb;
const jar = new Map<string, string>();
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined) }) }));
// session.ts 的网页事务：换成测试库上以 test_web 执行的事务（prepare 里绑定身份，与 withWebTransaction 相同）。
vi.mock("@/lib/db/server", () => ({
  withWebTransaction: async <T,>(fn: (q: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (q: Queryable) => Promise<void> } = {}) =>
    db.as("test_web", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
}));

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const settledWithin = async (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
const count = async (table: string, where: string, params: unknown[]) =>
  db.as("test_migrator", async (q) => Number((await q.query<{ n: string }>(`select count(*)::text as n from ${table} where ${where}`, params)).rows[0]?.n));
/** 以生产角色读测试库的表：没有 business_test 的使用权限，一律被拒。 */
const prodDenied = (role: "prod_web" | "prod_worker", table: string) =>
  db.as(role, (q) => q.query(`select 1 from ${db.schema}.${table} limit 1`)).then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));

describe.skipIf(!URL)("第一批按测试身份调用共享接口（只在 TEST_POSTGRES_URL 的 PostgreSQL 上跑）", () => {
  let second: Client;
  beforeAll(async () => {
    if (!URL || !localPostgresUrl(URL)) throw new Error("TEST_POSTGRES_URL 只许指向本机");
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("AUTH_ADAPTER", "mock");
    vi.stubEnv("MOCK_SESSION_SECRET", SECRET);
    db = await createTestDb("test");
    const pg = await import("pg");
    second = new pg.Client({ connectionString: URL });
    await second.connect();
  }, 120_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await second?.end();
    await db?.close();
  });
  /** 第二条连接上的后台事务（test_worker）；fn 抛错就回滚。 */
  const onSecond = async <T,>(fn: (q: Queryable) => Promise<T>): Promise<T> => {
    await second.query("begin");
    await second.query("set local role test_worker");
    await second.query(`set local search_path to ${db.schema}, pg_catalog`);
    try {
      const out = await fn({
        query: async <R,>(sql: string, params?: unknown[]) => {
          const r = await second.query(sql, params);
          return { rows: r.rows as R[], rowCount: r.rowCount ?? r.rows.length };
        },
      } as Queryable);
      await second.query("commit");
      return out;
    } catch (error) {
      await second.query("rollback");
      throw error;
    }
  };

  it("W-16 disclosures 读披露：测试身份经 Mock EDGAR 读到清单与正文，写进 e2e- 范围再以网页角色读回；拦截页算读取失败；无权角色被拒", async () => {
    const scenario = (name: string) => JSON.parse(readFileSync(join(process.cwd(), "e2e/fixtures/scenarios", `${name}.json`), "utf8")) as { mocks: MockSpec };
    const edgar = createAdapters({ mocks: { edgar: { ...scenario("foundation-mocks").mocks.edgar, ...scenario("edgar-sample").mocks.edgar } }, env: { ADAPTER_MODE: "mock" } }).edgar;
    // 输入：Mock EDGAR 的提交清单（W-16 的夹具 edgar-sample，继承 foundation-mocks）。
    const subs = await edgar.submissions();
    if (!subs.ok) throw new Error(subs.reason);
    expect(subs.value.filings.map((f) => [f.accession, f.form])).toEqual([["0001899123-27-000004", "6-K"], ["0001899123-27-000003", "6-K"]]);
    expect(await edgar.document("0001899123-27-000004", "synthetic6k.htm")).toMatchObject({ ok: true });
    expect(await edgar.document("0001899123-27-000003", "synthetic6k.htm")).toEqual({ ok: false, reason: "blocked-page" });
    // 持久化（W-16"不持久化，由 disclosures 写"）：disclosures 的后台任务以后台角色写，同一编号写两次只留一条。
    for (let i = 0; i < 2; i += 1) {
      await db.as("test_worker", async (q) => {
        for (const f of subs.value.filings) {
          await q.query(
            "insert into disclosures (scope, produced_by, accession, form, filed_at, complete) values ($1, 'disclosures.scan', $2, $3, $4, false) on conflict (scope, accession) do nothing",
            [SCOPE, f.accession, f.form, f.acceptance],
          );
        }
      });
    }
    // 读回：网页角色（W-16 的测试身份）读到同样两条。
    const back = await db.as("test_web", async (q) => (await q.query<{ accession: string; form: string; produced_by: string }>(
      "select accession, form, produced_by from disclosures where scope = $1 order by accession desc", [SCOPE])).rows);
    expect(back).toEqual([
      { accession: "0001899123-27-000004", form: "6-K", produced_by: "disclosures.scan" },
      { accession: "0001899123-27-000003", form: "6-K", produced_by: "disclosures.scan" },
    ]);
    // 无权角色：网页角色写 live 范围被行级权限拒；生产角色进不了测试库。
    const live = await db.as("test_web", (q) => rejected(q, "insert into disclosures (scope, produced_by, accession, form) values ('live', 'disclosures.scan', '0001899123-27-000009', '6-K')"));
    expect(live).toMatch(/row-level security/);
    expect(await prodDenied("prod_web", "disclosures")).toMatch(/permission denied/);
    expect(await prodDenied("prod_worker", "disclosures")).toMatch(/permission denied/);
    expect(await count("disclosures", "scope = 'live'", [])).toBe(0);
  });

  it("W-13 console 身份检查：Mock 登录的发起人过 requireOwner、读回身份与范围；跟投人、其他人 403，没登录 401；行级权限下没绑定身份读不到跟投人；无权角色被拒", async () => {
    const { mockSessionValue, requireFollower, requireOwner, findFollower } = await import("@/lib/auth/session");
    const followerId = await db.as("test_web", async (q) => (await q.query<{ id: string }>(
      "insert into followers (scope, produced_by, privy_user_id, signer_address, email, approved_at, status) values ($1, 'fixture', $2, '0x00000000000000000000000000000000000000a1', 'a@example.invalid', now(), 'approved') returning id",
      [SCOPE, MOCK_USERS.follower])).rows[0]!.id, { viewer: "system" });
    const loginAs = (user: string | null) => {
      jar.clear();
      if (user) jar.set(SESSION_COOKIE, mockSessionValue(user, SCOPE, false));
    };
    loginAs(MOCK_USERS.owner);
    const owner = await requireOwner();
    expect(owner).toMatchObject({ ok: true, value: { role: "owner", viewer: { userId: MOCK_USERS.owner, scope: SCOPE, via: "mock" } } });
    loginAs(MOCK_USERS.follower);
    expect(await requireOwner()).toEqual({ ok: false, status: 403 });
    expect(await requireFollower()).toMatchObject({ ok: true, value: { role: "follower", follower: { id: followerId, privyUserId: MOCK_USERS.follower } } });
    loginAs(MOCK_USERS.other);
    expect(await requireOwner()).toEqual({ ok: false, status: 403 });
    loginAs(null);
    expect(await requireOwner()).toEqual({ ok: false, status: 401 });
    // 行级权限：网页角色不绑定身份读不到跟投人名单（resolveViewer 只在绑定 system 时读）；生产角色进不了测试库。
    expect(await db.as("test_web", (q) => findFollower(q, SCOPE, MOCK_USERS.follower))).toBeNull();
    expect(await prodDenied("prod_web", "followers")).toMatch(/permission denied/);
  });

  it("W-04 notify 发件箱去重：同一事件键写两次（含两条连接同时写）只留一条，读回原样；网页角色写 live 与生产角色被拒", async () => {
    const input = { scope: SCOPE, eventKey: "first-batch:once", level: "immediate" as const, template: "generic" as const, params: { title: "one" }, producedBy: "notify.test" };
    expect(await db.as("test_worker", (q) => enqueue(q, input))).toEqual({ created: true });
    expect(await db.as("test_worker", (q) => enqueue(q, { ...input, params: { title: "two" } }))).toEqual({ created: false });
    // 两条连接同时写另一个键：后到的等先到的提交，然后什么都不写。
    const key = { ...input, eventKey: "first-batch:race" };
    const firstIn = deferred();
    const release = deferred();
    const first = db.as("test_worker", async (q) => {
      const r = await enqueue(q, key);
      firstIn.resolve();
      await release.promise;
      return r;
    });
    await firstIn.promise;
    const other = onSecond((q) => enqueue(q, key));
    expect(await settledWithin(other, 500), "先到的没提交时后到的应在等唯一键").toBe(false);
    release.resolve();
    expect(await first).toEqual({ created: true });
    expect(await other).toEqual({ created: false });
    const rows = await db.as("test_web", async (q) => (await q.query<{ event_key: string; params: unknown; status: string }>(
      "select event_key, params, status from notifications where scope = $1 order by event_key", [SCOPE])).rows);
    expect(rows).toEqual([
      { event_key: "first-batch:once", params: { title: "one" }, status: "pending" },
      { event_key: "first-batch:race", params: { title: "one" }, status: "pending" },
    ]);
    const live = await db.as("test_web", async (q) => {
      await q.query("savepoint probe");
      return enqueue(q, { ...input, scope: "live" }).then(() => null, async (e: unknown) => {
        await q.query("rollback to savepoint probe");
        return e instanceof Error ? e.message : String(e);
      });
    });
    expect(live).toMatch(/row-level security/);
    expect(await prodDenied("prod_worker", "notifications")).toMatch(/permission denied/);
    expect(await count("notifications", "scope = 'live'", [])).toBe(0);
  });

  it("console 同一条合成指令：审批 → 核验入队 → runner 锁失效且执行中断 → 新 runner 取锁后凭同一核验继续，只执行一次", async () => {
    const now = new Date("2027-01-05T15:00:00Z");
    // 1. 审批：发起人提交一条要动态码的合成指令（W-36 的正文契约），网页角色同一事务写指令和动态码。
    const body = CommandSubmission.parse({ kind: "approve-follower", target: "first-batch-follower", payload: { followerId: "first-batch-follower" }, code: "123456" });
    const commandId = await db.as("test_web", async (q) => {
      const id = (await q.query<{ id: string }>(
        "insert into commands (scope, produced_by, kind, target, payload, submitted_at) values ($1, 'console.web', $2, $3, $4::jsonb, $5) returning id",
        [SCOPE, body.kind, body.target, JSON.stringify(body.payload), now.toISOString()],
      )).rows[0]!.id;
      await q.query("insert into command_secrets (scope, produced_by, command_id, code) values ($1, 'console.web', $2, $3)", [SCOPE, id, body.code]);
      return id;
    }, { viewer: "owner" });
    // 2. 核验与入队：runner A 取得唯一的 runner 锁；console.commands 核对动态码后标记已核验、删掉动态码（这一句代替 console 的实现）。
    const a = await acquireRunnerLock(URL);
    expect(a).not.toBeNull();
    expect(await acquireRunnerLock(URL), "A 在时第二个 runner 取不到锁").toBeNull();
    const verifiedAt = "2027-01-05T15:00:05.000Z";
    await db.as("test_worker", async (q) => {
      await q.query("update commands set verify_status = 'verified', verified_at = $3 where scope = $1 and id = $2 and verify_status = 'pending'", [SCOPE, commandId, verifiedAt]);
      await q.query("delete from command_secrets where scope = $1 and command_id = $2", [SCOPE, commandId]);
    });
    const queued = await db.as("test_worker", (q) => verifiedCommands(q, SCOPE, now));
    expect(queued.map((c) => [c.id, c.kind, c.verifyStatus, c.execStatus])).toEqual([[commandId, "approve-follower", "verified", "pending"]]);
    // 3. 中断：A 执行到一半进程中断（事务回滚，副作用不留），同时 A 的锁连接被断开（凭证失效），A 自查锁已不在、停下。
    const crash = new Error("模拟进程中断");
    await expect(db.as("test_worker", async (q) => {
      const [cmd] = await verifiedCommands(q, SCOPE, now);
      await enqueue(q, { scope: SCOPE, eventKey: `command:${cmd!.id}`, level: "immediate", template: "follower-approved-info", producedBy: "console.commands" });
      throw crash;
    })).rejects.toBe(crash);
    const holder = await second.query<{ pid: number }>("select pid from pg_locks where locktype = 'advisory' and granted and pid <> pg_backend_pid()");
    expect(holder.rows).toHaveLength(1);
    const pid = holder.rows[0]!.pid;
    await second.query("select pg_terminate_backend($1)", [pid]);
    // pg_terminate_backend 只发信号：等那个后端真的退出（锁随之释放）再往下。
    for (let i = 0; i < 100; i += 1) {
      if ((await second.query("select 1 from pg_stat_activity where pid = $1", [pid])).rows.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await a!.held()).toBe(false);
    expect(await count("notifications", "scope = $1 and event_key = $2", [SCOPE, `command:${commandId}`])).toBe(0);
    // 4. 恢复：新的 runner B 取得锁；队列里还是同一条指令、同一次核验（verified_at 不变，没有新的动态码），由 B 执行一次。
    const b = await acquireRunnerLock(URL);
    expect(b).not.toBeNull();
    try {
      const again = await db.as("test_worker", (q) => verifiedCommands(q, SCOPE, now));
      expect(again.map((c) => [c.id, c.verifiedAt])).toEqual([[commandId, verifiedAt]]);
      expect(await count("command_secrets", "scope = $1 and command_id = $2", [SCOPE, commandId])).toBe(0);
      const executing = deferred();
      const release = deferred();
      const run = db.as("test_worker", async (q) => {
        expect(await b!.held()).toBe(true);
        const [cmd] = await verifiedCommands(q, SCOPE, now);
        await enqueue(q, { scope: SCOPE, eventKey: `command:${cmd!.id}`, level: "immediate", template: "follower-approved-info", producedBy: "console.commands" });
        const r = await markCommandExecuted(q, { scope: SCOPE, commandId: cmd!.id, status: "done", at: now });
        executing.resolve();
        await release.promise;
        return r;
      });
      await executing.promise;
      // A 留下的执行（另一条连接）同时再执行同一条：等 B 提交，然后什么都不改。
      const stale = onSecond((q) => markCommandExecuted(q, { scope: SCOPE, commandId, status: "done", at: now }));
      expect(await settledWithin(stale, 500), "B 没提交时重复执行应在等这一行").toBe(false);
      release.resolve();
      expect(await run).toEqual({ applied: true });
      expect(await stale).toEqual({ applied: false, reason: "not-pending" });
      // 重跑一轮：队列空了，再回写与再入队都不生效。
      expect(await db.as("test_worker", (q) => verifiedCommands(q, SCOPE, now))).toEqual([]);
      expect(await db.as("test_worker", (q) => markCommandExecuted(q, { scope: SCOPE, commandId, status: "done", at: now }))).toEqual({ applied: false, reason: "not-pending" });
      const final = await db.as("test_web", async (q) => (await q.query<{ verify_status: string; exec_status: string; executed_at: Date }>(
        "select verify_status, exec_status, executed_at from commands where scope = $1 and id = $2", [SCOPE, commandId])).rows[0]);
      expect(final).toMatchObject({ verify_status: "verified", exec_status: "done" });
      expect(new Date(final!.executed_at).toISOString()).toBe(now.toISOString());
      expect(await count("notifications", "scope = $1 and event_key = $2", [SCOPE, `command:${commandId}`])).toBe(1);
    } finally {
      await b!.release();
      await a!.release();
    }
  });
});
