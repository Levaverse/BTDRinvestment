import "server-only";
import { threadId } from "node:worker_threads";
import { createAdapters, type Adapters, type MockLog, type MockSpec } from "@/lib/adapters";
import { fixedClock } from "@/lib/adapters/clock";
import { bindViewer } from "@/lib/auth/session";
import { withWorkerTransaction, workerConnectionUrl } from "@/lib/db/admin";
import { connectionHost } from "@/lib/db/core";
import { chooseWebConnection } from "@/lib/db/slots";
import type { Queryable } from "@/lib/db/types";
import { SCENARIO_CLOCK_REF } from "@/lib/contracts/follow";
import { STEP_CLOCK_REF } from "@/lib/contracts/web-clock";
import { loadRules, type Rules } from "@/lib/policy/rules";
import { runCycle, type CycleReport } from "@/lib/runner/run-cycle";
import { allJobs } from "@/lib/runner/registry";
import { SimulatedCrash, type Clock, type JobContext, type JsonValue } from "@/lib/runner/types";
import { isE2eScope } from "@/lib/runtime";
import { transition } from "@/lib/state/system-state";
import { applyVariant, deepMerge, loadScenario, mergeMocks, resolveValues, type Scenario } from "./scenario";

export { mergeMocks };
import { DebugRequestError } from "./errors";
import { columnCache, IDENT, insertRow, insertSeed, type ColumnCache, type ColumnInfo } from "./seed";

export { insertRow };

// 调试入口背后的实现（plan 3.1）：登记运行、按场景预置数据并用指定时钟触发 runCycle、按运行编号读回契约数据、按登记清理。
// 只接受 e2e- 开头、且已在 e2e_runs 登记的范围；生产里路由先判断环境，令牌正确也是 404（路由负责）。
export { DebugRequestError };

const system = <T,>(fn: (db: Queryable) => Promise<T>) => withWorkerTransaction(fn, { prepare: (db) => bindViewer(db, { kind: "system" }) });

type RunRow = { status: string; seeded: string[]; refs: Record<string, string>; mock_log: unknown[]; cleanup_progress: string[] };

async function runRow(db: Queryable, scope: string): Promise<RunRow | null> {
  const r = await db.query<RunRow>("select status, seeded, refs, mock_log, cleanup_progress from e2e_runs where scope = $1", [scope]);
  return r.rows[0] ?? null;
}

export function assertE2eScope(scope: unknown): asserts scope is string {
  if (!isE2eScope(scope)) throw new DebugRequestError(400, "scope-not-allowed");
}

export async function registerRun(scope: unknown): Promise<{ scope: string; created: boolean }> {
  assertE2eScope(scope);
  return system(async (db) => {
    const existing = await runRow(db, scope);
    if (existing?.status === "cleaned" || existing?.status === "cleaning") throw new DebugRequestError(409, "run-already-cleaned");
    if (existing) return { scope, created: false };
    await db.query("insert into e2e_runs (scope, produced_by) values ($1, 'foundation.debug') on conflict (scope) do nothing", [scope]);
    return { scope, created: true };
  });
}

/**
 * 运行必须已登记且还是 active。以 for share 锁住登记行：清理开始时把它改成 cleaning 要等持锁的写事务提交，
 * 改完之后的写事务读到的不再是 active，一律 409；所以清理开始后不会再有行写进这个范围（a4 审计 F10）。
 */
async function requireActive(db: Queryable, scope: string): Promise<RunRow> {
  const r = await db.query<RunRow>("select status, seeded, refs, mock_log, cleanup_progress from e2e_runs where scope = $1 for share", [scope]);
  const row = r.rows[0];
  if (!row) throw new DebugRequestError(400, "run-not-registered");
  if (row.status !== "active") throw new DebugRequestError(409, "run-not-active");
  return row;
}

/** 场景任务的写入入口：每个事务先核对运行仍是 active（同上，持锁到提交）。 */
export function activeRunDb(scope: string, tx: <T>(fn: (db: Queryable) => Promise<T>) => Promise<T> = system): JobContext["db"] {
  return (fn) =>
    tx(async (db) => {
      await requireActive(db, scope);
      return fn(db);
    });
}

/**
 * 通用夹具入口只用 Mock 适配器，不跟着部署的 ADAPTER_MODE 走（a4 审计 F8，plan 3.1、附录 B.2）：
 * 唯一的例外是计划批准的最小真实链路样板（EDGAR 样板与故意失败，只读、免费），且只在 manual-test 这类开了真实链路的预览上
 * （VERCEL_ENV=preview、REAL_CHAIN_ENABLED=1、ADAPTER_MODE=sandbox）——这时也只有 EDGAR 走真实，其余照旧 Mock。
 */
export const REAL_EDGAR_SCENARIOS = new Set(["edgar-sample", "edgar-failure"]);

export function realEdgarAllowed(scenario: string, env: Record<string, string | undefined> = process.env): boolean {
  return REAL_EDGAR_SCENARIOS.has(scenario) && env.VERCEL_ENV === "preview" && env.REAL_CHAIN_ENABLED === "1" && env.ADAPTER_MODE === "sandbox";
}

export function scenarioAdapters(scenario: string, opts: { mocks: MockSpec; clock: Clock; log: MockLog }, env: Record<string, string | undefined> = process.env): Adapters {
  const adapters = createAdapters({ ...opts, env: { ...env, ADAPTER_MODE: "mock" } });
  if (!realEdgarAllowed(scenario, env)) return adapters;
  return { ...adapters, edgar: createAdapters({ ...opts, env: { ...env, ADAPTER_MODE: "sandbox" } }).edgar };
}

export async function ensureRegistered(scope: unknown): Promise<string> {
  assertE2eScope(scope);
  await system((db) => requireActive(db, scope));
  return scope;
}

/** 场景作者写进 Step.transitions 的写入者：和任务的 produced_by 分开，验收按任务过滤时不会混进来。 */
export const SCENARIO_OPERATOR = "foundation.scenario";

/**
 * 步骤里的模式切换（Step.transitions）：一个事务里按顺序调 transition（operator，同 set-mode.sh），不绕过状态入口直接改表。
 * transition 记状态事件时用的是数据库时刻，这里把这次新增的事件改记成场景给的时刻（场景时钟与真实时间不同）。
 * 同一个运行里每步只做一次（记进 seeded），重跑同一步不会再切、不会多出事件。
 */
async function applyTransitions(scope: string, key: string, list: Array<{ to: "watch" | "shadow" | "trial" | "live"; at: string }>): Promise<void> {
  await system(async (db) => {
    if ((await requireActive(db, scope)).seeded.includes(key)) return;
    for (const t of list) {
      const now = new Date(t.at);
      if (Number.isNaN(now.getTime())) throw new DebugRequestError(400, "bad-transition-time");
      const before = (await db.query<{ id: string }>("select id from state_events where scope = $1", [scope])).rows.map((r) => r.id);
      const r = await transition(db, { kind: "mode", scope, to: t.to, actor: "operator", reason: "scenario set-mode", producedBy: SCENARIO_OPERATOR, now });
      if (!r.ok) throw new DebugRequestError(400, `transition-refused:${r.reason}`);
      await db.query("update state_events set at = $2 where scope = $1 and not (id = any($3::uuid[]))", [scope, now.toISOString(), before]);
    }
    await db.query("update e2e_runs set seeded = seeded || $2::jsonb where scope = $1", [scope, JSON.stringify([key])]);
  });
}

/**
 * instance：跑这次请求的执行单元（E1b 收尾补修，chk3 G3-c-02）。thread 是 node:worker_threads 的 threadId（主线程为 0），
 * calls 是这份模块实例里 runScenario 被调用的次数（含这一次）。restart 步经 src/lib/debug/restart-isolation.ts 在新的工作线程里跑：
 * 新线程有自己的 V8 隔离区和模块实例，读回的 thread 大于 0、calls 是 1，证明之前各步的进程内存没有带过来。
 * isolation：这次请求里哪几步在新的隔离执行单元里跑过（没有 restart 步时不出现）。
 */
export type RunInstance = { thread: number; calls: number };
export type RunResult = {
  scope: string; scenario: string; refs: Record<string, string>; cycles: CycleReport[]; instance: RunInstance;
  isolation?: Array<{ steps: string[]; instance: RunInstance }>;
};
export type RunInput = { scope: unknown; scenario: unknown; variant?: unknown; step?: unknown; attempt?: unknown; data?: Record<string, unknown>; steps?: unknown };

let callsInThisInstance = 0;

/**
 * 核对一次运行请求、选出要跑的步骤，不写任何数据（a4 审计 F11）。steps 是内部入参（路由的请求格式里没有它，
 * 只由 restart-isolation.ts 分段时传）：按给的名字依次选步骤；给了 step 就只跑那一步；都没给就跑全部。
 */
export async function selectRun(input: RunInput): Promise<{ scope: string; scenario: Scenario; steps: Scenario["steps"] }> {
  const scope = await ensureRegistered(input.scope);
  if (typeof input.scenario !== "string") throw new DebugRequestError(400, "scenario-required");
  let scenario: Scenario;
  try {
    scenario = applyVariant(loadScenario(input.scenario), typeof input.variant === "string" ? input.variant : undefined);
  } catch (error) {
    throw new DebugRequestError(400, error instanceof Error ? error.message : "bad-scenario");
  }
  // 先核对请求本身（点名的步骤存在），再写任何数据：无效的请求不能先灌种子、记 seeded（a4 审计 F11）。
  let steps: Scenario["steps"];
  if (Array.isArray(input.steps)) {
    const picked = input.steps.map((name) => scenario.steps.find((s) => s.name === name));
    if (picked.length === 0 || picked.some((s) => s === undefined)) throw new DebugRequestError(400, "no-such-step");
    steps = picked as Scenario["steps"];
  } else {
    steps = typeof input.step === "string" ? scenario.steps.filter((s) => s.name === input.step) : scenario.steps;
  }
  if (steps.length === 0) throw new DebugRequestError(400, "no-such-step");
  // 点名的任务都已在各板块的 jobs.ts 里登记（E1b G-g1-07、G-g1-05）：上游板块还没交付时（例如 disclosures.scan、rules.decide），
  // 照样先拒绝再写数据，回 400 与缺的任务名，不先灌种子、记 seeded 再由 runCycle 抛出没有分类的错误（路由只能回 500 internal）。
  const known = new Set(allJobs().map((j) => j.name));
  const undelivered = [...new Set(steps.flatMap((s) => s.jobs ?? []))].filter((name) => !known.has(name));
  if (undelivered.length) throw new DebugRequestError(400, `jobs-not-delivered:${undelivered.join(",")}`);
  return { scope, scenario, steps };
}

/**
 * 运行一个场景：第一次先灌它的种子，再按顺序跑步骤（给了 step 就只跑那一步）。在当前执行单元里跑，不看 restart 标记；
 * 调试入口经 restart-isolation.ts#runScenarioRequest 调它，restart: true 的步骤由那里换到新的工作线程。
 */
export async function runScenario(input: RunInput): Promise<RunResult> {
  callsInThisInstance += 1;
  const instance: RunInstance = { thread: threadId, calls: callsInThisInstance };
  const { scope, scenario, steps } = await selectRun(input);
  // "~clock" 记下这次运行最近一次场景的时钟（"now" 已换成当时的时刻）：e2e- 范围里网页写跟投登记时取它作登记时间
  // （src/lib/contracts/follow.ts#claimRegisteredAt，发起人 2026-12-29 定，报告第 6 条）。它不是 "@名字"，不参与编号推导。
  const refs: Record<string, string> = { [SCENARIO_CLOCK_REF]: scenario.clock };
  const ctxValues = { scope, clock: scenario.clock, refs };
  const seed = resolveValues(scenario.seed, ctxValues);
  const baseData = resolveValues(deepMerge(scenario.data, input.data ?? {}), ctxValues);
  const baseMocks = resolveValues(scenario.mocks, ctxValues);
  // 这次请求里共用的列信息（E1c 实跑返修）：场景种子与各步种子按表一次写入，列信息只查一次，不是每行一次。
  const columns: ColumnCache = columnCache();
  await system(async (db) => {
    const row = await requireActive(db, scope);
    const seedKey = typeof input.variant === "string" ? `${scenario.name}@${input.variant}` : scenario.name;
    if (row.seeded.includes(seedKey)) return;
    await insertSeed(db, scope, seed, "fixture", columns);
    await db.query("update e2e_runs set seeded = seeded || $2::jsonb, refs = refs || $3::jsonb where scope = $1", [scope, JSON.stringify([seedKey]), JSON.stringify(refs)]);
  });
  const attempt = typeof input.attempt === "number" && Number.isInteger(input.attempt) && input.attempt > 0 ? input.attempt : 1;
  const rules = loadRules((baseData.rulesOverride as Partial<Rules> | undefined) ?? undefined);
  const cycles: CycleReport[] = [];
  for (const step of steps) {
    const stepCtx = { scope, clock: scenario.clock, refs, data: baseData };
    const clockIso = step.clock ? resolveValues(step.clock, stepCtx) : scenario.clock;
    if (step.seed) {
      const stepSeed = resolveValues(step.seed, stepCtx);
      await system(async (db) => {
        const already = (await requireActive(db, scope)).seeded.includes(`${scenario.name}#${step.name}`);
        if (already) return;
        await insertSeed(db, scope, stepSeed, "fixture", columns);
        await db.query("update e2e_runs set seeded = seeded || $2::jsonb, refs = refs || $3::jsonb where scope = $1", [scope, JSON.stringify([`${scenario.name}#${step.name}`]), JSON.stringify(refs)]);
      });
    }
    if (step.transitions?.length) await applyTransitions(scope, `${scenario.name}#${step.name}@transitions`, step.transitions.map((t) => ({ to: t.to, at: resolveValues(t.at ?? clockIso, stepCtx) })));
    const clock = fixedClock(clockIso);
    const log: MockLog = { requests: [], codex: [], mail: [] };
    const mocks = mergeMocks(baseMocks, resolveValues(step.mocks ?? {}, stepCtx)) as MockSpec;
    const data = deepMerge(baseData, resolveValues(step.data ?? {}, stepCtx)) as Record<string, JsonValue>;
    const ctx: JobContext = {
      scope,
      cycleId: `${scenario.name}:${step.name}:${clockIso}:${attempt}`,
      now: clock.now(),
      clock,
      adapters: scenarioAdapters(scenario.name, { mocks, clock, log }),
      rules,
      db: activeRunDb(scope),
      fault(point) {
        if (step.crashAt === point) throw new SimulatedCrash(point);
      },
      totpSecret: () => (typeof data.totpSecret === "string" ? data.totpSecret : null),
      ensureRunnerLock: async () => true,
      scenario: { name: scenario.name, step: step.name, data },
    };
    const report = await runCycle({ ctx, only: step.jobs });
    cycles.push(report);
    // 第五轮审查 F2："~step-clock" 记下最近跑完的那一步的时钟，只给固定时钟的场景写（"now" 的场景不写，网页写入由数据库 now() 定）；
    // e2e- 范围里网页经 W-36、W-37 提交指令和赎回时取它作提交时刻（src/lib/contracts/web-clock.ts#webSubmittedAt）。
    if (!scenario.clockIsNow) refs[STEP_CLOCK_REF] = new Date(clockIso).toISOString();
    await system((db) =>
      // "now" 的场景把同一运行里早先固定时钟场景留下的 "~step-clock" 去掉（$4），免得网页写入取到别的场景的时钟。
      db.query("update e2e_runs set mock_log = mock_log || $2::jsonb, refs = (case when $4::boolean then refs - $5::text else refs end) || $3::jsonb where scope = $1 and status = 'active'", [
        scope,
        JSON.stringify([{ step: `${scenario.name}:${step.name}`, requests: log.requests.map((r) => ({ adapter: r.adapter, key: r.key, body: r.body?.slice(0, 2000) ?? null })), codex: log.codex.length, mail: log.mail.map((m) => ({ to: m.to, subject: m.subject, events: m.events ?? [] })) }]),
        JSON.stringify(refs),
        scenario.clockIsNow === true,
        STEP_CLOCK_REF,
      ]),
    );
  }
  return { scope, scenario: scenario.name, refs, cycles, instance };
}

const REDACT: Record<string, string[]> = { command_secrets: ["code"], disclosure_documents: ["body"] };
/**
 * 读回时整列不选的列（地基修订 8 返修第 2 轮 F5）：验证器动态码的去重摘要只有百万种取值，等于明文，不随读回返回；
 * 后台角色也没有这一列的 select 权限（迁移 20270101130000_foundation_action_auth.sql）。
 */
export const READ_BACK_OMIT: Readonly<Record<string, readonly string[]>> = Object.freeze({ action_auth_challenges: Object.freeze(["proof_digest"]) });
/**
 * 按范围读回每张表的行数上限（S-82）：默认 500。E1b 第三轮返修（G3-c-04）：prices:split 的 two-step 两步分别写两个来源的整段日线
 * （256、261 个交易日 × 2 = 512、522 行），锁定断言要读 2027-01-08 那两条；无排序地截取 500 行，按交易日顺序写入的合规实现可能读不到。
 * price_bars 放宽到 2000 行（约 4 年 × 2 个来源），其余表不变。
 */
export const READ_BACK_LIMIT: Readonly<Record<string, number>> = Object.freeze({ price_bars: 2000 });
export const readBackLimit = (table: string): number => (Object.hasOwn(READ_BACK_LIMIT, table) ? (READ_BACK_LIMIT[table] as number) : 500);

/**
 * 带 scope 列的基表与它们的列（E1c 实跑返修）：一次查询同时拿到表清单和每张表的列，按表名、ordinal_position 排好；
 * 读回与清理在一次请求里共用这一份，不再对每张表各查一次列名。表的先后与原来的 scopedTables 相同（按表名）。
 */
async function scopedCatalog(db: Queryable): Promise<{ tables: string[]; columns: ColumnCache }> {
  const r = await db.query<ColumnInfo & { table_name: string }>(`
    select c.table_name, c.column_name, c.data_type, c.udt_name from information_schema.columns c
     where c.table_schema = current_schema() and c.table_name in (
       select s.table_name from information_schema.columns s join information_schema.tables t on t.table_schema = s.table_schema and t.table_name = s.table_name
        where s.table_schema = current_schema() and s.column_name = 'scope' and t.table_type = 'BASE TABLE')
     order by c.table_name, c.ordinal_position`);
  const columns = columnCache();
  for (const c of r.rows) {
    if (!IDENT.test(c.table_name)) continue;
    let cols = columns.get(c.table_name);
    if (!cols) columns.set(c.table_name, (cols = new Map()));
    cols.set(c.column_name, { column_name: c.column_name, data_type: c.data_type, udt_name: c.udt_name });
  }
  return { tables: [...columns.keys()], columns };
}

export type ReadBack = { scope: string; status: string; refs: Record<string, string>; mockLog: unknown[]; tables: Record<string, Array<Record<string, unknown>>> };

/**
 * 读回用的列清单（E1b G-g4-02）：date 列在 SQL 里转成 YYYY-MM-DD 字符串。node-postgres 把 date 解析成进程时区的午夜，
 * 柏林时区里 2027-01-05 会序列化成 2027-01-04T23:00:00.000Z，按前 10 位取日期的用例就错一天；date[] 同样逐个转成字符串。
 * 其余列（含 timestamptz）原样，读回格式不变。列信息取自 scopedCatalog 的同一份清单。
 */
function readColumns(cols: Map<string, ColumnInfo> | undefined, omit: readonly string[] = []): string {
  const list = [...(cols?.values() ?? [])].filter((c) => IDENT.test(c.column_name) && !omit.includes(c.column_name));
  if (list.length === 0) return "*";
  return list
    .map((c) => {
      if (c.data_type === "date") return `to_char(${c.column_name}, 'YYYY-MM-DD') as ${c.column_name}`;
      if (c.data_type === "ARRAY" && c.udt_name === "_date") return `(select array_agg(to_char(d, 'YYYY-MM-DD')) from unnest(${c.column_name}) as d) as ${c.column_name}`;
      return c.column_name;
    })
    .join(", ");
}

/**
 * 按运行编号读回：这个范围在每张带 scope 的表里的行（动态码只说有没有，披露正文只给长度）。
 * table（E1c 实跑返修）：只读这一张表（e2e/support/run.ts 的 rows()、job()、jobIn() 用），返回形状不变，tables 里只有这一张；
 * 不是带 scope 的基表（或是 e2e_runs）时 tables 为空，和整读之后取不到这张表一样。
 */
export async function readBack(scope: unknown, opts: { table?: string | null } = {}): Promise<ReadBack> {
  assertE2eScope(scope);
  return system(async (db) => {
    const run = await runRow(db, scope);
    if (!run) throw new DebugRequestError(400, "run-not-registered");
    const catalog = await scopedCatalog(db);
    const only = typeof opts.table === "string" ? opts.table : null;
    const tables: ReadBack["tables"] = {};
    for (const t of catalog.tables) {
      if (t === "e2e_runs" || (only !== null && t !== only)) continue;
      const rows = (await db.query<Record<string, unknown>>(`select ${readColumns(catalog.columns.get(t), Object.hasOwn(READ_BACK_OMIT, t) ? READ_BACK_OMIT[t] : [])} from ${t} where scope = $1 limit ${readBackLimit(t)}`, [scope])).rows;
      for (const r of rows) for (const col of REDACT[t] ?? []) if (col in r) r[col] = r[col] === null ? null : `[redacted:${String(r[col]).length}]`;
      tables[t] = rows;
    }
    return { scope, status: run.status, refs: run.refs, mockLog: run.mock_log, tables };
  });
}

/**
 * 网页角色只读得到本人行的表（地基修订 8 返修第 3 轮 F3：读策略不认 owner、system）。PR 预览里后台连接也是 preview_web，
 * 以 system 身份 `delete … where scope = $1` 看不到这些行（delete 的条件要过读策略），删不掉。
 * 清理这些表时先按这个范围 followers 里的每一位逐个绑定跟投人身份、删他本人的行，再改回 system 照常整范围删一遍
 * （测试库、integration 的后台角色 test_worker 走后台策略，那一遍就删全部）。表按名字排序，这张表排在 followers 之前，续清时名单还在。
 */
export const FOLLOWER_ONLY_TABLES: readonly string[] = Object.freeze(["action_auth_challenges"]);

async function deleteScopedRows(db: Queryable, table: string, scope: string): Promise<void> {
  if (FOLLOWER_ONLY_TABLES.includes(table)) {
    const ids = (await db.query<{ id: string }>("select id::text as id from followers where scope = $1", [scope])).rows.map((r) => r.id);
    for (const id of ids) {
      await bindViewer(db, { kind: "follower", followerId: id });
      await db.query(`delete from ${table} where scope = $1 and follower_id::text = $2`, [scope, id]);
    }
    await bindViewer(db, { kind: "system" });
  }
  await db.query(`delete from ${table} where scope = $1`, [scope]);
}

export class CleanupInterrupted extends Error {
  readonly done: string[];
  constructor(done: string[]) {
    super("cleanup-interrupted");
    this.done = done;
  }
}

/**
 * 按登记的编号逐表删除；中途失败可以续清；最后才把登记标为已清理。可以重复调用。
 * E1c 实跑返修：先单独提交 cleaning（拿行锁，等正在写这个范围的事务提交；此后的写入一律 409），再在一个事务里逐表删掉
 * 每张表（含已记完成的表，见下）、记进度并标 cleaned——原来每张表各开一个事务、最后再整体扫一遍，往返多出几倍。
 * failAfter（续清演练用）：删掉还没清的前 failAfter 张表（一个事务，进度一起记）后报中断，状态留在 cleaning，下次调用接着清。
 */
export async function cleanupRun(scope: unknown, opts: { failAfter?: number } = {}): Promise<{ scope: string; tables: number; status: "cleaned" }> {
  assertE2eScope(scope);
  const { tables, done } = await system(async (db) => {
    const run = await runRow(db, scope);
    if (!run) throw new DebugRequestError(400, "run-not-registered");
    // 改成 cleaning 要拿行锁：正在写这个范围的事务（requireActive 的 for share）提交之前，这里会等。
    if (run.status === "active") await db.query("update e2e_runs set status = 'cleaning' where scope = $1", [scope]);
    return { tables: (await scopedCatalog(db)).tables.filter((t) => t !== "e2e_runs"), done: run.cleanup_progress };
  });
  const pending = tables.filter((t) => !done.includes(t));
  if (opts.failAfter !== undefined && opts.failAfter < pending.length) {
    const part = pending.slice(0, Math.max(0, Math.ceil(opts.failAfter)));
    if (part.length) {
      await system(async (db) => {
        for (const t of part) await deleteScopedRows(db, t, scope);
        await db.query("update e2e_runs set cleanup_progress = cleanup_progress || $2::jsonb where scope = $1", [scope, JSON.stringify(part)]);
      });
    }
    throw new CleanupInterrupted([...done, ...part]);
  }
  // 同一个事务里删每一张表（已记完成的表也再删一遍）：万一有漏网的行（例如清理开始前就在跑、此后才提交的写入），
  // 也在这里删掉，保证"已清理"时读回为空，重复清理也不会因为跳过已完成的表而留下残留（a4 审计 F10，plan 3.1、6.1 S-03）。
  await system(async (db) => {
    for (const t of tables) await deleteScopedRows(db, t, scope);
    await db.query("update e2e_runs set status = 'cleaned', cleaned_at = now(), mock_log = '[]'::jsonb, cleanup_progress = cleanup_progress || $2::jsonb where scope = $1", [scope, JSON.stringify(pending)]);
  });
  return { scope, tables: tables.length, status: "cleaned" };
}

/** run-scope-denied 用：live 范围几张表的行数（只是计数，不含内容）。 */
export async function liveCounts(): Promise<Record<string, number>> {
  return system(async (db) => {
    const out: Record<string, number> = {};
    for (const t of ["job_runs", "e2e_runs", "commands", "real_chain_records"]) {
      const r = await db.query<{ n: string }>(`select count(*)::text as n from ${t} where scope = 'live'`);
      out[t] = Number(r.rows[0]?.n ?? "0");
    }
    return out;
  });
}

/**
 * 预检用：两条连接各自连着哪个项目（实际主机名的第一段，去掉 -pooler）；按实际的连接选择规则取（integration 不进槽位，第三次审查 F9）。
 * 主机按 pg 驱动的解析取：查询参数 host= 会覆盖网址里的主机名（a4 审计 F7），不用 URL.hostname。
 */
export function connectionProjects(env: Record<string, string | undefined> = process.env): { databaseProject: string | null; workerProject: string | null } {
  const projectOf = (url: string | undefined): string | null => connectionHost(url)?.split(".")[0]?.replace(/-pooler$/, "") || null;
  return { databaseProject: projectOf(chooseWebConnection(env).url), workerProject: projectOf(workerConnectionUrl(env)) };
}

/** 写入前预检（e2e/support/global-setup.ts）要核对的两条连接：网页事务和场景真正写入用的后台事务，各自的登录角色与项目编号。 */
export async function databaseIdentity(): Promise<{ databaseRole: string; databaseProject: string | null; workerRole: string; workerProject: string | null }> {
  const { withWebTransaction } = await import("@/lib/db/server");
  const role = await withWebTransaction(async (db) => (await db.query<{ r: string }>("select current_user::text as r")).rows[0]?.r ?? "", { readOnly: true });
  const workerRole = await withWorkerTransaction(async (db) => (await db.query<{ r: string }>("select current_user::text as r")).rows[0]?.r ?? "", { readOnly: true });
  return { databaseRole: role, workerRole, ...connectionProjects() };
}
