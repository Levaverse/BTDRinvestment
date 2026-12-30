import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { enqueue, enqueueAt, notificationTime } from "./outbox";

// E1b 第二轮返修（l1）：G2-g1-04、G2-g5-02。固定时钟的场景里数据库时钟可能晚于场景时钟：
// 同一步里 notify.deliver 按 created_at <= ctx.now 挑候选。场景时钟取一个一定早于数据库时钟的时刻（2020 年），
// 对应"数据库时刻晚于场景"（CI 在 2027 年以后跑 2027 年的场景就是这样）。
const clock = new Date("2020-03-02T15:00:00Z");
const candidates = async (q: Queryable, scope: string, now: Date) =>
  (await q.query<{ event_key: string }>("select event_key from notifications where scope = $1 and status = 'pending' and created_at <= $2 order by event_key", [scope, now.toISOString()])).rows.map((r) => r.event_key);

describe("W-04 带业务时刻入队（E1b 第二轮 l1）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  it("G2-g1-04/G2-g5-02 缺口对照：enqueue 的 created_at 取数据库时钟，按场景时钟截止挑候选时漏掉刚写的通知", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-l1b-outbox-gap";
      expect(await enqueue(q, { scope: s, eventKey: "fill:x1", level: "immediate", template: "trade-fill", producedBy: "trading.buy" })).toEqual({ created: true });
      expect(await candidates(q, s, clock)).toEqual([]);
    });
  });

  it("G2-g1-04/G2-g5-02 enqueueAt：created_at 等于传入的步骤时钟，同一步就是投递候选；成交、月报、汇总、超期提醒都一样", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-l1b-outbox-at";
      const inputs = [
        { eventKey: "fill:x1", level: "immediate", template: "trade-fill", producedBy: "trading.buy" },
        { eventKey: "monthly:2020-02", level: "immediate", template: "monthly-report", producedBy: "notify.monthly" },
        { eventKey: "digest:2020-03-02", level: "immediate", template: "daily-digest", producedBy: "notify.digest" },
        { eventKey: "overdue:payout-1", level: "immediate", template: "overdue-issue", producedBy: "notify.reminders" },
      ] as const;
      for (const i of inputs) expect(await enqueueAt(q, { scope: s, ...i }, clock)).toEqual({ created: true });
      expect(await candidates(q, s, clock)).toEqual(["digest:2020-03-02", "fill:x1", "monthly:2020-02", "overdue:payout-1"]);
      const rows = (await q.query<{ created_at: Date; produced_by: string }>("select created_at, produced_by from notifications where scope = $1 and event_key = 'fill:x1'", [s])).rows;
      expect(new Date(rows[0]!.created_at).toISOString()).toBe(clock.toISOString());
      expect(rows[0]!.produced_by).toBe("trading.buy");
    });
  });

  it("enqueueAt 沿用事件键去重：同一事件再入队（重跑、换了时刻）不新增，也不改原来的时刻；ISO 字符串的时刻同样可用", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-l1b-outbox-dedupe";
      const base = { scope: s, eventKey: "remind:p1", level: "immediate", template: "reminder", producedBy: "notify.reminders" } as const;
      expect(await enqueueAt(q, base, "2027-03-01T15:00:00Z")).toEqual({ created: true });
      expect(await enqueueAt(q, base, new Date("2027-03-02T15:00:00Z"))).toEqual({ created: false });
      expect(await enqueue(q, base)).toEqual({ created: false });
      const rows = (await q.query<{ created_at: Date }>("select created_at from notifications where scope = $1", [s])).rows;
      expect(rows.map((r) => new Date(r.created_at).toISOString())).toEqual(["2027-03-01T15:00:00.000Z"]);
    });
  });

  it("enqueueAt 校验与 enqueue 相同；时刻写法不对抛错，都不写入", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-l1b-outbox-bad";
      await expect(enqueueAt(q, { scope: s, eventKey: "x:1", level: "immediate", template: "generic", recipient: "someone@example.com", producedBy: "t" }, clock)).rejects.toThrow();
      await expect(enqueueAt(q, { scope: s, eventKey: "x:2", level: "immediate", template: "generic", params: { totpCode: "123456" }, producedBy: "t" }, clock)).rejects.toThrow();
      for (const bad of ["2027-03-01", "2027-03-01T15:00:00", "not-a-time", new Date(NaN)]) {
        await expect(enqueueAt(q, { scope: s, eventKey: "x:3", level: "immediate", template: "generic", producedBy: "t" }, bad)).rejects.toThrow();
      }
      expect((await q.query("select 1 from notifications where scope = $1", [s])).rows).toEqual([]);
    });
    expect(notificationTime("2027-03-01T10:00:00-05:00")).toBe("2027-03-01T15:00:00.000Z");
  });
});
