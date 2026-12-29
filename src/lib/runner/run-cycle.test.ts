import { describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { cycleHealthy, type JobRun } from "./job-runs";
import { runCycle } from "./run-cycle";
import type { JobContext, JobDefinition } from "./types";

// 第二次审查 F16、F17。
const job: JobDefinition = { name: "prices.daily", module: "prices", due: () => true, run: async () => ({ status: "ok" }) };
const ctxWith = (db: Queryable) => ({ scope: "e2e-cycle-1", cycleId: "cycle-1", now: new Date("2027-01-05T15:00:00Z"), db: <T,>(fn: (q: Queryable) => Promise<T>) => fn(db) }) as unknown as JobContext;

describe("runCycle 记不下结果（F16）", () => {
  it("写回结果失败：报告里这个任务记失败，不报成功", async () => {
    const db: Queryable = { query: async (sql: string) => { if (sql.trim().startsWith("update")) throw new Error("save failed"); return { rows: [], rowCount: 1 }; } } as unknown as Queryable;
    const report = await runCycle({ ctx: ctxWith(db), jobs: [job] });
    expect(report.jobs).toEqual([{ job: "prices.daily", status: "failed", reason: "result-not-recorded" }]);
  });
  it("写回没报错、但一行都没改到：同样记失败（第三次审查 F10）", async () => {
    const db: Queryable = { query: async (sql: string) => ({ rows: [], rowCount: sql.trim().startsWith("update") ? 0 : 1 }) } as unknown as Queryable;
    expect((await runCycle({ ctx: ctxWith(db), jobs: [job] })).jobs).toEqual([{ job: "prices.daily", status: "failed", reason: "result-not-recorded" }]);
  });
  it("写回成功：照常报成功", async () => {
    const db: Queryable = { query: async () => ({ rows: [], rowCount: 1 }) } as unknown as Queryable;
    expect((await runCycle({ ctx: ctxWith(db), jobs: [job] })).jobs[0]?.status).toBe("ok");
  });
});

describe("cycleHealthy（F17）", () => {
  const run = (status: JobRun["status"], expected = true): JobRun => ({ scope: "e2e-cycle-1", cycleId: "c", job: `j-${status}`, expected, status, reason: null, finishedAt: null });
  it("推迟不算做完：只要有一个应跑的任务推迟，就不健康；全部推迟更不健康", () => {
    expect(cycleHealthy([run("deferred")])).toBe(false);
    expect(cycleHealthy([run("ok"), run("deferred")])).toBe(false);
  });
  it("成功、或查过没有要做的事（跳过）算做完；漏跑、失败、中断不算；没有应跑的任务不算健康", () => {
    expect(cycleHealthy([run("ok"), run("skipped")])).toBe(true);
    for (const bad of ["missed", "failed", "crashed", "pending"] as const) expect(cycleHealthy([run("ok"), run(bad)]), bad).toBe(false);
    expect(cycleHealthy([run("deferred", false)])).toBe(false);
    expect(cycleHealthy([run("ok"), run("deferred", false)])).toBe(true);
  });
});
