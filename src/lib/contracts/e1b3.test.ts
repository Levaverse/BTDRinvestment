import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { credit, moveToPayable, payOutForPayout, payOutForPayoutOnChain, readLedger, redemptionSettlement, settleRedemptionLedger } from "@/lib/ledger/holder-ledger";
import { enqueueAt, notificationTime } from "@/lib/notify/outbox";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// E1b 第三轮返修（docs/contract-gaps.md"第三轮（被审 09ba67e，只复核第二轮改动）"）：代码一侧的三条——
// G3-a-08 通知时刻的日历校验、G3-a-04 按链核销过账、G3-a-09 结算记录读回的字段名。每条一组用例，在 PGlite 里按真实表结构实跑。
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());
const w = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn, { viewer: "system" });
const P = "foundation.test";
const A = "00000000-0000-4000-8000-0000000004a1";
const B = "00000000-0000-4000-8000-0000000004b1";
const base = (scope: string, holder: string, ref: string) => ({ scope, holder, ref, reason: "fixture", lockVersion: 1, producedBy: P });
const row = async (q: Queryable, scope: string, holder: string) => (await readLedger(q, scope)).find((r) => r.holder === holder);

describe("G3-a-08 W-04 notificationTime / enqueueAt：不存在的日历日期抛错、不写入；合法时区偏移照旧换成 UTC", () => {
  it("2027-02-30、平年 02-29、24 点、60 分都拒绝；带偏移、省略秒、毫秒的合法时刻照旧", async () => {
    for (const bad of ["2027-02-30T15:00:00Z", "2027-02-29T15:00:00Z", "2027-04-31T08:00:00+08:00", "2027-03-01T24:00:00Z", "2027-03-01T23:60:00Z", "2027-03-01T23:59:60Z", "2027-13-01T00:00:00Z"]) {
      expect(() => notificationTime(bad), bad).toThrow(/真实的日历日/);
    }
    expect(notificationTime("2027-03-01T10:00:00-05:00")).toBe("2027-03-01T15:00:00.000Z");
    expect(notificationTime("2027-03-01T08:30+08:00")).toBe("2027-03-01T00:30:00.000Z");
    expect(notificationTime("2028-02-29T00:00:00.123456Z")).toBe("2028-02-29T00:00:00.123Z");
    expect(notificationTime(new Date("2027-03-01T15:00:00Z"))).toBe("2027-03-01T15:00:00.000Z");
    await w(async (q) => {
      const s = "e2e-g3a08";
      await expect(enqueueAt(q, { scope: s, eventKey: "g3a08:1", level: "immediate", template: "generic", producedBy: "t" }, "2027-02-30T15:00:00Z")).rejects.toThrow();
      expect((await q.query("select 1 from notifications where scope = $1", [s])).rows).toEqual([]);
      expect(await enqueueAt(q, { scope: s, eventKey: "g3a08:2", level: "immediate", template: "generic", producedBy: "t" }, "2027-03-01T10:00:00-05:00")).toEqual({ created: true });
      expect((await q.query<{ at: Date }>("select created_at as at from notifications where scope = $1", [s])).rows.map((r) => new Date(r.at).toISOString())).toEqual(["2027-03-01T15:00:00.000Z"]);
    });
  });
});

describe("G3-a-04 W-33、W-29 payOutForPayoutOnChain：按（付款单、链、交易编号）绑定过账", () => {
  const tx = "0x" + "c4".repeat(32);
  const sheet = async (q: Queryable, scope: string, id: string, chainId: number, amount = "619.00") =>
    q.query("insert into payouts (id, scope, produced_by, payout_address, chain_id, usdc_contract, amount, status) values ($1, $2, 'fixture', 'payout-test', $3, 'contract-test', $4, 'awaiting_chain')", [id, scope, chainId, amount]);
  const input = (scope: string, holder: string, payoutId: string, chainId: number, txHash = tx) =>
    ({ scope, holder, payoutId, chainId, txHash, sheetAmount: "619.00", transferred: "619.00", withdrawFee: "1.00", lockVersion: 1, producedBy: "follow.payouts" });
  const ids = { a: "00000000-0000-4000-8000-00000000c401", b: "00000000-0000-4000-8000-00000000c402", c: "00000000-0000-4000-8000-00000000c403" };

  it("同链同编号只能核销一张单；异链同编号可分别核销；各自重跑 duplicate、无重复流水；原有 payOutForPayout 对异链同编号仍保守拒绝", async () => {
    await w(async (q) => {
      const s = "e2e-g3a04";
      for (const h of [A, B]) {
        await credit(q, { ...base(s, h, `dep-${h}`), amount: "1240" });
        await moveToPayable(q, { ...base(s, h, `sale-${h}`), amount: "1240" });
      }
      await sheet(q, s, ids.a, 8453);
      await sheet(q, s, ids.b, 42161);
      await sheet(q, s, ids.c, 8453);
      expect(await payOutForPayoutOnChain(q, input(s, A, ids.a, 8453))).toEqual({ applied: true, posted: "620.000000" });
      // 同一张单、同一笔交易重跑：duplicate，不再扣。
      expect(await payOutForPayoutOnChain(q, input(s, A, ids.a, 8453, tx.toUpperCase().replace("0X", "0x")))).toEqual({ applied: false, duplicate: true, posted: "620.000000" });
      // 另一条链上编号相同的交易核销另一张单：放行，流水引用格式不变。
      expect(await payOutForPayoutOnChain(q, input(s, B, ids.b, 42161))).toEqual({ applied: true, posted: "620.000000" });
      expect(await payOutForPayoutOnChain(q, input(s, B, ids.b, 42161))).toEqual({ applied: false, duplicate: true, posted: "620.000000" });
      // 同一条链上的同一笔交易再核销另一张单：拒绝，不写。
      await expect(payOutForPayoutOnChain(q, input(s, B, ids.c, 8453))).rejects.toMatchObject({ code: "payout-mismatch" });
      // 同一张单换一笔交易：拒绝。
      await expect(payOutForPayoutOnChain(q, input(s, A, ids.a, 8453, "0x" + "c5".repeat(32)))).rejects.toMatchObject({ code: "payout-mismatch" });
      // 付款单不在这条链上、或读不到：拒绝。
      await expect(payOutForPayoutOnChain(q, input(s, A, ids.c, 42161, "0x" + "c6".repeat(32)))).rejects.toMatchObject({ code: "payout-mismatch" });
      await expect(payOutForPayoutOnChain(q, input(s, A, "00000000-0000-4000-8000-00000000c4ff", 8453, "0x" + "c7".repeat(32)))).rejects.toMatchObject({ code: "payout-mismatch" });
      // 入参写法不对：拒绝。
      await expect(payOutForPayoutOnChain(q, { ...input(s, A, ids.c, 8453, "0x" + "c8".repeat(32)), chainId: 0 })).rejects.toMatchObject({ code: "bad-amount" });
      // 原有出口签名、行为不变：只看交易编号，异链同编号对它是更严的拒绝（不会重复过账）。
      await expect(payOutForPayout(q, { scope: s, holder: B, payoutId: ids.c, txHash: tx, sheetAmount: "619.00", transferred: "619.00", withdrawFee: "1.00", lockVersion: 1, producedBy: "follow.payouts" })).rejects.toMatchObject({ code: "payout-mismatch" });
      const outs = (await q.query<{ holder: string; ref: string; amount: string }>("select holder, ref, amount::text as amount from holder_ledger_moves where scope = $1 and kind = 'pay_out' order by ref", [s])).rows;
      expect(outs).toEqual([
        { holder: A, ref: `payout:${ids.a}:${tx}`, amount: "620.000000" },
        { holder: B, ref: `payout:${ids.b}:${tx}`, amount: "620.000000" },
      ].sort((x, y) => x.ref.localeCompare(y.ref)));
      expect(await row(q, s, A)).toMatchObject({ payable: "620.000000", paidOut: "620.000000" });
      expect(await row(q, s, B)).toMatchObject({ payable: "620.000000", paidOut: "620.000000" });
    });
  });
});

describe("G3-a-09 W-33 redemptionSettlement：写入参数叫 at，读回的结算时刻字段叫 settledAt", () => {
  it("写入结算后读回同一时刻（settledAt，没有 at 字段）；重跑仍返回首次保存的时刻", async () => {
    await w(async (q) => {
      const s = "e2e-g3a09";
      await credit(q, { ...base(s, "owner", "dep-o"), amount: "1000" });
      await credit(q, { ...base(s, A, "dep-a"), amount: "650" });
      await moveToPayable(q, { ...base(s, A, "sale-a"), amount: "650" });
      const at = new Date("2027-03-05T15:00:00Z");
      const input = { scope: s, follower: A, redemptionId: "r-g3a09", proceeds: "650.00", principal: "500.00", withdrawFee: "1.00", withdrawMultiple: "0.01", lockVersion: 1, producedBy: "follow.redemptions", at };
      await settleRedemptionLedger(q, input);
      const r = await redemptionSettlement(q, s, "r-g3a09");
      expect(r).toMatchObject({ status: "settled", settledAt: "2027-03-05T15:00:00.000Z" });
      expect(r).not.toHaveProperty("at");
      await settleRedemptionLedger(q, { ...input, at: new Date("2027-03-06T15:00:00Z") });
      expect(await redemptionSettlement(q, s, "r-g3a09")).toMatchObject({ settledAt: "2027-03-05T15:00:00.000Z" });
    });
  });
});
