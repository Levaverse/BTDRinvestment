import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { settleRedemption } from "@/lib/money";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { credit, LedgerRejected, moveToPayable, readLedger, shareProfit } from "./holder-ledger";

// E1b 返修（l1）：G-g2-06。follow:settlement 的盈利场景要"从 A 的应付扣下分成、加到发起人可用"，原来的入口做不到：
// payOut 只把钱转进同一人的已付出栏，credit 只加不减（从 A 扣下的钱凭空消失或凭空多出）。
const A = "00000000-0000-4000-8000-0000000000a1";
const m = (scope: string, holder: string, ref: string) => ({ scope, holder, ref, reason: "fixture", lockVersion: 1, producedBy: "fixture" });

describe("持有人账本：赎回分成（W-33 补充，E1b l1 G-g2-06）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  const seed = async (scope: string, proceeds: string) =>
    db.as("test_worker", async (q) => {
      await credit(q, { ...m(scope, "owner", "owner-principal"), amount: "1000" });
      await credit(q, { ...m(scope, A, "a-proceeds"), amount: proceeds });
      await moveToPayable(q, { ...m(scope, A, "redeem-1"), amount: proceeds });
    });
  const totals = async (scope: string) => {
    const rows = await db.as("test_worker", (q) => readLedger(q, scope));
    const a = rows.find((r) => r.holder === A);
    const owner = rows.find((r) => r.holder === "owner");
    const sum = (r: typeof a) => ["available", "reserved", "payable", "pendingReview", "paidOut"].reduce((acc, k) => acc + Number((r as Record<string, string>)[k]), 0);
    return { aTotal: sum(a).toFixed(6), aPayable: a?.payable, ownerAvailable: owner?.available };
  };

  it("盈利：A 名下 650.00、本金 500.00 → 发起人得 30.00，A 合计 620.00、发起人可用 1030.00；重复执行不重复分成", async () => {
    const s = "e2e-l1-share-profit";
    await seed(s, "650.00");
    const { ownerTake, payable } = settleRedemption({ proceeds: "650.00", principal: "500.00", withdrawFee: "1.00", withdrawMultiple: "0.01" });
    expect([ownerTake, payable]).toEqual(["30.00", "619.00"]);
    const share = { scope: s, follower: A, redemptionId: "redeem-1", amount: ownerTake, lockVersion: 1, producedBy: "follow.redemptions" };
    expect(await db.as("test_worker", (q) => shareProfit(q, share))).toEqual({ applied: true });
    expect(await totals(s)).toEqual({ aTotal: "620.000000", aPayable: "620.000000", ownerAvailable: "1030.000000" });
    expect(await db.as("test_worker", (q) => shareProfit(q, share))).toEqual({ applied: false, duplicate: true });
    expect(await totals(s)).toEqual({ aTotal: "620.000000", aPayable: "620.000000", ownerAvailable: "1030.000000" });
    const moves = (await db.as("test_worker", (q) => q.query<{ holder: string; kind: string; amount: string; produced_by: string }>("select holder, kind, amount::text, produced_by from holder_ledger_moves where scope = $1 and ref = 'profit-share:redeem-1' order by holder", [s]))).rows;
    expect(moves).toEqual([
      { holder: A, kind: "settle", amount: "30.000000", produced_by: "follow.redemptions" },
      { holder: "owner", kind: "credit", amount: "30.000000", produced_by: "follow.redemptions" },
    ]);
  });

  it("亏损：分成为 0，什么都不写；舍入：619.005 的零头 0.005 留在 A 名下", async () => {
    const loss = "e2e-l1-share-loss";
    await seed(loss, "450.00");
    const l = settleRedemption({ proceeds: "450.00", principal: "500.00", withdrawFee: "1.00", withdrawMultiple: "0.01" });
    expect(await db.as("test_worker", (q) => shareProfit(q, { scope: loss, follower: A, redemptionId: "redeem-1", amount: l.ownerTake, lockVersion: 1, producedBy: "follow.redemptions" }))).toEqual({ applied: false, zero: true });
    expect(await totals(loss)).toEqual({ aTotal: "450.000000", aPayable: "450.000000", ownerAvailable: "1000.000000" });
    const rounding = "e2e-l1-share-rounding";
    await seed(rounding, "620.005");
    const r = settleRedemption({ proceeds: "620.005", principal: "620.005", withdrawFee: "1.00", withdrawMultiple: "0.01" });
    expect(r).toMatchObject({ ownerTake: "0.00", payable: "619.00" });
    expect(await db.as("test_worker", (q) => shareProfit(q, { scope: rounding, follower: A, redemptionId: "redeem-1", amount: r.ownerTake, lockVersion: 1, producedBy: "follow.redemptions" }))).toEqual({ applied: false, zero: true });
    expect(await totals(rounding)).toEqual({ aTotal: "620.005000", aPayable: "620.005000", ownerAvailable: "1000.000000" });
  });

  it("A 的应付不够、或发起人没开户：整笔拒绝，两边都不写；不能从发起人名下分给发起人", async () => {
    const s = "e2e-l1-share-reject";
    await seed(s, "10.00");
    await expect(db.as("test_worker", (q) => shareProfit(q, { scope: s, follower: A, redemptionId: "redeem-1", amount: "30.00", lockVersion: 1, producedBy: "follow.redemptions" }))).rejects.toMatchObject({ code: "insufficient" });
    expect(await totals(s)).toEqual({ aTotal: "10.000000", aPayable: "10.000000", ownerAvailable: "1000.000000" });
    const noOwner = "e2e-l1-share-no-owner";
    await db.as("test_worker", async (q) => {
      await credit(q, { ...m(noOwner, A, "a-proceeds"), amount: "650" });
      await moveToPayable(q, { ...m(noOwner, A, "redeem-1"), amount: "650" });
    });
    await expect(db.as("test_worker", (q) => shareProfit(q, { scope: noOwner, follower: A, redemptionId: "redeem-1", amount: "30.00", lockVersion: 1, producedBy: "follow.redemptions" }))).rejects.toMatchObject({ code: "no-holder" });
    expect((await db.as("test_worker", (q) => q.query("select 1 from holder_ledger_moves where scope = $1 and ref like 'profit-share:%'", [noOwner]))).rows).toEqual([]);
    await expect(db.as("test_worker", (q) => shareProfit(q, { scope: s, follower: "owner", redemptionId: "x", amount: "1", lockVersion: 1, producedBy: "x" }))).rejects.toBeInstanceOf(LedgerRejected);
  });
});
