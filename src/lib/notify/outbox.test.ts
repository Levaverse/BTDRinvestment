import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { enqueue } from "./outbox";

describe("通知发件箱（W-04）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  it("同一事件键写入两次，只有一条待发通知", async () => {
    await db.as("test_worker", async (q) => {
      const n = { scope: "e2e-outbox-1", eventKey: "trade-fill:scout-1:1", level: "immediate" as const, template: "trade-fill" as const, params: { shares: "32" }, producedBy: "trading.buy" };
      expect(await enqueue(q, n)).toEqual({ created: true });
      expect(await enqueue(q, n)).toEqual({ created: false });
      expect((await q.query("select * from notifications where scope = 'e2e-outbox-1'")).rows).toHaveLength(1);
    });
  });

  it("参数不合契约时抛错，不写入", async () => {
    await db.as("test_worker", async (q) => {
      const base = { scope: "e2e-outbox-2", level: "immediate" as const, producedBy: "x" };
      await expect(enqueue(q, { ...base, eventKey: "a", template: "trade-fill", params: { totpCode: "123456" } })).rejects.toThrow();
      await expect(enqueue(q, { ...base, eventKey: "b", template: "trade-fill", recipient: "someone@example.com" })).rejects.toThrow();
      await expect(enqueue(q, { ...base, eventKey: "c", template: "not-a-template" as "generic" })).rejects.toThrow();
      expect(await enqueue(q, { ...base, eventKey: "d", template: "follow-deposit-confirmed", recipient: "follower_0001@example.com" })).toEqual({ created: true });
      expect((await q.query("select event_key from notifications where scope = 'e2e-outbox-2'")).rows).toEqual([{ event_key: "d" }]);
    });
  });
});
