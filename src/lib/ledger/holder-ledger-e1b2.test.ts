import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import {
  credit, creditSaleProceeds, moveToPayable, payOutForPayout, pendingSaleProceeds, readLedger, recordSale, redemptionSettlement, reserve, settle, settleRedemptionLedger,
} from "./holder-ledger";

// E1b 第二轮返修（l1）：W-33 追加（G2-g1-03 卖出扣股与所得入账、G2-g2-02 按赎回编号保存结算结果、G2-g2-03 付款单核销过账）。
// 金额照计划 2.9 的例子：发起人本金 1000、A 本金 500，A 所得 650.00、提现费 1.00 → 发起人得 30.00、应付 619.00。
const P = "foundation.test";
const A = "00000000-0000-4000-8000-0000000003a1";
const B = "00000000-0000-4000-8000-0000000003b1";
const AT = new Date("2027-03-05T15:00:00Z");
const base = (scope: string, holder: string, ref: string) => ({ scope, holder, ref, reason: "fixture", lockVersion: 1, producedBy: P });
const row = async (q: Queryable, scope: string, holder: string) => (await readLedger(q, scope)).find((r) => r.holder === holder);
const moves = async (q: Queryable, scope: string) =>
  (await q.query<{ holder: string; kind: string; ref: string; amount: string; shares: string }>("select holder, kind, ref, amount::text as amount, shares::text as shares from holder_ledger_moves where scope = $1 and reason <> 'fixture' order by holder, kind, ref", [scope])).rows;

describe("持有人账本 W-33 追加（E1b 第二轮 l1）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());
  const w = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn, { viewer: "system" });

  it("G2-g1-03 缺口对照：卖出没有预留，现有 settle 扣不了股（no-reservation），也没有区分\"未到账\"的所得入口", async () => {
    await w(async (q) => {
      const s = "e2e-l1b-sale-gap";
      await credit(q, { ...base(s, "owner", "dep"), amount: "1000" });
      await reserve(q, { ...base(s, "owner", "buy-1"), amount: "100" });
      await settle(q, { ...base(s, "owner", "buy-1"), reserved: "100", spent: "76.50", sharesDelta: "25" });
      await expect(settle(q, { ...base(s, "owner", "sell-1"), reserved: "0", spent: "0", sharesDelta: "-25" })).rejects.toMatchObject({ code: "no-reservation" });
    });
  });

  it("G2-g1-03 recordSale / creditSaleProceeds / pendingSaleProceeds：成交扣股、交割后才入可用；重跑不重复；没扣股不能入账；股数不够整笔拒绝", async () => {
    await w(async (q) => {
      const s = "e2e-l1b-sale";
      await credit(q, { ...base(s, "owner", "dep"), amount: "1000" });
      await reserve(q, { ...base(s, "owner", "buy-1"), amount: "100" });
      await settle(q, { ...base(s, "owner", "buy-1"), reserved: "100", spent: "76.50", sharesDelta: "25" });
      const sale = { scope: s, holder: "owner", executionId: "exec-s1", shares: "25", lockVersion: 1, producedBy: "trading.sell" };
      expect(await recordSale(q, sale)).toEqual({ applied: true });
      expect(await recordSale(q, sale)).toEqual({ applied: false, duplicate: true });
      await expect(recordSale(q, { ...sale, executionId: "exec-s2", shares: "1" })).rejects.toMatchObject({ code: "insufficient" });
      await expect(recordSale(q, { ...sale, executionId: "exec-s3", shares: "-1" })).rejects.toMatchObject({ code: "bad-amount" });
      // 未到账：股数已扣，可用不变，列在待到账里。
      expect(await row(q, s, "owner")).toMatchObject({ shares: "0.00000000", available: "923.500000" });
      expect((await pendingSaleProceeds(q, s)).map((p) => [p.holder, p.executionId, p.shares])).toEqual([["owner", "exec-s1", "25.00000000"]]);
      await expect(creditSaleProceeds(q, { scope: s, holder: "owner", executionId: "exec-x", amount: "80", lockVersion: 1, producedBy: "trading.reconcile" })).rejects.toMatchObject({ code: "no-sale" });
      const proceeds = { scope: s, holder: "owner", executionId: "exec-s1", amount: "80.250000", lockVersion: 1, producedBy: "trading.reconcile" };
      expect(await creditSaleProceeds(q, proceeds)).toEqual({ applied: true });
      expect(await creditSaleProceeds(q, proceeds)).toEqual({ applied: false, duplicate: true });
      expect(await row(q, s, "owner")).toMatchObject({ shares: "0.00000000", available: "1003.750000" });
      expect(await pendingSaleProceeds(q, s)).toEqual([]);
      expect(await moves(q, s)).toEqual([
        { holder: "owner", kind: "credit", ref: "sale-proceeds:exec-s1", amount: "80.250000", shares: "0.00000000" },
        { holder: "owner", kind: "settle", ref: "sale:exec-s1", amount: "0.000000", shares: "-25.00000000" },
      ]);
    });
  });

  it("G2-g1-03 赎回卖出：所得到账时同一保存点转为赎回应付，可用不变；没投出去的现金经 moveToPayable（redemption-cash:<赎回编号>）", async () => {
    await w(async (q) => {
      const s = "e2e-l1b-redeem-sale";
      await credit(q, { ...base(s, A, "dep-a"), amount: "500" });
      await reserve(q, { ...base(s, A, "buy-1"), amount: "120" });
      await settle(q, { ...base(s, A, "buy-1"), reserved: "120", spent: "100.98", sharesDelta: "33" });
      expect(await moveToPayable(q, { ...base(s, A, "redemption-cash:r1"), reason: "赎回：未投出的现金", amount: "399.02" })).toEqual({ applied: true });
      expect(await recordSale(q, { scope: s, holder: A, executionId: "exec-r1", shares: "33", lockVersion: 2, producedBy: "trading.redeem-sell" })).toEqual({ applied: true });
      const proceeds = { scope: s, holder: A, executionId: "exec-r1", amount: "250.980000", redemptionId: "r1", lockVersion: 2, producedBy: "trading.reconcile" };
      expect(await creditSaleProceeds(q, proceeds)).toEqual({ applied: true });
      expect(await creditSaleProceeds(q, proceeds)).toEqual({ applied: false, duplicate: true });
      expect(await row(q, s, A)).toMatchObject({ available: "0.000000", payable: "650.000000", shares: "0.00000000" });
    });
  });

  it("G2-g2-02 settleRedemptionLedger：盈利、零分成、舍入都保存结算明细；重跑返回第一次的结果、不重复分成；所得没全部转进应付时整笔拒绝、读回仍是未结算", async () => {
    await w(async (q) => {
      const s = "e2e-l1b-settle";
      await credit(q, { ...base(s, "owner", "dep-o"), amount: "1000" });
      for (const [h, amt] of [[A, "650"], [B, "450"]] as const) {
        await credit(q, { ...base(s, h, `dep-${h}`), amount: amt });
        await moveToPayable(q, { ...base(s, h, `sale-${h}`), amount: amt });
      }
      const input = { scope: s, follower: A, redemptionId: "r-a", proceeds: "650.00", principal: "500.00", withdrawFee: "1.00", withdrawMultiple: "0.01", lockVersion: 1, producedBy: "follow.redemptions", at: AT };
      expect(await redemptionSettlement(q, s, "r-a")).toEqual({ status: "unsettled" });
      const first = await settleRedemptionLedger(q, input);
      expect(first).toEqual({
        applied: true,
        settlement: { redemptionId: "r-a", follower: A, proceeds: "650.000000", principal: "500.000000", profit: "150.000000", ownerTake: "30.000000", withdrawFee: "1.000000", payable: "619.000000", lockVersion: 1, settledAt: AT.toISOString() },
      });
      expect(await redemptionSettlement(q, s, "r-a")).toEqual({ status: "settled", ...first.settlement });
      // 重跑（例如过账后、生成付款单前中断）：返回第一次保存的结果，不按新入参重算，不重复分成。
      expect(await settleRedemptionLedger(q, { ...input, withdrawFee: "2.00", at: new Date("2027-03-06T15:00:00Z") })).toEqual({ applied: false, duplicate: true, settlement: first.settlement });
      expect(await row(q, s, A)).toMatchObject({ payable: "620.000000" });
      expect(await row(q, s, "owner")).toMatchObject({ available: "1030.000000" });

      // 亏损：发起人不收，仍记已结算，应付 449.00。
      const loss = await settleRedemptionLedger(q, { ...input, follower: B, redemptionId: "r-b", proceeds: "450.00" });
      expect(loss.settlement).toMatchObject({ ownerTake: "0.000000", payable: "449.000000", profit: "-50.000000" });
      expect(await redemptionSettlement(q, s, "r-b")).toMatchObject({ status: "settled", ownerTake: "0.000000", payable: "449.000000" });
      expect((await moves(q, s)).filter((m) => m.ref.endsWith("r-b"))).toEqual([{ holder: B, kind: "settle", ref: "redemption-settlement:r-b", amount: "0.000000", shares: "0.00000000" }]);
    });
  });

  it("G2-g2-02 舍入：所得 650.005 → 发起人 30.00、应付 619.00，零头 0.005 留在 A 名下；结算失败回滚，读回未结算；记录读不出为 unreadable", async () => {
    await w(async (q) => {
      const s = "e2e-l1b-settle-round";
      await credit(q, { ...base(s, "owner", "dep-o"), amount: "1000" });
      await credit(q, { ...base(s, A, "dep-a"), amount: "650.005" });
      await moveToPayable(q, { ...base(s, A, "sale-a"), amount: "650.005" });
      const input = { scope: s, follower: A, redemptionId: "r-round", proceeds: "650.005", principal: "500.00", withdrawFee: "1.00", withdrawMultiple: "0.01", lockVersion: 1, producedBy: "follow.redemptions", at: AT };
      // 所得报多了（应付里没有那么多）：整笔拒绝，分成和结算记录都不写。
      await expect(settleRedemptionLedger(q, { ...input, redemptionId: "r-too-much", proceeds: "700" })).rejects.toMatchObject({ code: "insufficient" });
      expect(await redemptionSettlement(q, s, "r-too-much")).toEqual({ status: "unsettled" });
      const r = await settleRedemptionLedger(q, input);
      expect(r.settlement).toMatchObject({ ownerTake: "30.000000", payable: "619.000000" });
      expect(await row(q, s, A)).toMatchObject({ payable: "620.005000" });
      await q.query("insert into holder_ledger_moves (scope, produced_by, holder, kind, ref, reason) values ($1, 'fixture', $2, 'settle', 'redemption-settlement:r-bad', 'settled ok')", [s, A]);
      expect(await redemptionSettlement(q, s, "r-bad")).toEqual({ status: "unreadable" });
      await expect(settleRedemptionLedger(q, { ...input, redemptionId: "r-bad" })).rejects.toMatchObject({ code: "review-mismatch" });
    });
  });

  it("G2-g2-03 payOutForPayout：精确付款应付 → 已付出（含提现费），流水绑定付款单和交易；重跑不重复；同一单换交易、同一交易换单都拒绝；少付只记核销部分；多付只记付款单金额；应付不够整笔拒绝", async () => {
    await w(async (q) => {
      const s = "e2e-l1b-payout";
      const tx = (n: number) => "0x" + n.toString(16).padStart(64, "0");
      for (const h of [A, B]) {
        await credit(q, { ...base(s, h, `dep-${h}`), amount: "620" });
        await moveToPayable(q, { ...base(s, h, `sale-${h}`), amount: "620" });
      }
      const exact = { scope: s, holder: A, payoutId: "pay-a", txHash: tx(0xa1), sheetAmount: "619.00", transferred: "619.000000", withdrawFee: "1.00", lockVersion: 1, producedBy: "follow.payouts" };
      expect(await payOutForPayout(q, exact)).toEqual({ applied: true, posted: "620.000000" });
      expect(await payOutForPayout(q, { ...exact, txHash: exact.txHash.toUpperCase().replace("0X", "0x") })).toEqual({ applied: false, duplicate: true, posted: "620.000000" });
      expect(await row(q, s, A)).toMatchObject({ payable: "0.000000", paidOut: "620.000000" });
      await expect(payOutForPayout(q, { ...exact, txHash: tx(0xa2) })).rejects.toMatchObject({ code: "payout-mismatch" });
      await expect(payOutForPayout(q, { ...exact, holder: B, payoutId: "pay-b" })).rejects.toMatchObject({ code: "payout-mismatch" });

      // 少付：付款单 619、实际转了 600 → 只记 600 + 1；剩下的 19 由补付单另行过账。
      expect(await payOutForPayout(q, { ...exact, holder: B, payoutId: "pay-b", txHash: tx(0xb1), transferred: "600" })).toEqual({ applied: true, posted: "601.000000" });
      expect(await row(q, s, B)).toMatchObject({ payable: "19.000000", paidOut: "601.000000" });
      // 应付不够：整笔拒绝，不写流水。
      await expect(payOutForPayout(q, { ...exact, holder: B, payoutId: "pay-b2", txHash: tx(0xb2), sheetAmount: "19.00", transferred: "19", withdrawFee: "1.00" })).rejects.toMatchObject({ code: "insufficient" });
      // 多付：只记付款单金额。
      expect(await payOutForPayout(q, { ...exact, holder: B, payoutId: "pay-b3", txHash: tx(0xb3), sheetAmount: "19.00", transferred: "25", withdrawFee: "0" })).toEqual({ applied: true, posted: "19.000000" });
      expect(await row(q, s, B)).toMatchObject({ payable: "0.000000", paidOut: "620.000000" });
      expect((await moves(q, s)).filter((m) => m.kind === "pay_out").map((m) => m.ref).sort()).toEqual([`payout:pay-a:${tx(0xa1)}`, `payout:pay-b3:${tx(0xb3)}`, `payout:pay-b:${tx(0xb1)}`].sort());
    });
  });
});
