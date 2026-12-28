import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
      const pending = (await q.query<{ id: string }>("insert into commands (scope, produced_by, kind) values ($1, 'fixture', 'resume') returning id", [s])).rows[0]?.id ?? "";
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
});
