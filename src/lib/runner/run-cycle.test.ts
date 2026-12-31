import { describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { cycleHealthy, expectedVersusActual, type JobRun } from "./job-runs";
import { guardEgress } from "@/lib/adapters/http";
import { REQUEST_COUNTS_JOB, runCycle, shortReason } from "./run-cycle";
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

describe("每轮记下各服务的请求数（第三次审查 F18，plan 3.1）", () => {
  const calling: JobDefinition = { name: "disclosures.scan", module: "disclosures", due: () => true, run: async () => {
    try { guardEgress("edgar"); } catch { /* Mock 模式下被挡下，同样计数 */ }
    return { status: "ok" };
  } };
  const recorder = () => {
    const inserts: Array<{ sql: string; params?: unknown[] }> = [];
    const db = { query: async (sql: string, params?: unknown[]) => { if (sql.includes(REQUEST_COUNTS_JOB) || (params ?? []).includes(REQUEST_COUNTS_JOB)) inserts.push({ sql, params }); return { rows: [], rowCount: 1 }; } } as unknown as Queryable;
    return { db, inserts };
  };
  it("live：报告里有这一轮的分服务计数，并落库一行（expected 为假）", async () => {
    const { db, inserts } = recorder();
    const report = await runCycle({ ctx: { ...ctxWith(db), scope: "live" } as JobContext, jobs: [calling] });
    expect(report.requests).toEqual({ real: {}, blocked: { edgar: 1 } });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.sql).toMatch(/insert into job_runs .* values \(\$1, 'foundation\.run-cycle', \$2, \$3, false, 'ok'/s);
    expect(JSON.parse(String(inserts[0]?.params?.[3]))).toEqual({ real: {}, blocked: { edgar: 1 } });
  });
  it("e2e 范围：只写进报告，不多落一行（锁定用例按行数断言）", async () => {
    const { db, inserts } = recorder();
    const report = await runCycle({ ctx: ctxWith(db), jobs: [calling] });
    expect(report.requests?.blocked).toEqual({ edgar: 1 });
    expect(inserts).toEqual([]);
  });
});

describe("失败原因只留受控类别（第四次审查 F21、第三次审查 F11）", () => {
  it("异常原文里的动态码、短口令、连接串都不进原因", () => {
    const code = "1".repeat(6);
    for (const message of [`otp=${code}`, `code ${code}`, `otp-${code}`, "password hunter2 rejected", "postgresql://u:p@h/db", "Bearer abc.def"]) {
      const r = shortReason(new Error(message));
      expect(r, message).toBe("Error");
      expect(r).not.toContain(code);
    }
    expect(shortReason(`otp=${code}`)).toBe("Error");
    expect(shortReason({ toString: () => code })).toBe("Error");
  });
  it("消息本身是原因代码的保留；类名照留", () => {
    expect(shortReason(new Error("result-not-recorded"))).toBe("Error: result-not-recorded");
    expect(shortReason(new Error("http-404"))).toBe("Error: http-404");
    expect(shortReason(new TypeError("x"))).toBe("TypeError: x");
    const named = new Error("w22-pending-pause-check-failed");
    named.name = "Bad name; 123456";
    expect(shortReason(named)).toBe("Error: w22-pending-pause-check-failed");
  });
});

describe("应跑清单与重跑（第四次审查 F22、F23）", () => {
  it("给出应跑清单时，清单里的任务一律按应跑算：库里写着 expected = false 的失败也让这一轮不健康", async () => {
    const db = { query: async () => ({ rows: [{ job: "rules.decide", expected: false, status: "failed" }, { job: "prices.daily", expected: true, status: "ok" }] }) } as unknown as Queryable;
    const runs = await expectedVersusActual(db, "live", "cycle", ["rules.decide", "prices.daily"]);
    expect(runs.find((r) => r.job === "rules.decide")?.expected).toBe(true);
    expect(cycleHealthy(runs)).toBe(false);
    const pendingRow = { query: async () => ({ rows: [{ job: "rules.decide", expected: false, status: "pending" }] }) } as unknown as Queryable;
    expect((await expectedVersusActual(pendingRow, "live", "cycle", ["rules.decide"]))[0]?.status).toBe("missed");
  });
  it("同一个 cycleId 重跑：登记把上次的 ok 清回 pending；这次写回失败，库里读到的是漏跑，不是上次的成功", async () => {
    const row = { job: "prices.daily", expected: true, status: "ok" as string, reason: null as string | null };
    const db = {
      query: async (sql: string) => {
        if (sql.trim().startsWith("insert") && /on conflict \(scope, cycle_id, job\) do update set expected = true, status = 'pending'/.test(sql)) row.status = "pending";
        if (sql.trim().startsWith("update")) throw new Error("write failed");
        return { rows: [row], rowCount: 1 };
      },
    } as unknown as Queryable;
    const report = await runCycle({ ctx: ctxWith(db), jobs: [{ ...job, run: async () => ({ status: "failed" }) }] });
    expect(report.jobs[0]?.status).toBe("failed");
    const runs = await expectedVersusActual(db, "e2e-cycle-1", "cycle-1");
    expect(runs[0]?.status).toBe("missed");
    expect(cycleHealthy(runs)).toBe(false);
  });
});
