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

const { RunClosedError, withSessionWrite } = await import("@/lib/auth/session");
const { cleanupRun, readBack, registerRun } = await import("@/lib/debug/run");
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
