import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { effectivePause, hasPendingPause } from "./pending-pause";
import { acknowledged, transition } from "./system-state";

const now = new Date("2027-01-05T15:00:00Z");
const P = "foundation.test";

describe("系统状态（W-03、W-22）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  it("停买可以升级为全停；自动任务不能把暂停解除", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-state-1";
      expect((await transition(q, { kind: "pause", scope: s, level: "buy", reason: "R4", flag: "R4", basis: "0000000000-27-000001", actor: "auto", producedBy: P, now })).state.pauseLevel).toBe("buy");
      expect((await transition(q, { kind: "pause", scope: s, level: "all", reason: "mismatch", actor: "auto", producedBy: P, now })).state.pauseLevel).toBe("all");
      expect((await transition(q, { kind: "pause", scope: s, level: "buy", reason: "again", actor: "auto", producedBy: P, now })).state.pauseLevel).toBe("all");
      const r = await transition(q, { kind: "resume", scope: s, commandId: "00000000-0000-4000-8000-000000000001", actor: "auto", producedBy: P, now });
      expect(r.ok).toBe(false);
      expect(r.state.pauseLevel).toBe("all");
    });
  });

  it("没有核验过的恢复指令，恢复被拒、状态不变；带核验过的才解除，并记下已知晓的红线", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-state-2";
      await transition(q, { kind: "pause", scope: s, level: "buy", reason: "R4", flag: "R4", basis: "0000000000-27-000001", actor: "auto", producedBy: P, now });
      // 指令在暂停之后提交（恢复要晚于最新的暂停，第四次审查 F20；原来用数据库 now()，早于测试时钟里的暂停）。
      const pending = (await q.query<{ id: string }>("insert into commands (scope, produced_by, kind, submitted_at) values ($1, 'fixture', 'resume', $2) returning id", [s, "2027-01-05T15:01:00Z"])).rows[0]?.id ?? "";
      expect((await transition(q, { kind: "resume", scope: s, commandId: pending, actor: "owner", producedBy: P, now })).ok).toBe(false);
      await q.query("update commands set verify_status = 'verified', verified_at = now() where id = $1", [pending]);
      const ok = await transition(q, { kind: "resume", scope: s, commandId: pending, actor: "owner", producedBy: P, now });
      expect(ok.ok).toBe(true);
      expect(ok.state.pauseLevel).toBe("none");
      expect(acknowledged(ok.state, "R4", "0000000000-27-000001")).toBe(true);
      expect((await transition(q, { kind: "resume", scope: s, commandId: pending, actor: "owner", producedBy: P, now })).ok).toBe(false);
      const events = await q.query("select kind from state_events where scope = $1 order by at, kind", [s]);
      expect(events.rows.map((r) => (r as { kind: string }).kind)).toEqual(["pause", "resume"]);
    });
  });

  it("模式只由服务器脚本切换", async () => {
    await db.as("test_worker", async (q) => {
      expect((await transition(q, { kind: "mode", scope: "e2e-state-3", to: "live", actor: "owner", reason: "x", producedBy: P, now })).ok).toBe(false);
      expect((await transition(q, { kind: "mode", scope: "e2e-state-3", to: "shadow", actor: "operator", reason: "set-mode.sh", producedBy: P, now })).state.mode).toBe("shadow");
    });
  });

  it("有未处理的暂停指令就按全停；读不到数据库也按有暂停", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-state-4";
      await transition(q, { kind: "pause", scope: s, level: "buy", reason: "x", actor: "auto", producedBy: P, now });
      expect(await effectivePause(q, s)).toBe("buy");
      await q.query("insert into commands (scope, produced_by, kind) values ($1, 'fixture', 'pause')", [s]);
      expect(await hasPendingPause(q, s)).toBe(true);
      expect(await effectivePause(q, s)).toBe("all");
    });
    const broken = { query: async () => { throw new Error("connection refused"); } };
    expect(await hasPendingPause(broken, "live")).toBe(true);
    expect(await effectivePause(broken, "live")).toBe("all");
  });

  it("早于最新暂停就核验好的恢复指令不能解除新的全停，也不把新红线记成已知晓（第四次审查 F20）", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-state-5";
      const verified = async (submittedAt: string, payload: Record<string, unknown> = {}) =>
        (await q.query<{ id: string }>(
          "insert into commands (scope, produced_by, kind, submitted_at, payload, verify_status, verified_at) values ($1, 'fixture', 'resume', $2, $3::jsonb, 'verified', $2) returning id",
          [s, submittedAt, JSON.stringify(payload)],
        )).rows[0]?.id ?? "";
      const old = await verified("2027-01-05T14:00:00Z");
      await transition(q, { kind: "pause", scope: s, level: "all", reason: "R2 新的增发", flag: "R2", basis: "0000000000-27-000009", actor: "auto", producedBy: P, now });
      const r = await transition(q, { kind: "resume", scope: s, commandId: old, actor: "owner", producedBy: P, now: new Date("2027-01-05T16:00:00Z") });
      expect(r).toMatchObject({ ok: false, reason: "resume-older-than-pause" });
      expect(r.state.pauseLevel).toBe("all");
      expect(acknowledged(r.state, "R2", "0000000000-27-000009")).toBe(false);
      expect((await q.query<{ exec_status: string }>("select exec_status from commands where id = $1", [old])).rows[0]?.exec_status).toBe("pending");
      // 网页记下了页面上列出的最新暂停时间（payload.pauseSeenAt）：即使提交时间按另一个时钟早于它，也算看过。
      // 地基返修收尾：pauseSeenAt 必须是当时确有的一条暂停原因的时刻；伪造的将来时刻、页面没列过的时刻都当作没写（src/lib/contracts/command.ts#pauseSeenAtOf）。
      for (const forged of ["2099-01-01T00:00:00Z", new Date(now.getTime() + 1000).toISOString()]) {
        const id = await verified("2027-01-05T14:30:00Z", { pauseSeenAt: forged });
        expect(await transition(q, { kind: "resume", scope: s, commandId: id, actor: "owner", producedBy: P, now }), forged).toMatchObject({ ok: false, reason: "resume-older-than-pause" });
      }
      const seen = await verified("2027-01-05T14:30:00Z", { pauseSeenAt: now.toISOString() });
      expect((await transition(q, { kind: "resume", scope: s, commandId: seen, actor: "owner", producedBy: P, now })).ok).toBe(true);
    });
  });

  it("暂停级别和未处理的暂停指令在同一条语句里读（第四次审查 F19）", async () => {
    // 模拟两次查询之间另一个事务把暂停指令落实成全停：分两次读会得到 none；一条语句读的是同一个快照。
    const sqls: string[] = [];
    const racing = {
      query: async (sql: string) => {
        sqls.push(sql);
        return { rows: sql.includes("system_state") ? [{ pause_level: sql.includes("commands") ? "all" : "none", pending_pause: true }] : [] };
      },
    };
    expect(await effectivePause(racing as unknown as Queryable, "live")).toBe("all");
    expect(sqls).toHaveLength(1);
    const clean = { query: async () => ({ rows: [{ pause_level: "buy", pending_pause: false }] }) };
    expect(await effectivePause(clean as unknown as Queryable, "live")).toBe("buy");
    const odd = { query: async () => ({ rows: [{ pause_level: "weird", pending_pause: false }] }) };
    expect(await effectivePause(odd as unknown as Queryable, "live")).toBe("all");
  });
});
