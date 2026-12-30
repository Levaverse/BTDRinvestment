import { randomBytes } from "node:crypto";
import { expect, type APIResponse, type Page, type TestInfo } from "@playwright/test";
import { debugToken } from "./env";

// 一个用例一个运行编号：工作流运行号、重试次数、视口、worker 编号和随机数（plan 3.1）。E2E_RUN_ID 给了就用它作前缀。
export function makeScope(info: TestInfo): string {
  const base = (process.env.E2E_RUN_ID || `${process.env.GITHUB_RUN_ID ?? "local"}a${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`).toLowerCase().replace(/[^a-z0-9]/g, "");
  const project = info.project.name.replace(/[^a-z0-9]/g, "");
  return `e2e-${base.slice(0, 24)}-r${info.retry}-${project}-w${info.workerIndex}-${randomBytes(3).toString("hex")}`;
}

export type JobRow = { job: string; status: string; reason: string | null; details: Record<string, unknown>; cycle_id: string; produced_by: string; finished_at: string | null };
export type ReadBack = { scope: string; status: string; refs: Record<string, string>; mockLog: Array<{ step: string; requests: Array<{ adapter: string; key: string; body: string | null }>; codex: number; mail: Array<{ to: string; subject: string; events: string[] }> }>; tables: Record<string, Array<Record<string, unknown>>> };
export type CycleReport = { cycleId: string; jobs: Array<{ job: string; status: string; reason: string | null }> };
// instance、isolation（E1b 收尾补修，chk3 G3-c-02）：跑这次请求的执行单元（thread 是工作线程号，主线程为 0；calls 是这份模块实例里第几次运行），
// 以及哪几步在新的工作线程里跑过（restart: true 起的那一段；没有 restart 步时不出现）。
export type RunInstance = { thread: number; calls: number };
export type RunResult = { scope: string; scenario: string; refs: Record<string, string>; cycles: CycleReport[]; instance: RunInstance; isolation?: Array<{ steps: string[]; instance: RunInstance }> };
export type Identity = "owner" | "follower" | "followerB" | "other";

/** 调试接口（/api/debug/run）的客户端：请求经 page.request，所以登录 Cookie 与页面共享。 */
export class Run {
  readonly children: Run[] = [];
  constructor(readonly page: Page, readonly scope: string) {}

  /** 同一个用例里另开一个登记过的运行（场景的变体各用各的范围）；用例结束时一起清理。 */
  async child(suffix: string): Promise<Run> {
    const r = new Run(this.page, `${this.scope}-${suffix}`.slice(0, 84));
    await r.register();
    this.children.push(r);
    return r;
  }

  private headers() {
    return { "x-debug-token": debugToken(), "content-type": "application/json" };
  }

  post(body: Record<string, unknown>): Promise<APIResponse> {
    return this.page.request.post("/api/debug/run", { headers: this.headers(), data: body, failOnStatusCode: false });
  }

  async register(): Promise<void> {
    const r = await this.post({ action: "register", scope: this.scope });
    expect(r.status(), await r.text()).toBe(201);
  }

  async scenario(name: string, opts: { variant?: string; step?: string; attempt?: number; data?: Record<string, unknown> } = {}): Promise<RunResult> {
    const r = await this.post({ action: "run", scope: this.scope, scenario: name, ...opts });
    expect(r.status(), await r.text()).toBe(200);
    return (await r.json()) as RunResult;
  }

  async login(identity: Identity, opts: { debug?: boolean } = {}): Promise<void> {
    const r = await this.post({ action: "session", scope: this.scope, identity, debug: opts.debug === true });
    expect(r.status(), await r.text()).toBe(200);
  }

  /** 整读：每张带 scope 的表。给了 table 只读那一张（形状不变，tables 里只有它），rows()、job()、jobIn() 用。 */
  async read(opts: { table?: string } = {}): Promise<ReadBack> {
    const only = opts.table === undefined ? "" : `&table=${encodeURIComponent(opts.table)}`;
    const r = await this.page.request.get(`/api/debug/run?scope=${encodeURIComponent(this.scope)}${only}`, { headers: this.headers(), failOnStatusCode: false });
    expect(r.status(), await r.text()).toBe(200);
    return (await r.json()) as ReadBack;
  }

  // 只读这一张表（E1c 实跑返修）：原来每次都整读 37 张以上的表再取一张，多变体用例里十几次 rows() 就是几百次查询。
  async rows(table: string): Promise<Array<Record<string, unknown>>> {
    return (await this.read({ table })).tables[table] ?? [];
  }

  /** 这次运行里某个任务最近一次的记录。 */
  async job(name: string): Promise<JobRow> {
    const runs = ((await this.rows("job_runs")) as JobRow[]).filter((j) => j.job === name).sort((a, b) => String(b.finished_at ?? "").localeCompare(String(a.finished_at ?? "")));
    expect(runs.length, `没有 ${name} 的任务记录`).toBeGreaterThan(0);
    return runs[0] as JobRow;
  }

  /** 这次运行里 Mock 收到的请求（按适配器过滤）。 */
  async requests(adapter?: string): Promise<Array<{ adapter: string; key: string; body: string | null }>> {
    const log = (await this.read()).mockLog.flatMap((s) => s.requests);
    return adapter ? log.filter((r) => r.adapter === adapter || r.adapter.startsWith(adapter + ":")) : log;
  }

  /** live 范围几张表的行数（run-scope-denied 用来证明没有写入）。 */
  async liveCounts(): Promise<Record<string, number>> {
    const r = await this.page.request.get("/api/debug/run?op=live-counts", { headers: this.headers(), failOnStatusCode: false });
    expect(r.status()).toBe(200);
    return (await r.json()) as Record<string, number>;
  }

  /** 某一步里某个任务的记录（同一个任务在不同步骤里各有一条）。 */
  async jobIn(step: string, name: string): Promise<JobRow> {
    const runs = ((await this.rows("job_runs")) as JobRow[]).filter((j) => j.job === name && j.cycle_id.split(":")[1] === step);
    expect(runs, `步骤 ${step} 里没有 ${name} 的任务记录`).toHaveLength(1);
    return runs[0] as JobRow;
  }

  cleanup(opts: { failAfter?: number } = {}): Promise<APIResponse> {
    const q = opts.failAfter === undefined ? "" : `&failAfter=${opts.failAfter}`;
    return this.page.request.delete(`/api/debug/run?scope=${encodeURIComponent(this.scope)}${q}`, { headers: this.headers(), failOnStatusCode: false });
  }
}

type Cleanable = { readonly scope: string; cleanup(): Promise<Pick<APIResponse, "status">>; read(): Promise<Pick<ReadBack, "status" | "tables">> };

/**
 * 用例结束时按运行编号清理（plan 3.1"清理按登记的编号删除……最后才把登记标为已清理"、S-03）：
 * 每个运行都清一遍（前一个失败或抛错，后面的照样清），清理接口必须返回 200，再读回确认登记已标 cleaned、每张表都是空的；
 * 有一处不对就让用例失败，不让测试库里的残留悄悄留下（地基返修 a5 F6）。
 */
export async function cleanupAll(runs: readonly Cleanable[]): Promise<void> {
  const problems: string[] = [];
  for (const r of runs) {
    try {
      const res = await r.cleanup();
      if (res.status() !== 200) {
        problems.push(`${r.scope}：清理接口返回 ${res.status()}`);
        continue;
      }
      const back = await r.read();
      if (back.status !== "cleaned") problems.push(`${r.scope}：清理后登记状态是 ${back.status}`);
      const left = Object.entries(back.tables).filter(([, rows]) => rows.length > 0).map(([table]) => table);
      if (left.length) problems.push(`${r.scope}：清理后还有数据：${left.join("、")}`);
    } catch (e) {
      problems.push(`${r.scope}：清理时出错（${String(e instanceof Error ? e.message : e).slice(0, 120)}）`);
    }
  }
  if (problems.length) throw new Error(`按运行编号清理没有完成，测试库里可能留了数据：${problems.join("；")}`);
}

