import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import {
  credit, holdForReview, moveToPayable, PAYOUT_FEE_BEARER, payOutForPayoutSheet, readLedger, resolveReview, settleRedemptionLedger,
} from "@/lib/ledger/holder-ledger";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// 地基返修（答复落地，2026-12-30）：发起人对"退款付款单、补付单的提现费由谁承担"照推荐答复——
// 退款单由发起人承担（不扣跟投人），补付单不再收第二次（同一笔只扣一次，已含在原付款单的快照里）。
// 这里在 PGlite 里按真实表结构证明 payOutForPayoutSheet 对三种付款单的过账结果。
let db: TestDb;
beforeAll(async () => {
  db = await createTestDb("test");
}, 120_000);
afterAll(() => db.close());
const w = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn, { viewer: "system" });
const P = "foundation.test";
const A = "00000000-0000-4000-8000-0000000005a1";
const B = "00000000-0000-4000-8000-0000000005b1";
const R = "00000000-0000-4000-8000-0000000005e1";
const base = (scope: string, holder: string, ref: string) => ({ scope, holder, ref, reason: "fixture", lockVersion: 1, producedBy: P });
const row = async (q: Queryable, scope: string, holder: string) => (await readLedger(q, scope)).find((r) => r.holder === holder);
// 付款单归属（follower_id）：E1b 收尾补修后过账要核对它，fixture 写明每张单归哪位持有人。
const sheet = (q: Queryable, scope: string, follower: string, id: string, kind: "redemption" | "refund" | "topup", amount: string, redemptionId: string | null = null) =>
  q.query(
    "insert into payouts (id, scope, produced_by, follower_id, payout_address, chain_id, usdc_contract, amount, status, kind, redemption_id) values ($1, $2, 'fixture', $6, 'payout-test', 8453, 'contract-test', $3, 'awaiting_chain', $4, $5)",
    [id, scope, amount, kind, redemptionId, follower],
  );
const pay = (scope: string, holder: string, payoutId: string, txHash: string, transferred: string, actualWithdrawFee = "1.00") =>
  ({ scope, holder, payoutId, chainId: 8453, txHash, transferred, actualWithdrawFee, lockVersion: 1, producedBy: "follow.payouts" });
const moves = async (q: Queryable, scope: string) =>
  (await q.query<{ holder: string; ref: string; amount: string }>("select holder, ref, amount::text as amount from holder_ledger_moves where scope = $1 and kind = 'pay_out' order by ref", [scope])).rows;
const tx = (n: string) => "0x" + n.repeat(32);

// plan 2.9 例：A 本金 500、所得 650.00、提现费 1.00 → 发起人得 30.00，应付 619.00；A 的赎回应付在结算后是 620.00（应付 + 提现费）。
async function settledRedemption(q: Queryable, s: string) {
  await credit(q, { ...base(s, "owner", "dep-o"), amount: "1000" });
  await credit(q, { ...base(s, A, "dep-a"), amount: "650" });
  await moveToPayable(q, { ...base(s, A, "sale-a"), amount: "650" });
  await settleRedemptionLedger(q, { scope: s, follower: A, redemptionId: R, proceeds: "650.00", principal: "500.00", withdrawFee: "1.00", withdrawMultiple: "0.01", lockVersion: 1, producedBy: "follow.redemptions", at: new Date("2027-03-05T15:00:00Z") });
}

describe("答复落地 W-33、W-29 payOutForPayoutSheet：提现费按付款单种类由谁承担", () => {
  it("口径表：赎回单由跟投人承担（取结算快照），退款单、补付单由发起人承担", () => {
    expect(PAYOUT_FEE_BEARER).toEqual({ redemption: "follower", refund: "owner", topup: "owner" });
  });

  it("赎回付款单：跟投人一侧记付款单金额 + 结算记录里的提现费快照，不看这次实际提现费；发起人一侧不动；重跑 duplicate", async () => {
    await w(async (q) => {
      const s = "e2e-fee-red";
      await settledRedemption(q, s);
      const id = "00000000-0000-4000-8000-0000000005c1";
      await sheet(q, s, A, id, "redemption", "619.00", R);
      expect(await payOutForPayoutSheet(q, pay(s, A, id, tx("d1"), "619.00", "1.50")))
        .toEqual({ applied: true, posted: "620.000000", kind: "redemption", followerFee: "1.000000", ownerFee: "0.000000" });
      expect(await payOutForPayoutSheet(q, pay(s, A, id, tx("d1"), "619.00", "1.50"))).toMatchObject({ applied: false, duplicate: true, posted: "620.000000" });
      expect(await row(q, s, A)).toMatchObject({ payable: "0.000000", paidOut: "620.000000" });
      expect(await row(q, s, "owner")).toMatchObject({ available: "1030.000000", paidOut: "0.000000" });
      expect(await moves(q, s)).toEqual([{ holder: A, ref: `payout:${id}:${tx("d1")}`, amount: "620.000000" }]);
    });
  });

  it("赎回少付 0.01 后的补付单：跟投人一侧只记 0.01（提现费不再收第二次），合计仍是 620.00；补付这次的实际提现费记在发起人名下", async () => {
    await w(async (q) => {
      const s = "e2e-fee-red-topup";
      await settledRedemption(q, s);
      const orig = "00000000-0000-4000-8000-0000000005c2";
      const top = "00000000-0000-4000-8000-0000000005c3";
      await sheet(q, s, A, orig, "redemption", "619.00", R);
      // 少付：只记实际核销的 618.99 + 快照里的提现费 1.00。
      expect(await payOutForPayoutSheet(q, pay(s, A, orig, tx("d2"), "618.99"))).toMatchObject({ applied: true, posted: "619.990000", followerFee: "1.000000", ownerFee: "0.000000" });
      expect(await row(q, s, A)).toMatchObject({ payable: "0.010000", paidOut: "619.990000" });
      await sheet(q, s, A, top, "topup", "0.01", R);
      expect(await payOutForPayoutSheet(q, pay(s, A, top, tx("d3"), "0.01", "1.00")))
        .toEqual({ applied: true, posted: "0.010000", kind: "topup", followerFee: "0.000000", ownerFee: "1.000000" });
      expect(await payOutForPayoutSheet(q, pay(s, A, top, tx("d3"), "0.01", "1.00"))).toMatchObject({ applied: false, duplicate: true });
      // 跟投人：同一笔赎回只扣一次提现费，合计已付出 620.00 = 应付 619.00 + 提现费 1.00。
      expect(await row(q, s, A)).toMatchObject({ payable: "0.000000", paidOut: "620.000000" });
      // 发起人：可用 1030.00 − 补付那次的提现费 1.00，已付出 1.00（plan 2.8 CR-002：已付出含提现费）。
      expect(await row(q, s, "owner")).toMatchObject({ available: "1029.000000", paidOut: "1.000000" });
      expect(await moves(q, s)).toEqual([
        { holder: "owner", ref: `payout-fee:${top}:${tx("d3")}`, amount: "1.000000" },
        { holder: A, ref: `payout:${orig}:${tx("d2")}`, amount: "619.990000" },
        { holder: A, ref: `payout:${top}:${tx("d3")}`, amount: "0.010000" },
      ]);
    });
  });

  it("退款付款单：跟投人一侧只记退款金额（不扣提现费），实际提现费由发起人承担；少付后的补付单同样不扣跟投人；重跑 duplicate", async () => {
    await w(async (q) => {
      const s = "e2e-fee-refund";
      await credit(q, { ...base(s, "owner", "dep-o"), amount: "1000" });
      await holdForReview(q, { ...base(s, B, "dep-b"), amount: "300" });
      await resolveReview(q, { ...base(s, B, "dep-b"), amount: "300", outcome: "refund" });
      const ref1 = "00000000-0000-4000-8000-0000000005d1";
      const ref2 = "00000000-0000-4000-8000-0000000005d2";
      const top = "00000000-0000-4000-8000-0000000005d3";
      await sheet(q, s, B, ref1, "refund", "200.00");
      await sheet(q, s, B, ref2, "refund", "100.00");
      expect(await payOutForPayoutSheet(q, pay(s, B, ref1, tx("e1"), "200.00", "1.00")))
        .toEqual({ applied: true, posted: "200.000000", kind: "refund", followerFee: "0.000000", ownerFee: "1.000000" });
      expect(await payOutForPayoutSheet(q, pay(s, B, ref1, tx("e1"), "200.00", "1.00"))).toMatchObject({ applied: false, duplicate: true, posted: "200.000000" });
      // 第二张退款少付 0.01：跟投人一侧只记 99.99，发起人记这次的提现费；补付单 0.01 不扣跟投人，补付这次的提现费也记在发起人名下。
      expect(await payOutForPayoutSheet(q, pay(s, B, ref2, tx("e2"), "99.99", "0.80"))).toMatchObject({ applied: true, posted: "99.990000", followerFee: "0.000000", ownerFee: "0.800000" });
      await sheet(q, s, B, top, "topup", "0.01");
      expect(await payOutForPayoutSheet(q, pay(s, B, top, tx("e3"), "0.01", "0.80"))).toMatchObject({ applied: true, posted: "0.010000", kind: "topup", followerFee: "0.000000", ownerFee: "0.800000" });
      // 跟投人：退回的正好是 300.00，一分提现费都没扣。
      expect(await row(q, s, B)).toMatchObject({ payable: "0.000000", pendingReview: "0.000000", paidOut: "300.000000" });
      // 发起人：三次提现的提现费 1.00 + 0.80 + 0.80 = 2.60，从可用转进已付出。
      expect(await row(q, s, "owner")).toMatchObject({ available: "997.400000", paidOut: "2.600000" });
      expect((await moves(q, s)).filter((x) => x.holder === "owner")).toEqual([
        { holder: "owner", ref: `payout-fee:${ref1}:${tx("e1")}`, amount: "1.000000" },
        { holder: "owner", ref: `payout-fee:${ref2}:${tx("e2")}`, amount: "0.800000" },
        { holder: "owner", ref: `payout-fee:${top}:${tx("e3")}`, amount: "0.800000" },
      ]);
    });
  });

  it("实际提现费为 0：发起人一侧不写流水；两边都要写的单在任何一边被拒时整笔不写", async () => {
    await w(async (q) => {
      const s = "e2e-fee-reject";
      await credit(q, { ...base(s, "owner", "dep-o"), amount: "0.50" });
      await holdForReview(q, { ...base(s, B, "dep-b"), amount: "300" });
      await resolveReview(q, { ...base(s, B, "dep-b"), amount: "300", outcome: "refund" });
      const zero = "00000000-0000-4000-8000-0000000005f1";
      const poor = "00000000-0000-4000-8000-0000000005f2";
      const red = "00000000-0000-4000-8000-0000000005f3";
      await sheet(q, s, B, zero, "refund", "100.00");
      await sheet(q, s, B, poor, "refund", "100.00");
      // 赎回单的赎回还没结算：取不到提现费快照。
      await sheet(q, s, B, red, "redemption", "50.00", "00000000-0000-4000-8000-0000000005ef");
      expect(await payOutForPayoutSheet(q, pay(s, B, zero, tx("f1"), "100.00", "0"))).toMatchObject({ applied: true, posted: "100.000000", ownerFee: "0.000000" });
      expect((await moves(q, s)).filter((x) => x.holder === "owner")).toEqual([]);
      // 发起人可用 0.50 不够付 1.00 的提现费：整笔拒绝，跟投人一侧也不写。
      await expect(payOutForPayoutSheet(q, pay(s, B, poor, tx("f2"), "100.00", "1.00"))).rejects.toMatchObject({ code: "insufficient" });
      await expect(payOutForPayoutSheet(q, pay(s, B, red, tx("f3"), "50.00"))).rejects.toMatchObject({ code: "payout-mismatch" });
      // 付款单读不到；交易编号、金额写法不对。
      await expect(payOutForPayoutSheet(q, pay(s, B, "00000000-0000-4000-8000-0000000005ff", tx("f4"), "100.00"))).rejects.toMatchObject({ code: "payout-mismatch" });
      await expect(payOutForPayoutSheet(q, pay(s, B, poor, "0x12", "100.00"))).rejects.toMatchObject({ code: "bad-amount" });
      await expect(payOutForPayoutSheet(q, pay(s, B, poor, tx("f5"), "100.00", "-1"))).rejects.toMatchObject({ code: "bad-amount" });
      expect(await row(q, s, B)).toMatchObject({ payable: "200.000000", paidOut: "100.000000" });
      expect(await row(q, s, "owner")).toMatchObject({ available: "0.500000", paidOut: "0.000000" });
      expect(await moves(q, s)).toEqual([{ holder: B, ref: `payout:${zero}:${tx("f1")}`, amount: "100.000000" }]);
    });
  });

  // 合并前全量审查预跑（3.2b r13）F1：同一凭证首次按零手续费过账后，重试带上非零手续费，原来会在发起人名下补记一笔、扣他的可用，
  // 接口却回 duplicate。重复核销必须保持账本不变（plan 2.8、2.9；退款单、补付单的提现费由发起人承担的答复只管第一次过账）。
  it("r13-F1 重复核销保持账本不变：首次零手续费，重试带非零手续费（退款单、补付单）；首次非零，重试换手续费；回的是第一次记下的金额", async () => {
    await w(async (q) => {
      const s = "e2e-fee-retry";
      await credit(q, { ...base(s, "owner", "dep-o"), amount: "10" });
      await holdForReview(q, { ...base(s, B, "dep-b"), amount: "300" });
      await resolveReview(q, { ...base(s, B, "dep-b"), amount: "300", outcome: "refund" });
      const refund = "00000000-0000-4000-8000-000000000601";
      const top = "00000000-0000-4000-8000-000000000602";
      const paid = "00000000-0000-4000-8000-000000000603";
      await sheet(q, s, B, refund, "refund", "100.00");
      await sheet(q, s, B, top, "topup", "100.00");
      await sheet(q, s, B, paid, "refund", "100.00");
      for (const id of [refund, top]) {
        const t = id === refund ? tx("a1") : tx("a2");
        expect(await payOutForPayoutSheet(q, pay(s, B, id, t, "100.00", "0"))).toMatchObject({ applied: true, posted: "100.000000", ownerFee: "0.000000" });
        const before = await readLedger(q, s);
        for (const fee of ["1", "0.50", "0"]) {
          expect(await payOutForPayoutSheet(q, pay(s, B, id, t, "100.00", fee))).toEqual({ applied: false, duplicate: true, posted: "100.000000", kind: id === refund ? "refund" : "topup", followerFee: "0.000000", ownerFee: "0.000000" });
        }
        expect(await readLedger(q, s)).toEqual(before);
      }
      // 首次已记发起人提现费 1.00：重试换成 2.00、0、少付的金额，都回 duplicate 与第一次记下的金额，账本不变。
      expect(await payOutForPayoutSheet(q, pay(s, B, paid, tx("a3"), "100.00", "1.00"))).toMatchObject({ applied: true, posted: "100.000000", ownerFee: "1.000000" });
      const before = await readLedger(q, s);
      for (const [transferred, fee] of [["100.00", "2.00"], ["100.00", "0"], ["99.00", "1.00"]] as const) {
        expect(await payOutForPayoutSheet(q, pay(s, B, paid, tx("a3"), transferred, fee))).toEqual({ applied: false, duplicate: true, posted: "100.000000", kind: "refund", followerFee: "0.000000", ownerFee: "1.000000" });
      }
      expect(await readLedger(q, s)).toEqual(before);
      expect(await row(q, s, "owner")).toMatchObject({ available: "9.000000", paidOut: "1.000000" });
      expect((await moves(q, s)).filter((x) => x.holder === "owner")).toEqual([{ holder: "owner", ref: `payout-fee:${paid}:${tx("a3")}`, amount: "1.000000" }]);
    });
  });

  it("r13-F1 审查给的复现：首次零手续费、重试手续费 1，发起人 paid_out 仍为 0", async () => {
    await w(async (q) => {
      const s = "e2e-fee";
      const h = "00000000-0000-4000-8000-000000000001";
      await q.query("insert into holder_ledger(scope,produced_by,holder,available,payable) values($1,$2,$3,0,5),($1,$2,$4,10,0)", [s, "x", h, "owner"]);
      await q.query("insert into payouts(id,scope,produced_by,follower_id,payout_address,chain_id,usdc_contract,amount,status,kind) values($4,$1,$2,$3,$2,1,$2,5,$5,$6)", [s, "x", h, h, "awaiting_chain", "refund"]);
      const m = { scope: s, holder: h, payoutId: h, chainId: 1, txHash: "0x" + "a".repeat(64), transferred: "5", lockVersion: 1, producedBy: "x" };
      for (const f of ["0", "1"]) await payOutForPayoutSheet(q, { ...m, actualWithdrawFee: f });
      expect((await q.query("select 1 from holder_ledger where scope = $1 and paid_out = 1", [s])).rows).toEqual([]);
      expect(await row(q, s, "owner")).toMatchObject({ available: "10.000000", paidOut: "0.000000" });
    });
  });

  it("r13-F1 举一反三：发起人一侧已有这组的提现费流水、跟投人一侧却没有（账本不一致）：整笔拒绝 payout-mismatch，两边都不写", async () => {
    await w(async (q) => {
      const s = "e2e-fee-onesided";
      await credit(q, { ...base(s, "owner", "dep-o"), amount: "10" });
      await holdForReview(q, { ...base(s, B, "dep-b"), amount: "100" });
      await resolveReview(q, { ...base(s, B, "dep-b"), amount: "100", outcome: "refund" });
      const id = "00000000-0000-4000-8000-000000000611";
      await sheet(q, s, B, id, "refund", "100.00");
      await q.query("insert into holder_ledger_moves (scope, produced_by, holder, kind, ref, amount, shares, reason, lock_version) values ($1, 'fixture', 'owner', 'pay_out', $2, 1, 0, 'fixture', 1)", [s, `payout-fee:${id}:${tx("b1")}`]);
      const before = await readLedger(q, s);
      await expect(payOutForPayoutSheet(q, pay(s, B, id, tx("b1"), "100.00", "1.00"))).rejects.toMatchObject({ code: "payout-mismatch" });
      expect(await readLedger(q, s)).toEqual(before);
      expect((await moves(q, s)).filter((x) => x.holder === B)).toEqual([]);
    });
  });
});
