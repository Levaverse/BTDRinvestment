import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// 调试入口背后的实现，用 PGlite 里的 test_worker 实跑（后台事务换成测试库，其余照旧）。
let tdb: TestDb;
// 后台连接的角色：默认 test_worker；返修第 3 轮 F3 的用例换成 test_web，模拟 PR 预览里后台连接也是网页角色（preview_web）。
const workerRole = vi.hoisted(() => ({ name: "test_worker" }));
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as(workerRole.name, async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));

// 合成的"没交付的任务"名（vi.mock 的工厂会被提到文件最前，常量也要经 vi.hoisted 提前）。
const { UNDELIVERED_A, UNDELIVERED_B } = vi.hoisted(() => ({ UNDELIVERED_A: "synthetic.undelivered-scan", UNDELIVERED_B: "synthetic.undelivered-decide" }));

// 合成场景（只给步骤级模式切换的用例用）：其余场景照旧从文件读。
vi.mock("./scenario", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./scenario")>();
  const synthetic = orig.ScenarioSchema.parse({
    name: "synthetic-transitions",
    label: "步骤级模式切换",
    module: "foundation",
    clock: "2027-01-11T15:00:00Z",
    seed: { system_state: [{ mode: "trial", pause_level: "none", updated_by: "fixture" }] },
    steps: [{ name: "again", jobs: [], transitions: [{ to: "watch", at: "2027-01-08T21:00:00.000Z" }, { to: "trial", at: "~clock-30m" }] }],
  });
  // 只有时钟的合成场景（登记时间取场景时钟的用例用；follow-claim 本身要预置 prices 板块的表）。
  const clockOnly = orig.ScenarioSchema.parse({ name: "synthetic-claim-clock", label: "场景时钟", module: "foundation", clock: "2027-02-03T15:00:00Z", seed: {}, steps: [{ name: "seed", jobs: [] }] });
  const synthetics: Record<string, import("./scenario").Scenario> = {
    "synthetic-transitions": { ...synthetic, clock: "2027-01-11T15:00:00Z" },
    "synthetic-claim-clock": { ...clockOnly, clock: "2027-02-03T15:00:00Z" },
    // 第五轮审查 F2：固定时钟、两步（第二步自带时钟）；以及时钟写 "now" 的场景。
    "synthetic-step-clock": {
      ...orig.ScenarioSchema.parse({ name: "synthetic-step-clock", label: "步骤时钟", module: "foundation", clock: "2027-02-01T16:00:00Z", seed: {}, steps: [{ name: "start", jobs: [] }, { name: "later", clock: "~clock+30m", jobs: [] }] }),
      clock: "2027-02-01T16:00:00Z",
      clockIsNow: false,
    },
    // E1b G-g1-07：点名了还没交付的任务，种子写一行，看拒绝时有没有先灌进去。
    // E1b 第二轮收尾（E1c rules 参考实现发现）：原来点名的是 disclosures.scan、rules.decide，板块一交付 jobs.ts 这条就变红（交付条件"verify 全绿"达不到）。
    // 改成任何板块都不会登记的合成任务名（不是任务名表里的名字，前缀也不是板块 ID），用例只证明"点名的任务不在 allJobs() 里就先拒绝"，不依赖哪个板块交付没有。
    "synthetic-undelivered": {
      ...orig.ScenarioSchema.parse({ name: "synthetic-undelivered", label: "未交付的任务", module: "foundation", clock: "2027-01-05T15:00:00Z", seed: { system_state: [{ mode: "live", pause_level: "none", updated_by: "fixture" }] }, steps: [{ name: "scan", jobs: ["foundation.self-check", UNDELIVERED_A] }, { name: "decide", jobs: [UNDELIVERED_B] }] }),
      clock: "2027-01-05T15:00:00Z",
    },
    "synthetic-now-clock": { ...orig.ScenarioSchema.parse({ name: "synthetic-now-clock", label: "真实时钟", module: "foundation", clock: "now", seed: {}, steps: [{ name: "start", jobs: [] }] }), clock: new Date().toISOString(), clockIsNow: true },
  };
  return { ...orig, loadScenario: (name: string) => synthetics[name] ?? orig.loadScenario(name) };
});

const { activeRunDb, cleanupRun, readBack, registerRun, runScenario, scenarioAdapters, SCENARIO_OPERATOR } = await import("./run");
const { DebugRequestError } = await import("./errors");
const { claimRegisteredAt } = await import("@/lib/contracts/follow");
const { webSubmittedAt } = await import("@/lib/contracts/web-clock");

beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

const count = async (table: string, scope: string) =>
  tdb.as("test_migrator", async (q) => Number((await q.query<{ n: string }>(`select count(*)::text as n from ${table} where scope = $1`, [scope])).rows[0]?.n));

describe("runScenario", () => {
  it("a4-F11 点名不存在的步骤：先拒绝（400），不灌种子、不记 seeded", async () => {
    const scope = "e2e-a4-f11-step";
    await registerRun(scope);
    await expect(runScenario({ scope, scenario: "command-verified", step: "no-such-step" })).rejects.toMatchObject({ status: 400, message: "no-such-step" });
    expect(await count("commands", scope)).toBe(0);
    expect(await count("sell_proposals", scope)).toBe(0);
    const run = await tdb.as("test_migrator", async (q) => (await q.query<{ seeded: string[] }>("select seeded from e2e_runs where scope = $1", [scope])).rows[0]);
    expect(run?.seeded).toEqual([]);
  });
});

describe("e2e- 范围的跟投登记时间取场景时钟（发起人 2026-12-29 定，报告第 6 条）", () => {
  it("跑过场景后 claimRegisteredAt 返回这次运行的场景时钟；没跑过场景、live 都返回 null（由数据库 now() 写）", async () => {
    const scope = "e2e-decision-claim-clock";
    await registerRun(scope);
    const read = () => tdb.as("test_web", (q) => claimRegisteredAt(q, scope));
    expect(await read()).toBeNull();
    await runScenario({ scope, scenario: "synthetic-claim-clock", step: "seed" });
    expect(await read()).toBe("2027-02-03T15:00:00.000Z");
    // 场景时钟不进 "@名字" 的编号推导，读回里能看到它。
    expect((await readBack(scope)).refs["~clock"]).toBe("2027-02-03T15:00:00Z");
    expect(await tdb.as("test_web", (q) => claimRegisteredAt(q, "live"))).toBeNull();
  });
});

describe("e2e- 范围的网页提交时刻取固定时钟场景最近一步的时钟（第五轮审查 F2，W-36、W-37）", () => {
  it("固定时钟：每跑完一步 webSubmittedAt 就是那一步的时钟；之后跑 \"now\" 的场景就清掉，回到数据库 now()；live 返回 null", async () => {
    const scope = "e2e-r5-step-clock";
    await registerRun(scope);
    const read = () => tdb.as("test_web", (q) => webSubmittedAt(q, scope));
    expect(await read()).toBeNull();
    await runScenario({ scope, scenario: "synthetic-step-clock", step: "start" });
    expect(await read()).toBe("2027-02-01T16:00:00.000Z");
    await runScenario({ scope, scenario: "synthetic-step-clock", step: "later" });
    expect(await read()).toBe("2027-02-01T16:30:00.000Z");
    await runScenario({ scope, scenario: "synthetic-now-clock", step: "start" });
    expect(await read()).toBeNull();
    expect(await tdb.as("test_web", (q) => webSubmittedAt(q, "live"))).toBeNull();
  });
});

describe("步骤级模式切换（地基返修收尾，a6 F30）", () => {
  it("跑任务之前经 transition 以 operator 身份真的切出再切回；状态事件记场景时刻；重跑同一步不再切", async () => {
    const scope = "e2e-closeout-transitions";
    await registerRun(scope);
    await runScenario({ scope, scenario: "synthetic-transitions", step: "again" });
    const read = async () =>
      tdb.as("test_migrator", async (q) => ({
        state: (await q.query<{ mode: string; updated_by: string }>("select mode, updated_by from system_state where scope = $1", [scope])).rows,
        events: (await q.query<{ kind: string; from_value: string; to_value: string; actor: string; produced_by: string; at: Date }>(
          "select kind, from_value, to_value, actor, produced_by, at from state_events where scope = $1 order by at", [scope],
        )).rows.map((e) => ({ ...e, at: new Date(e.at).toISOString() })),
      }));
    const first = await read();
    expect(first.state).toEqual([{ mode: "trial", updated_by: SCENARIO_OPERATOR }]);
    expect(first.events).toEqual([
      { kind: "mode", from_value: "trial", to_value: "watch", actor: "operator", produced_by: SCENARIO_OPERATOR, at: "2027-01-08T21:00:00.000Z" },
      { kind: "mode", from_value: "watch", to_value: "trial", actor: "operator", produced_by: SCENARIO_OPERATOR, at: "2027-01-11T14:30:00.000Z" },
    ]);
    await runScenario({ scope, scenario: "synthetic-transitions", step: "again", attempt: 2 });
    expect(await read()).toEqual(first);
  });
});

describe("清理之后不再有写入（a4 审计 F10）", () => {
  it("a4-F10 运行开始清理后，场景任务的写入入口一律 409，不执行写入", async () => {
    const scope = "e2e-a4-f10-writer";
    await registerRun(scope);
    const write = activeRunDb(scope);
    await write((db) => db.query("insert into job_runs (scope, produced_by, cycle_id, job, status) values ($1, 'test', 'c1', 'j', 'ok')", [scope]));
    await cleanupRun(scope);
    let ran = false;
    await expect(
      write(async (db) => {
        ran = true;
        return db.query("insert into job_runs (scope, produced_by, cycle_id, job, status) values ($1, 'test', 'c2', 'j', 'ok')", [scope]);
      }),
    ).rejects.toBeInstanceOf(DebugRequestError);
    expect(ran).toBe(false);
    expect(await count("job_runs", scope)).toBe(0);
  });

  it("a4-F10 标为已清理之前再扫一遍：已记完成的表里又出现的行也删掉，读回为空", async () => {
    const scope = "e2e-a4-f10-sweep";
    await registerRun(scope);
    // 第一次清理在删任何表之前中断：状态已是 cleaning。
    await expect(cleanupRun(scope, { failAfter: 0 })).rejects.toThrow("cleanup-interrupted");
    // 模拟"表已记为清理完成、之后又有行写进来"（旧实现会因为跳过已完成的表而留下它）。
    await tdb.as("test_migrator", async (q) => {
      await q.query("insert into job_runs (scope, produced_by, cycle_id, job, status) values ($1, 'test', 'late', 'j', 'ok')", [scope]);
      await q.query("update e2e_runs set cleanup_progress = '[\"job_runs\"]'::jsonb where scope = $1", [scope]);
    });
    expect(await cleanupRun(scope)).toMatchObject({ status: "cleaned" });
    const back = await readBack(scope);
    expect(back.status).toBe("cleaned");
    expect(Object.entries(back.tables).filter(([, rows]) => rows.length > 0)).toEqual([]);
  });

  // 地基修订 8 返修第 2 轮 F5：验证器动态码的去重摘要不随调试读回返回（整读、只读这一张表都一样），后台角色也读不到这一列。
  it("返修第 2 轮 F5：读回 action_auth_challenges 不带 proof_digest，其余列照常", async () => {
    const scope = "e2e-f5-readback-digest";
    await registerRun(scope);
    const digest = "d".repeat(64);
    await tdb.as("test_migrator", (q) => q.query(
      `insert into action_auth_challenges (scope, produced_by, follower_id, privy_user_id, session_ref, action, method, challenge, expires_at, used_at, proof_digest)
       values ($1, 'foundation.step-up', gen_random_uuid(), 'did:privy:mockfollowera000000000000', $2, 'follow-claim', 'totp', $3, now() + interval '5 minutes', now(), $4)`,
      [scope, "s".repeat(64), "c".repeat(43), digest],
    ));
    for (const back of [await readBack(scope), await readBack(scope, { table: "action_auth_challenges" })]) {
      const rows = back.tables.action_auth_challenges ?? [];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ method: "totp", action: "follow-claim" });
      expect(rows[0]?.used_at).not.toBeNull();
      expect(Object.keys(rows[0] ?? {})).not.toContain("proof_digest");
      expect(JSON.stringify(back)).not.toContain(digest);
    }
    const denied = await tdb.as("test_worker", (q) => q.query("select proof_digest from action_auth_challenges where scope = $1", [scope])).then(() => "read", (e: unknown) => String(e));
    expect(denied).toMatch(/permission denied/);
    expect(await cleanupRun(scope)).toMatchObject({ status: "cleaned" });
  });
});

describe("返修第 3 轮 F3：动态码去重摘要只对本人可读，清理照常", () => {
  const A = "00000000-0000-4000-8000-0000000f3a01";
  const B = "00000000-0000-4000-8000-0000000f3b02";
  const C = "00000000-0000-4000-8000-0000000f3c03";
  const D = "00000000-0000-4000-8000-0000000f3d04";
  const seedTwo = async (scope: string, [A, B]: readonly [string, string]) => {
    await registerRun(scope);
    await tdb.as("test_migrator", async (q) => {
      for (const [id, n] of [[A, "a"], [B, "b"]] as const) {
        await q.query(
          "insert into followers (id, scope, produced_by, privy_user_id, signer_address, email, approved_at, status) values ($1, $2, 'fixture', $3, '0x00000000000000000000000000000000000000d1', 'f@example.com', now(), 'approved')",
          [id, scope, `did:privy:f3${n}`],
        );
        await q.query(
          `insert into action_auth_challenges (scope, produced_by, follower_id, privy_user_id, session_ref, action, method, challenge, expires_at, used_at, proof_digest)
           values ($1, 'foundation.step-up', $2, $3, $4, 'follow-claim', 'totp', $5, now() + interval '5 minutes', now(), $6)`,
          [scope, id, `did:privy:f3${n}`, "s".repeat(64), n.repeat(43), n.repeat(64)],
        );
      }
    });
  };
  const visible = (scope: string, opts: { viewer?: string; followerId?: string }) =>
    tdb.as("test_web", async (q) => (await q.query<{ follower_id: string; proof_digest: string }>(
      "select follower_id::text as follower_id, proof_digest from action_auth_challenges where scope = $1 order by follower_id", [scope],
    )).rows, opts);

  it("网页角色以发起人、system 身份或不绑定，读不到任何人的挑战与摘要；跟投人只读得到自己的", async () => {
    const scope = "e2e-f3-digest-web-read";
    await seedTwo(scope, [A, B]);
    expect(await visible(scope, { viewer: "owner" })).toEqual([]);
    expect(await visible(scope, { viewer: "system" })).toEqual([]);
    expect(await visible(scope, {})).toEqual([]);
    expect(await visible(scope, { viewer: "system", followerId: B })).toEqual([{ follower_id: B, proof_digest: "b".repeat(64) }]);
    expect(await visible(scope, { followerId: A })).toEqual([{ follower_id: A, proof_digest: "a".repeat(64) }]);
    // 去重查询按别人的摘要查也查不到（只看得见本人的行）。
    expect((await tdb.as("test_web", (q) => q.query("select 1 from action_auth_challenges where scope = $1 and proof_digest = $2", [scope, "b".repeat(64)]), { followerId: A })).rows).toEqual([]);
    expect(await cleanupRun(scope)).toMatchObject({ status: "cleaned" });
  });

  it("后台连接是网页角色时（PR 预览的 preview_web）：清理逐位绑定跟投人删掉这张表的行，不留残留", async () => {
    const scope = "e2e-f3-digest-cleanup-web";
    await seedTwo(scope, [C, D]);
    workerRole.name = "test_web";
    try {
      expect(await cleanupRun(scope)).toMatchObject({ status: "cleaned" });
    } finally {
      workerRole.name = "test_worker";
    }
    const left = await tdb.as("test_migrator", async (q) => (await q.query<{ n: string }>("select count(*)::text as n from action_auth_challenges where scope = $1", [scope])).rows[0]?.n);
    expect(left).toBe("0");
  });
});

describe("scenarioAdapters（a4 审计 F8）", () => {
  const opts = () => ({ mocks: {}, clock: { now: () => new Date("2027-01-05T16:00:00Z") }, log: { requests: [], codex: [], mail: [] } });
  const manualTest = { VERCEL_ENV: "preview", REAL_CHAIN_ENABLED: "1", ADAPTER_MODE: "sandbox", VERCEL_GIT_COMMIT_REF: "manual-test" };
  const reals = (a: ReturnType<typeof scenarioAdapters>) => Object.entries(a).filter(([, v]) => typeof v === "object" && v !== null && "real" in v && (v as { real: boolean }).real).map(([k]) => k);

  it("a4-F8 sandbox 部署上跑一般场景：每个适配器都是 Mock", () => {
    expect(reals(scenarioAdapters("foundation-self-check", opts(), manualTest))).toEqual([]);
    expect(reals(scenarioAdapters("chain-sample", opts(), manualTest))).toEqual([]);
    expect(reals(scenarioAdapters("privy-sample", opts(), manualTest))).toEqual([]);
  });
  it("a4-F8 只有计划批准的 EDGAR 样板、且在开了真实链路的 sandbox 预览上，EDGAR 才走真实；其余仍是 Mock", () => {
    expect(reals(scenarioAdapters("edgar-sample", opts(), manualTest))).toEqual(["edgar"]);
    expect(reals(scenarioAdapters("edgar-failure", opts(), manualTest))).toEqual(["edgar"]);
    expect(reals(scenarioAdapters("edgar-sample", opts(), { ...manualTest, REAL_CHAIN_ENABLED: undefined }))).toEqual([]);
    expect(reals(scenarioAdapters("edgar-sample", opts(), { ...manualTest, ADAPTER_MODE: "mock" }))).toEqual([]);
    expect(reals(scenarioAdapters("edgar-sample", opts(), { ...manualTest, VERCEL_ENV: undefined }))).toEqual([]);
  });
});

describe("读回里 date 列按业务日返回（E1b G-g4-02）", () => {
  // node-postgres 把 date 解析成进程时区的午夜：柏林时区里 2027-01-05 序列化成 2027-01-04T23:00:00.000Z，按前 10 位取日期就错一天。
  // 读回在 SQL 里把 date 列转成 YYYY-MM-DD 字符串，不再经驱动的时区换算；时刻列（timestamptz）沿用原来的格式。
  it.each(["UTC", "Europe/Berlin"])("G-g4-02 进程时区 %s：decision_date、valid_until、opened_on、expires_on 读回都是写入的那一天", async (tz) => {
    const saved = process.env.TZ;
    process.env.TZ = tz;
    try {
      const scope = `e2e-g4-02-${tz.toLowerCase().replace(/[^a-z]/g, "")}`;
      await registerRun(scope);
      await runScenario({ scope, scenario: "decision-buy" });
      const back = JSON.parse(JSON.stringify(await readBack(scope))) as { tables: Record<string, Array<Record<string, unknown>>> };
      expect(back.tables.decisions?.[0]).toMatchObject({ decision_date: "2027-01-05", valid_until: "2027-01-19" });
      expect(back.tables.buy_rounds?.[0]).toMatchObject({ opened_on: "2027-01-05", expires_on: "2027-01-19" });
      // 时刻列照旧是完整的 ISO 时刻。
      expect(String(back.tables.decisions?.[0]?.created_at)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      await cleanupRun(scope);
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});

describe("场景点名的任务还没交付：先拒绝，不灌种子（E1b G-g1-07、G-g1-05）", () => {
  it("G-g1-07 400 jobs-not-delivered，列出缺的任务名；不写种子、不记 seeded、不留 job_runs", async () => {
    const scope = "e2e-g1-07-undelivered";
    await registerRun(scope);
    // 前提由测试自己保证：这两个合成名确实不在 allJobs() 里（与哪个板块交付没有无关）。
    const { allJobs } = await import("@/lib/runner/registry");
    expect(allJobs().map((j) => j.name)).not.toEqual(expect.arrayContaining([UNDELIVERED_A]));
    expect(allJobs().map((j) => j.name)).not.toEqual(expect.arrayContaining([UNDELIVERED_B]));
    await expect(runScenario({ scope, scenario: "synthetic-undelivered" })).rejects.toMatchObject({ status: 400, message: `jobs-not-delivered:${UNDELIVERED_A},${UNDELIVERED_B}` });
    // 只跑一步时只看这一步点名的任务。
    await expect(runScenario({ scope, scenario: "synthetic-undelivered", step: "decide" })).rejects.toMatchObject({ status: 400, message: `jobs-not-delivered:${UNDELIVERED_B}` });
    expect(await count("system_state", scope)).toBe(0);
    expect(await count("job_runs", scope)).toBe(0);
    const run = await tdb.as("test_migrator", async (q) => (await q.query<{ seeded: string[] }>("select seeded from e2e_runs where scope = $1", [scope])).rows[0]);
    expect(run?.seeded).toEqual([]);
    await cleanupRun(scope);
  });
  it("G-g1-07 错误类型是 DebugRequestError（路由回 400 和这条简因，不是 500 internal）", async () => {
    const scope = "e2e-g1-07-type";
    await registerRun(scope);
    await expect(runScenario({ scope, scenario: "synthetic-undelivered" })).rejects.toBeInstanceOf(DebugRequestError);
    await cleanupRun(scope);
  });
});
