import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { holderBoughtAfterLock, redemptionSellState } from "./follow";
import { proposalByCommand } from "./sell-proposal";

// E1b 第二轮返修收尾：E1c follow、console 参考实现直接读了别的板块的表（order_intents、follow_allocations 归 trading，sell_proposals 归 rules），
// 对应的只读出口（docs/contract-gaps.md G-e1c-08 到 G-e1c-10）。每条都在真实表结构上跑正例、拒绝的那一半和运行隔离。

describe("E1b 第二轮收尾：E1c 参考实现要的只读出口（真实表结构）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());
  const w = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn);
  const R1 = "00000000-0000-4000-8000-00000000e101";
  const R2 = "00000000-0000-4000-8000-00000000e102";
  const intent = (q: Queryable, s: string, n: number, status: string, redemptionId: string | null, purpose = "redeem-sell") =>
    q.query(
      `insert into order_intents (id, scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status, redemption_id)
       values ($1, $2, 'trading.redeem-sell', $3, 1, $4, 'SELL', $5, 2.94, 10, $6, $7)`,
      [`00000000-0000-4000-8000-0000000a${String(n).padStart(4, "0")}`, s, `redeem-${n}`, `redeem-${n}-${s}`, purpose, status, redemptionId],
    );

  it("G-e1c-08 redemptionSellState：没有卖单 none；有没到终态的（含 unknown）open；都到终态 done，成交股数按 fills 合计；别的赎回、别的用途、别的范围不算", async () => {
    await w(async (q) => {
      const s = "e2e-wrap2-sell";
      const other = "e2e-wrap2-sell-other";
      expect(await redemptionSellState(q, s, R1)).toEqual({ redemptionId: R1, status: "none", intents: 0, open: 0, filledShares: "0" });
      await intent(q, s, 1, "filled", R1);
      await intent(q, s, 2, "unknown", R1);
      // 同一范围同时只许一张没了结的单（order_intents_one_open）：其余几张都写成终态。
      await intent(q, s, 3, "filled", R1, "sell");
      await intent(q, s, 4, "canceled", R2);
      await intent(q, other, 5, "sent", R1);
      await q.query(
        `insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at)
         values ($1, 'trading.redeem-sell', 'exec-r1', '00000000-0000-4000-8000-0000000a0001', 'redeem-1-x', 10, 3.00, '2027-03-02T15:00:00Z')`,
        [s],
      );
      expect(await redemptionSellState(q, s, R1)).toEqual({ redemptionId: R1, status: "open", intents: 2, open: 1, filledShares: "10" });
      await q.query("update order_intents set status = 'expired' where scope = $1 and intent_key = 'redeem-2'", [s]);
      expect(await redemptionSellState(q, s, R1)).toMatchObject({ status: "done", intents: 2, open: 0, filledShares: "10" });
      expect(await redemptionSellState(q, s, R2)).toEqual({ redemptionId: R2, status: "done", intents: 1, open: 0, filledShares: "0" });
      expect(await redemptionSellState(q, other, R1)).toMatchObject({ status: "open", intents: 1, filledShares: "0" });
    });
  });

  it("G-e1c-09 holderBoughtAfterLock：有股数为正的分摊才算买过；卖出分摊（负数）、别的持有人、别的范围、更早的快照版本都不算", async () => {
    await w(async (q) => {
      const s = "e2e-wrap2-alloc";
      const ins = (scope: string, fill: string, holder: string, shares: string, version: number) =>
        q.query("insert into follow_allocations (scope, produced_by, fill_id, holder, shares, amount, fee, lock_version) values ($1, 'trading.buy', $2, $3, $4, 0, 0, $5)", [scope, fill, holder, shares, version]);
      const A = "00000000-0000-4000-8000-0000000000a1";
      const B = "00000000-0000-4000-8000-0000000000b1";
      expect(await holderBoughtAfterLock(q, s, A)).toBe(false);
      await ins(s, "exec-sell", A, "-5", 1);
      await ins("e2e-wrap2-alloc-other", "exec-buy", A, "33", 1);
      await ins(s, "exec-buy-b", B, "10", 1);
      expect(await holderBoughtAfterLock(q, s, A)).toBe(false);
      await ins(s, "exec-buy-a", A, "33", 1);
      expect(await holderBoughtAfterLock(q, s, A)).toBe(true);
      expect(await holderBoughtAfterLock(q, s, A, 1)).toBe(true);
      expect(await holderBoughtAfterLock(q, s, A, 2)).toBe(false);
    });
  });

  it("G-e1c-10 proposalByCommand：按 command_id 读回那条建议（任何状态）；别的指令、别的范围、写法不对的编号都是 null", async () => {
    await w(async (q) => {
      const s = "e2e-wrap2-cmd";
      const C1 = "00000000-0000-4000-8000-0000000c0001";
      const C2 = "00000000-0000-4000-8000-0000000c0002";
      await q.query(
        `insert into sell_proposals (scope, produced_by, source, tier, shares, reason, reason_key, price_floor, confirmed_price, valid_until, status, command_id)
         values ($1, 'console.commands', 'manual', 'confirm', 10, '发起人主动卖出', 'manual', 2.94, 3.00, '2027-03-02T20:00:00Z', 'confirmed', $2),
                ($3, 'console.commands', 'manual', 'confirm', 10, '发起人主动卖出', 'manual', 2.94, 3.00, '2027-03-02T20:00:00Z', 'used', $4)`,
        [s, C1, "e2e-wrap2-cmd-other", C2],
      );
      expect(await proposalByCommand(q, s, C1)).toMatchObject({ source: "manual", tier: "confirm", status: "confirmed", shares: "10.00000000" });
      expect(await proposalByCommand(q, s, C2)).toBeNull();
      expect(await proposalByCommand(q, "e2e-wrap2-cmd-other", C2)).toMatchObject({ status: "used" });
      expect(await proposalByCommand(q, s, "not-a-uuid")).toBeNull();
    });
  });
});
