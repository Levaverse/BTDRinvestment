import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { followOpenTo, loadState, readFollowSwitch, readSystemState } from "./system-state";

// E1b 第二轮返修（l1）：G2-g3-02（状态页、恢复页只读状态）、G2-g2-04（跟投页、W-35 只读跟投开关）。
const readOnly = async (q: Queryable) => {
  await q.query("set transaction_read_only = on");
};
const count = async (q: Queryable, scope: string) => Number((await q.query<{ n: string }>("select count(*)::text as n from system_state where scope = $1", [scope])).rows[0]?.n);

const REASONS = [{ level: "buy", reason: "R4 增发", at: "2027-01-05T15:00:00.000Z", flag: "R4", basis: "0000000000-27-000001" }];
const ACK = [{ flag: "R1", basis: "0000000000-26-000009", at: "2027-01-02T15:00:00.000Z" }];

describe("W-03 网页只读系统状态（E1b 第二轮 l1）", () => {
  let test: TestDb;
  let prod: TestDb;
  beforeAll(async () => {
    test = await createTestDb("test");
    prod = await createTestDb("prod");
  }, 240_000);
  afterAll(async () => {
    await test.close();
    await prod.close();
  });

  it("G2-g3-02 缺口对照：只读事务里 loadState 先 insert 会报错；生产网页角色连 live 行都建不了", async () => {
    await expect(test.as("test_web", async (q) => { await readOnly(q); return loadState(q, "e2e-l1b-state-missing", "console.web"); })).rejects.toThrow(/read-only/);
    await expect(prod.as("prod_web", (q) => loadState(q, "live", "console.web"))).rejects.toThrow();
  });

  it("G2-g3-02 readSystemState：测试网页角色在只读事务里读回模式、暂停级别、原因与红线依据、已知晓的红线；缺行给明确结果、不建行", async () => {
    const s = "e2e-l1b-state";
    await test.as("test_migrator", async (q) => {
      await q.query(
        "insert into system_state (scope, produced_by, mode, pause_level, pause_reasons, acknowledged_flags, follow_switch, follow_ever_on, updated_by) values ($1, 'fixture', 'live', 'buy', $2::jsonb, $3::jsonb, 'test', true, 'fixture')",
        [s, JSON.stringify(REASONS), JSON.stringify(ACK)],
      );
    });
    // 本地测试库只有 test_web（preview_web 与它同一套策略，见迁移里 current_user in (test_web, preview_web)）。
    for (const role of ["test_web"]) {
      const got = await test.as(role, async (q) => { await readOnly(q); return readSystemState(q, s); });
      expect(got.found).toBe(true);
      if (!got.found) continue;
      expect(got.state).toMatchObject({ scope: s, mode: "live", pauseLevel: "buy", followSwitch: "test", followEverOn: true });
      expect(got.state.pauseReasons).toEqual(REASONS);
      expect(got.state.acknowledgedFlags).toEqual(ACK);
    }
    const missing = await test.as("test_web", async (q) => { await readOnly(q); return readSystemState(q, "e2e-l1b-state-missing"); });
    expect(missing).toEqual({ found: false, reason: "no-state-row" });
    expect(await test.as("test_migrator", (q) => count(q, "e2e-l1b-state-missing"))).toBe(0);
  });

  it("G2-g3-02 readSystemState：生产网页角色在只读事务里读 live 行；缺 live 行时明确返回、不建行", async () => {
    await prod.as("prod_web", async (q) => {
      await readOnly(q);
      expect(await readSystemState(q, "live")).toEqual({ found: false, reason: "no-state-row" });
    });
    await prod.as("prod_migrator", async (q) => {
      await q.query("insert into system_state (scope, produced_by, mode, pause_level, pause_reasons, updated_by) values ('live', 'fixture', 'watch', 'all', $1::jsonb, 'fixture')", [JSON.stringify([{ ...REASONS[0], level: "all" }])]);
    });
    const live = await prod.as("prod_web", async (q) => { await readOnly(q); return readSystemState(q, "live"); });
    expect(live.found && live.state).toMatchObject({ mode: "watch", pauseLevel: "all" });
    expect(await prod.as("prod_migrator", (q) => count(q, "live"))).toBe(1);
  });

  it("G2-g2-04 readFollowSwitch：off、test、on 原样读回，缺行按关闭；followOpenTo：off 谁都不行，test 只有测试账号，on 都行；都不写 system_state", async () => {
    await test.as("test_migrator", async (q) => {
      for (const sw of ["off", "test", "on"]) {
        await q.query("insert into system_state (scope, produced_by, follow_switch, follow_ever_on, updated_by) values ($1, 'fixture', $2, $3, 'fixture')", [`e2e-l1b-switch-${sw}`, sw, sw !== "off"]);
      }
    });
    const read = (scope: string) => test.as("test_web", async (q) => { await readOnly(q); return readFollowSwitch(q, scope); });
    expect(await read("e2e-l1b-switch-off")).toEqual({ followSwitch: "off", followEverOn: false, found: true });
    expect(await read("e2e-l1b-switch-test")).toEqual({ followSwitch: "test", followEverOn: true, found: true });
    expect(await read("e2e-l1b-switch-on")).toEqual({ followSwitch: "on", followEverOn: true, found: true });
    expect(await read("e2e-l1b-switch-missing")).toEqual({ followSwitch: "off", followEverOn: false, found: false });
    expect(await test.as("test_migrator", (q) => count(q, "e2e-l1b-switch-missing"))).toBe(0);

    const tester = { testAccount: true };
    const normal = { testAccount: false };
    expect([followOpenTo("off", tester), followOpenTo("off", normal)]).toEqual([false, false]);
    expect([followOpenTo("test", tester), followOpenTo("test", normal)]).toEqual([true, false]);
    expect([followOpenTo("on", tester), followOpenTo("on", normal)]).toEqual([true, true]);
    expect(followOpenTo("on", null)).toBe(false);
  });
});
