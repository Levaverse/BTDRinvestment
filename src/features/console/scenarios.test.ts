import { Secret, TOTP } from "otpauth";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import type { TestDb } from "@/lib/testing/pglite";
import { pauseSnapshot } from "./pause-snapshot";
import { readControls, readFollowers, readPayouts, readSellPage, readStatus } from "./read";
import { insertCommand, type SubmitInput } from "./submit";
import { amountText } from "./ui/format";
import { payoutBoard } from "./status-guide";
import { txUse } from "./tx-use";

// 锁定场景（e2e/fixtures/scenarios/console-*.json）经调试入口同一个请求路径在 PGlite 上预置，网页一侧读出来、写指令，
// 再由场景步骤跑 console.commands；按 e2e/acceptance/console.spec.ts 的断言核对（浏览器验收由 CI 跑）。
let tdb: TestDb;
vi.mock("@/lib/db/admin", () => ({
  withWorkerTransaction: async <T,>(fn: (db: Queryable, ctx: { slot: null }) => Promise<T>, opts: { prepare?: (db: Queryable) => Promise<void> } = {}) =>
    tdb.as("test_worker", async (q) => {
      if (opts.prepare) await opts.prepare(q);
      return fn(q, { slot: null });
    }),
  workerConnectionUrl: () => undefined,
}));

type Row = Record<string, unknown>;
// 场景文件里公开的合成密钥（data.totpSecret）。
const totp = new TOTP({ secret: Secret.fromBase32("KRUGS4ZANFZSAYJAONUW45DIMV2GSYZAONSWG4TFOQ"), digits: 6, period: 30, algorithm: "SHA1" });

async function newRun(label: string) {
  const { readBack, registerRun } = await import("@/lib/debug/run");
  const { runScenarioRequest } = await import("@/lib/debug/restart-isolation");
  const { freshModuleIsolation } = await import("@/lib/testing/restart");
  const scope = `e2e-console-scn-${label}`;
  await registerRun(scope);
  const web = <T,>(fn: (db: Queryable, s: string) => Promise<T>) => tdb.as("test_web", (db) => fn(db, scope), { viewer: "owner" });
  return {
    web,
    scenario: (name: string, opts: { step?: string; attempt?: number } = {}) => runScenarioRequest({ scope, scenario: name, ...opts }, { isolated: freshModuleIsolation }),
    submit: async (input: SubmitInput) => {
      const r = await web((db) => insertCommand(db, scope, input));
      if (!r.ok) throw new Error(r.reason);
      return r.commandId;
    },
    commands: async () => ((await readBack(scope)).tables.commands ?? []) as Row[],
  };
}

describe("console 锁定场景（PGlite）", () => {
  beforeAll(async () => {
    const { createTestDb } = await import("@/lib/testing/pglite");
    tdb = await createTestDb("test");
  }, 120_000);
  afterAll(() => tdb?.close());

  it("console:status 五块都有内容，异常里有送达失败", async () => {
    const run = await newRun("status");
    await run.scenario("console-status");
    const s = await run.web(readStatus);
    expect(s.state).not.toBeNull();
    expect(s.positions?.length).toBeGreaterThan(0);
    expect(new Set(s.decision?.results.map((r) => r.state))).toEqual(new Set(["met", "unmet", "pending", "unknown"]));
    expect(s.deliveryFailed).toBe(true);
  }, 60_000);

  it("console:sell-confirm 列出建议，有可用的确认报价；同意卖出后核验通过", async () => {
    const run = await newRun("sell");
    await run.scenario("console-sell", { step: "verify" });
    const page = await run.web(readSellPage);
    expect(page.reference).toBe("3.00");
    const id = page.proposals[0]!.id;
    const command = await run.submit({ kind: "sell", target: id, payload: { proposalId: id }, code: totp.generate() });
    await run.scenario("console-sell", { step: "verify", attempt: 2 });
    expect((await run.commands()).find((c) => c.id === command)).toMatchObject({ verify_status: "verified" });
  }, 60_000);

  it("console:resume 列出原因和红线；按页面快照恢复，记下已知晓的红线", async () => {
    const run = await newRun("resume");
    await run.scenario("console-controls");
    const before = (await run.web(readControls)).state!;
    const flags = before.pauseReasons.filter((r) => r.flag);
    expect(flags.length).toBeGreaterThan(0);
    await run.submit({ kind: "resume", target: null, payload: { pauseSnapshot: pauseSnapshot(before) }, code: totp.generate() });
    await run.scenario("console-controls", { attempt: 2 });
    const after = (await run.web(readControls)).state!;
    expect(after.pauseLevel).toBe("none");
    for (const f of flags) expect(after.acknowledgedFlags).toContainEqual(expect.objectContaining({ flag: f.flag, basis: f.basis }));
  }, 60_000);

  it("console:follower-approve 有登记的人不能撤销批准；待核实的登记有候选", async () => {
    const run = await newRun("followers");
    await run.scenario("console-followers");
    const data = await run.web(readFollowers);
    expect(data.followers).toHaveLength(2);
    expect(data.claims.filter((c) => c.status === "confirmed")).toHaveLength(1);
    expect(data.claims.find((c) => c.status === "pending_review")?.candidates.length).toBeGreaterThan(0);
  }, 60_000);

  it("console:payout-mark 应付金额照实显示；历史里的交易编号算用过；人工结清带发起人写的原因、核验通过", async () => {
    const run = await newRun("payouts");
    await run.scenario("console-payouts");
    const data = await run.web(readPayouts);
    const board = payoutBoard(data.payouts, data.commands, data.inFlight);
    const inGroup = (group: string, status: string) => board.filter((x) => x.guide.group === group && x.payout.status === status).map((x) => amountText(x.payout.amount));
    expect(inGroup("pay", "pending")).toContain("619.00");
    // 冻结的单不和可付款的单列在一起（审查 r5 F1）。
    expect(inGroup("hold", "frozen")).toEqual(["120.00"]);
    const history = board.filter((x) => x.guide.group === "history").map((x) => x.payout);
    expect(txUse(8453, "0x" + "c1".repeat(32), data.occupied)).toBe("used");
    expect(txUse(8453, "0x" + "d9".repeat(32), data.occupied)).toBe("free");
    const over = history.find((p) => p.status === "overpaid")!;
    const id = await run.submit({ kind: "settle-manually", target: over.id, payload: { payoutId: over.id, reason: "合成原因 含空格" }, code: totp.generate() });
    expect((await run.web(readPayouts)).inFlight.map((c) => c.id)).toEqual([id]);
    await run.scenario("console-payouts", { attempt: 2 });
    expect((await run.commands()).find((c) => c.id === id)).toMatchObject({ verify_status: "verified", payload: { payoutId: over.id, reason: "合成原因 含空格" } });
  }, 60_000);
});
