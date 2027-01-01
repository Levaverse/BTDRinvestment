import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { newRun, play, workerMock } from "./scenario-run";

// 锁定场景（e2e/fixtures/scenarios/rules-*.json）在 PGlite 上经同一个调试入口跑，按 e2e/acceptance/rules.spec.ts 的断言核对；浏览器验收由 CI 跑。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => workerMock(() => tdb));
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb?.close());

describe("红线与卖出（锁定场景）", () => {
  it("red-flags：R1 到 R4 都停买，第二天不自动恢复，同一依据只记一次、只通知一次", async () => {
    for (const code of ["R1", "R2", "R3", "R4"]) {
      const run = await play("rules-red-flags", code);
      expect((await run.mine("red_flags")).filter((f) => f.code === code), code).toHaveLength(1);
      expect((await run.rows("system_state"))[0], code).toMatchObject({ pause_level: "buy" });
      expect((await run.rows("state_events")).filter((e) => e.kind === "resume"), code).toEqual([]);
      expect((await run.mine("notifications")).filter((n) => n.template === "auto-pause"), code).toHaveLength((await run.mine("red_flags")).length);
    }
    const r3 = await play("rules-red-flags", "R3-only");
    expect((await r3.mine("red_flags")).map((f) => f.code)).toEqual(["R3"]);
    expect((await r3.decision("2027-01-05")).red_flags).toEqual(["R3"]);
    expect((await r3.decision("2027-01-06")).red_flags).toEqual([]);
    expect((await r3.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
    const exempt = await play("rules-red-flags", "exempt");
    expect((await exempt.jobs("rules.decide")).map((j) => j.status)).toEqual(["ok", "ok"]);
    expect(await exempt.rows("red_flags")).toEqual([]);
    expect((await exempt.rows("system_state"))[0]).toMatchObject({ pause_level: "none" });
  }, 120_000);

  it("red-flag-ack：已知晓的依据不再触发，新依据再次停买", async () => {
    const known = await play("rules-red-flag-ack");
    expect((await known.jobs("rules.decide"))[0]?.status).toBe("ok");
    expect((await known.rows("system_state"))[0]).toMatchObject({ pause_level: "none" });
    expect(await known.mine("red_flags")).toEqual([]);
    const fresh = await play("rules-red-flag-ack", "new-basis");
    expect((await fresh.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
    expect((await fresh.mine("red_flags")).map((f) => f.basis)).toEqual(["0001899123-27-000031"]);
  }, 60_000);

  it("red-flag-ack：执行已核验的恢复指令，之后出现新依据才再停", async () => {
    const run = await newRun("resume");
    await run.scenario("rules-red-flag-ack-resume", { variant: "resume-then-new-basis", step: "resume" });
    const id = (await run.refs())["@resume-verified"];
    expect((await run.rows("commands")).find((c) => c.id === id)).toMatchObject({ exec_status: "done" });
    expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "none", acknowledged_flags: [expect.objectContaining({ flag: "R4", basis: "0001899123-27-000022" })] });
    expect((await run.rows("red_flags"))[0]).toMatchObject({ ack_command_id: id, acknowledged_at: expect.anything() });
    expect((await run.mine("state_events")).map((e) => e.kind)).toEqual(["resume"]);
    await run.scenario("rules-red-flag-ack-resume", { variant: "resume-then-new-basis", step: "new-disclosure" });
    expect((await run.rows("system_state"))[0]).toMatchObject({ pause_level: "buy" });
    expect((await run.mine("red_flags")).map((f) => f.basis)).toEqual(["0001899123-27-000032"]);
    const both = await play("rules-red-flag-ack-resume", "new-basis");
    expect((await both.mine("state_events")).map((e) => e.kind).sort()).toEqual(["pause", "resume"]);
  }, 60_000);

  it("sell-scout：浮亏 49.9% 不提，50% 提；红线提；跌破均线不提", async () => {
    const proposals = async (variant: string) => {
      const run = await play("rules-sell-scout", variant);
      expect((await run.jobs("rules.decide"))[0]?.status, variant).toBe("ok");
      return run.mine("sell_proposals");
    };
    expect(await proposals("loss-49-9")).toEqual([]);
    const at50 = await proposals("loss-50");
    expect(at50).toHaveLength(1);
    expect(at50[0]).toMatchObject({ source: "rules", tier: "scout-1", status: "open" });
    expect(Number(at50[0]?.shares)).toBe(32);
    expect(await proposals("red-flag")).toHaveLength(1);
    expect(await proposals("below-ma")).toEqual([]);
  }, 60_000);

  it("sell-others：站上后连续两周跌破、或买入条件被破坏才提", async () => {
    for (const [variant, n] of [["never-above", 0], ["above-then-one-below", 0], ["above-then-two-below", 1], ["condition-broken", 1]] as const) {
      const run = await play("rules-sell-others", variant);
      expect((await run.jobs("rules.decide"))[0]?.status, variant).toBe("ok");
      expect((await run.mine("sell_proposals")).filter((p) => p.tier === "confirm"), variant).toHaveLength(n);
    }
  }, 60_000);
});
