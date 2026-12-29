import { describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { cycleTime, lastCycle, MAX_GAP_SLOTS, MISSED_JOB, missedSlots, recordMissedSlots, slotStart } from "./missed";
import type { JobContext, JobDefinition } from "./types";

// 漏跑可查（第四次审查 F24）：上一轮之后错过的 5 分钟时刻登记成应跑未跑。
const base = { scope: "live", cycleId: "live:x", now: new Date(0) } as unknown as JobContext;
const at = (iso: string) => new Date(iso);
// 只在整点那一刻到点的任务（例如心跳），和每 5 分钟都到点的任务（例如处理网页指令）。
const hourly: JobDefinition = { name: "notify.heartbeat", module: "notify", due: (c) => c.now.getUTCMinutes() === 0, run: async () => ({ status: "ok" }) };
const every: JobDefinition = { name: "console.commands", module: "console", due: () => true, run: async () => ({ status: "ok" }) };
const never: JobDefinition = { name: "foundation.self-check", module: "foundation", due: () => false, run: async () => ({ status: "ok" }) };

describe("missedSlots", () => {
  it("上一轮 10:00、这一轮 10:20：10:05、10:10、10:15 三个时刻漏了；上一轮还没跑完的时刻记 cycle-overlap", () => {
    const r = missedSlots({ last: at("2027-01-05T15:00:00Z"), lastFinished: at("2027-01-05T15:12:00Z"), now: at("2027-01-05T15:20:30Z"), jobs: [hourly, every, never], base });
    expect(r.slots.map((s) => [s.at.toISOString(), s.due, s.reason])).toEqual([
      ["2027-01-05T15:05:00.000Z", ["console.commands"], "cycle-overlap"],
      ["2027-01-05T15:10:00.000Z", ["console.commands"], "cycle-overlap"],
      ["2027-01-05T15:15:00.000Z", ["console.commands"], "runner-not-running"],
    ]);
    expect(r.truncatedBefore).toBeNull();
  });
  it("相邻两轮没有漏；没有任务到点的时刻不记；due() 抛错按到点", () => {
    expect(missedSlots({ last: at("2027-01-05T15:00:00Z"), lastFinished: null, now: at("2027-01-05T15:05:10Z"), jobs: [every], base }).slots).toEqual([]);
    expect(missedSlots({ last: at("2027-01-05T15:00:00Z"), lastFinished: null, now: at("2027-01-05T15:30:00Z"), jobs: [never], base }).slots).toEqual([]);
    const throwing: JobDefinition = { ...never, name: "rules.decide", due: () => { throw new Error("x"); } };
    expect(missedSlots({ last: at("2027-01-05T15:00:00Z"), lastFinished: null, now: at("2027-01-05T15:10:00Z"), jobs: [throwing], base }).slots).toHaveLength(1);
  });
  it("停机超过 7 天：只逐个检查最近 7 天，更早的记一个截断点", () => {
    const r = missedSlots({ last: at("2027-01-01T00:00:00Z"), lastFinished: null, now: at("2027-01-20T00:00:00Z"), jobs: [hourly], base });
    expect(r.slots).toHaveLength(MAX_GAP_SLOTS / 12);
    expect(r.truncatedBefore?.toISOString()).toBe("2027-01-13T00:00:00.000Z");
  });
  it("轮次编号与时刻", () => {
    expect(cycleTime("live:2027-01-05T15:05:00.000Z")?.toISOString()).toBe("2027-01-05T15:05:00.000Z");
    expect(cycleTime("e2e-x:main")).toBeNull();
    expect(slotStart(at("2027-01-05T15:09:59Z")).toISOString()).toBe("2027-01-05T15:05:00.000Z");
  });
});

describe("recordMissedSlots / lastCycle", () => {
  it("每个漏掉的时刻一行：expected = true、停在 pending（读出来就是漏跑），created_at 是那个时刻", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const db = { query: async (sql: string, params?: unknown[]) => (calls.push({ sql, params }), { rows: [], rowCount: 1 }) } as unknown as Queryable;
    const r = missedSlots({ last: at("2027-01-05T15:00:00Z"), lastFinished: null, now: at("2027-01-05T15:15:00Z"), jobs: [every], base });
    expect(await recordMissedSlots(db, "live", r, at("2027-01-05T15:15:00Z"))).toBe(2);
    expect(calls[0]?.sql).toMatch(/insert into job_runs .* values \(\$1, 'foundation\.run-cycle', \$2, \$3, \$4, true, 'pending', \$5/s);
    expect(calls[0]?.params?.slice(0, 5)).toEqual(["live", "2027-01-05T15:05:00.000Z", "live:2027-01-05T15:05:00.000Z", MISSED_JOB, "runner-not-running"]);
  });
  it("上一轮取 live 范围里最近的轮次和它最后结束的时间", async () => {
    const db = { query: async (sql: string) => ({ rows: sql.includes("max(cycle_id)") ? [{ c: "live:2027-01-05T15:00:00.000Z" }] : [{ f: "2027-01-05T15:03:00Z" }] }) } as unknown as Queryable;
    expect(await lastCycle(db, "live", "live:2027-01-05T15:20:00.000Z")).toEqual({ at: at("2027-01-05T15:00:00Z"), finished: at("2027-01-05T15:03:00Z") });
    const empty = { query: async () => ({ rows: [{ c: null }] }) } as unknown as Queryable;
    expect(await lastCycle(empty, "live", "live:x")).toBeNull();
  });
});
