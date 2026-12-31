import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { effectivePause, hasPendingPause } from "./pending-pause";
import { pauseSnapshot } from "@/lib/contracts/pause-snapshot";
import { acknowledged, loadState, transition } from "./system-state";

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
      // 指令带发起人确认时看到的暂停快照（地基修订 5）。
      const snap = pauseSnapshot(await loadState(q, s, P));
      const pending = (await q.query<{ id: string }>("insert into commands (scope, produced_by, kind, submitted_at, payload) values ($1, 'fixture', 'resume', $2, $3::jsonb) returning id", [s, "2027-01-05T15:01:00Z", JSON.stringify({ pauseSnapshot: snap })])).rows[0]?.id ?? "";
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
      const seen = await verified("2027-01-05T14:30:00Z", { pauseSeenAt: now.toISOString(), pauseSnapshot: pauseSnapshot(r.state) });
      expect((await transition(q, { kind: "resume", scope: s, commandId: seen, actor: "owner", producedBy: P, now })).ok).toBe(true);
    });
  });

  // 地基修订 5（console 审查 r1 F1，plan 1.5、问卷 Q11、S3）：直接调用 W-03 的路径（rules.decide 等）也核对恢复指令里的暂停快照。
  const resumeCommand = (q: Queryable, s: string, submittedAt: string, payload: Record<string, unknown>) =>
    q.query<{ id: string }>(
      "insert into commands (scope, produced_by, kind, submitted_at, payload, verify_status, verified_at) values ($1, 'fixture', 'resume', $2, $3::jsonb, 'verified', $2) returning id",
      [s, submittedAt, JSON.stringify(payload)],
    ).then((r) => r.rows[0]?.id ?? "");
  const stateTrail = async (q: Queryable, s: string, id: string) => ({
    exec: (await q.query<{ exec_status: string }>("select exec_status from commands where id = $1", [id])).rows[0]?.exec_status,
    resumes: (await q.query("select 1 from state_events where scope = $1 and kind = 'resume'", [s])).rows.length,
  });

  it("直接调用 W-03：核验后又写进一条记录时刻早于指令的红线，快照不一致，维持暂停，原因和知晓记录不变；缺快照的旧指令也拒绝", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-state-6";
      await transition(q, { kind: "pause", scope: s, level: "buy", reason: "R4 新的增发", flag: "R4", basis: "0000000000-27-000011", actor: "auto", producedBy: P, now });
      const shown = await loadState(q, s, P);
      // 发起人 15:10 看过页面（只有 R4）并确认；指令带当时的快照和最新暂停时刻。
      const id = await resumeCommand(q, s, "2027-01-05T15:10:00Z", { pauseSnapshot: pauseSnapshot(shown), pauseSeenAt: shown.pauseReasons[0]?.at });
      // 核验之后才写进来、记录时刻（15:05）却早于指令提交时间的新红线：只比时刻拦不住它。
      await transition(q, { kind: "pause", scope: s, level: "all", reason: "R2 新的融资", flag: "R2", basis: "0000000000-27-000012", actor: "auto", producedBy: P, now: new Date("2027-01-05T15:05:00Z") });
      const before = await loadState(q, s, P);
      expect(before.pauseReasons.map((r) => r.flag)).toEqual(["R4", "R2"]);
      const r = await transition(q, { kind: "resume", scope: s, commandId: id, actor: "owner", producedBy: "rules.decide", now: new Date("2027-01-05T16:00:00Z") });
      expect(r).toMatchObject({ ok: false, reason: "pause-changed" });
      const after = await loadState(q, s, P);
      expect(after.pauseLevel).toBe("all");
      expect(after.pauseReasons).toEqual(before.pauseReasons);
      expect(after.acknowledgedFlags).toEqual([]);
      expect(acknowledged(after, "R4", "0000000000-27-000011")).toBe(false);
      expect(acknowledged(after, "R2", "0000000000-27-000012")).toBe(false);
      expect(await stateTrail(q, s, id)).toEqual({ exec: "pending", resumes: 0 });
      // 没写快照的旧指令（时刻上晚于全部暂停原因）：按缺快照拒绝，同样什么都不动。
      const legacy = await resumeCommand(q, s, "2027-01-05T15:30:00Z", { pauseSeenAt: before.pauseReasons[0]?.at });
      expect(await transition(q, { kind: "resume", scope: s, commandId: legacy, actor: "owner", producedBy: "rules.decide", now: new Date("2027-01-05T16:00:00Z") })).toMatchObject({ ok: false, reason: "resume-needs-pause-snapshot" });
      // 写法不对的快照当作没写。
      const odd = await resumeCommand(q, s, "2027-01-05T15:30:00Z", { pauseSnapshot: pauseSnapshot(before).toUpperCase() });
      expect(await transition(q, { kind: "resume", scope: s, commandId: odd, actor: "owner", producedBy: "rules.decide", now: new Date("2027-01-05T16:00:00Z") })).toMatchObject({ ok: false, reason: "resume-needs-pause-snapshot" });
      const still = await loadState(q, s, P);
      expect([still.pauseLevel, still.pauseReasons, still.acknowledgedFlags]).toEqual([before.pauseLevel, before.pauseReasons, before.acknowledgedFlags]);
      expect(await stateTrail(q, s, legacy)).toEqual({ exec: "pending", resumes: 0 });
    });
  });

  it("直接调用 W-03：快照与当前一致仍能恢复，并把看过的红线记成已知晓", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-state-7";
      await transition(q, { kind: "pause", scope: s, level: "buy", reason: "R4 新的增发", flag: "R4", basis: "0000000000-27-000021", actor: "auto", producedBy: P, now });
      await transition(q, { kind: "pause", scope: s, level: "all", reason: "R2 新的融资", flag: "R2", basis: "0000000000-27-000022", actor: "auto", producedBy: P, now: new Date("2027-01-05T15:05:00Z") });
      const shown = await loadState(q, s, P);
      const id = await resumeCommand(q, s, "2027-01-05T15:10:00Z", { pauseSnapshot: pauseSnapshot(shown) });
      const r = await transition(q, { kind: "resume", scope: s, commandId: id, actor: "owner", producedBy: "rules.decide", now: new Date("2027-01-05T16:00:00Z") });
      expect(r.ok).toBe(true);
      expect(r.state.pauseLevel).toBe("none");
      expect(r.state.pauseReasons).toEqual([]);
      expect(acknowledged(r.state, "R4", "0000000000-27-000021")).toBe(true);
      expect(acknowledged(r.state, "R2", "0000000000-27-000022")).toBe(true);
      expect(await stateTrail(q, s, id)).toEqual({ exec: "done", resumes: 1 });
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
