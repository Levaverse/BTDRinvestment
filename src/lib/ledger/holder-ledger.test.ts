import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { credit, holdForReview, LedgerRejected, moveToPayable, openHolder, payOut, readLedger, release, reserve, resolveReview, settle } from "./holder-ledger";

const m = (scope: string, holder: string, ref: string) => ({ scope, holder, ref, reason: "test", lockVersion: 1, producedBy: "foundation.test" });

describe("持有人账本（W-33）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  it("两笔预留抢同一笔现金：只有一笔成功；扣到负数被拒", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-ledger-1";
      await credit(q, { ...m(s, "owner", "deposit-1"), amount: "100" });
      expect(await reserve(q, { ...m(s, "owner", "order-a"), amount: "80" })).toEqual({ applied: true });
      await expect(reserve(q, { ...m(s, "owner", "order-b"), amount: "80" })).rejects.toBeInstanceOf(LedgerRejected);
      await expect(moveToPayable(q, { ...m(s, "owner", "redeem-1"), amount: "50" })).rejects.toMatchObject({ code: "insufficient" });
      const [row] = await readLedger(q, s);
      expect(row).toMatchObject({ available: "20.000000", reserved: "80.000000" });
      expect((await q.query("select ref from holder_ledger_moves where scope = $1 order by ref", [s])).rows).toEqual([{ ref: "deposit-1" }, { ref: "order-a" }]);
    });
  });

  it("预留后中断再跑，不会预留两次；每次变动记下快照版本", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-ledger-2";
      await credit(q, { ...m(s, "A", "dep"), amount: "500" });
      expect(await reserve(q, { ...m(s, "A", "order-1"), amount: "100" })).toEqual({ applied: true });
      expect(await reserve(q, { ...m(s, "A", "order-1"), amount: "100" })).toEqual({ applied: false, duplicate: true });
      expect(await settle(q, { ...m(s, "A", "order-1"), reserved: "100", spent: "97.92", sharesDelta: "32" })).toEqual({ applied: true });
      // 第二次审查 F2：没有预留的单不能释放或结算（原来这一行释放了一张没预留过的单，返回成功）。
      await expect(release(q, { ...m(s, "A", "order-2"), amount: "0" })).rejects.toMatchObject({ code: "no-reservation" });
      const [row] = await readLedger(q, s);
      expect(row).toMatchObject({ available: "402.080000", reserved: "0.000000", shares: "32.00000000", lockVersion: 1 });
      const versions = await q.query<{ lock_version: number }>("select distinct lock_version from holder_ledger_moves where scope = $1", [s]);
      expect(versions.rows).toEqual([{ lock_version: 1 }]);
      await moveToPayable(q, { ...m(s, "A", "redeem"), amount: "402.08" });
      await payOut(q, { ...m(s, "A", "payout-1"), amount: "402.08" });
      expect((await readLedger(q, s))[0]).toMatchObject({ available: "0.000000", payable: "0.000000", paidOut: "402.080000" });
    });
  });

  it("释放、结算只认这张单自己的预留：别的单释放不了、金额不符拒绝、释放后不能再结算（第二次审查 F2）", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-ledger-f2";
      await credit(q, { ...m(s, "owner", "cash"), amount: "30" });
      await reserve(q, { ...m(s, "owner", "order-a"), amount: "30" });
      await expect(release(q, { ...m(s, "owner", "order-b"), amount: "30" })).rejects.toMatchObject({ code: "no-reservation" });
      await expect(settle(q, { ...m(s, "owner", "order-b"), reserved: "30", spent: "10", sharesDelta: "3" })).rejects.toMatchObject({ code: "no-reservation" });
      await expect(release(q, { ...m(s, "owner", "order-a"), amount: "20" })).rejects.toMatchObject({ code: "reservation-mismatch" });
      expect((await readLedger(q, s))[0]).toMatchObject({ available: "0.000000", reserved: "30.000000" });
      expect(await release(q, { ...m(s, "owner", "order-a"), amount: "30" })).toEqual({ applied: true });
      expect(await release(q, { ...m(s, "owner", "order-a"), amount: "30" })).toEqual({ applied: false, duplicate: true });
      await expect(settle(q, { ...m(s, "owner", "order-a"), reserved: "30", spent: "10", sharesDelta: "3" })).rejects.toMatchObject({ code: "no-reservation" });
      expect((await readLedger(q, s))[0]).toMatchObject({ available: "30.000000", reserved: "0.000000" });
    }, { commit: false });
  });

  it("没开户的持有人不能预留；金额写法不合规直接拒绝", async () => {
    await db.as("test_worker", async (q) => {
      await openHolder(q, "e2e-ledger-3", "owner", "x");
      await expect(reserve(q, { ...m("e2e-ledger-3", "nobody", "r"), amount: "1" })).rejects.toMatchObject({ code: "no-holder" });
      await expect(reserve(q, { ...m("e2e-ledger-3", "owner", "r2"), amount: "1.0000001" })).rejects.toMatchObject({ code: "bad-amount" });
      await expect(reserve(q, { ...m("e2e-ledger-3", "owner", "r3"), amount: "-1" })).rejects.toMatchObject({ code: "bad-amount" });
    });
  });
  it("地基返修 a3 F6：实际花费超过这张单的预留就整笔拒绝，不从可用里补扣", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-ledger-a3-f6";
      await credit(q, { ...m(s, "owner", "fund"), amount: "30" });
      await reserve(q, { ...m(s, "owner", "o"), amount: "10" });
      await expect(settle(q, { ...m(s, "owner", "o"), reserved: "10", spent: "11", sharesDelta: "1" })).rejects.toMatchObject({ code: "exceeds-reservation" });
      expect((await readLedger(q, s))[0]).toMatchObject({ available: "20.000000", reserved: "10.000000", shares: "0.00000000" });
      expect(await settle(q, { ...m(s, "owner", "o"), reserved: "10", spent: "10", sharesDelta: "1" })).toEqual({ applied: true });
      expect((await readLedger(q, s))[0]).toMatchObject({ available: "20.000000", reserved: "0.000000" });
    }, { commit: false });
  });

  it("地基返修 a3 F7：结算、释放必须用预留时的快照版本", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-ledger-a3-f7";
      await credit(q, { ...m(s, "owner", "fund"), amount: "30" });
      await reserve(q, { ...m(s, "owner", "o"), amount: "10" });
      await expect(settle(q, { ...m(s, "owner", "o"), lockVersion: 2, reserved: "10", spent: "9", sharesDelta: "1" })).rejects.toMatchObject({ code: "lock-version-mismatch" });
      await expect(release(q, { ...m(s, "owner", "o"), lockVersion: null, amount: "10" })).rejects.toMatchObject({ code: "lock-version-mismatch" });
      expect((await q.query("select kind from holder_ledger_moves where scope = $1 order by kind", [s])).rows).toEqual([{ kind: "credit" }, { kind: "reserve" }]);
      expect(await settle(q, { ...m(s, "owner", "o"), reserved: "10", spent: "9", sharesDelta: "1" })).toEqual({ applied: true });
      // 只有发起人本金的单（快照版本为空）照样能结算。
      await reserve(q, { ...m(s, "owner", "p"), lockVersion: null, amount: "5" });
      expect(await release(q, { ...m(s, "owner", "p"), lockVersion: null, amount: "5" })).toEqual({ applied: true });
    }, { commit: false });
  });

  it("地基返修 a3 F8：待核实款经账本记入、核实后转可用或转应付退款，金额和单号都要对得上", async () => {
    await db.as("test_worker", async (q) => {
      const s = "e2e-ledger-a3-f8";
      const a = "00000000-0000-4000-8000-0000000000a1";
      expect(await holdForReview(q, { ...m(s, a, "deposit-1"), amount: "500" })).toEqual({ applied: true });
      expect(await holdForReview(q, { ...m(s, a, "deposit-1"), amount: "500" })).toEqual({ applied: false, duplicate: true });
      expect((await readLedger(q, s))[0]).toMatchObject({ holder: a, available: "0.000000", pendingReview: "500.000000" });
      await expect(resolveReview(q, { ...m(s, a, "deposit-1"), amount: "400", outcome: "credit" })).rejects.toMatchObject({ code: "review-mismatch" });
      await expect(resolveReview(q, { ...m(s, a, "deposit-x"), amount: "500", outcome: "credit" })).rejects.toMatchObject({ code: "no-review" });
      expect(await resolveReview(q, { ...m(s, a, "deposit-1"), amount: "500", outcome: "credit" })).toEqual({ applied: true });
      expect(await resolveReview(q, { ...m(s, a, "deposit-1"), amount: "500", outcome: "credit" })).toEqual({ applied: false, duplicate: true });
      await expect(resolveReview(q, { ...m(s, a, "deposit-1"), amount: "500", outcome: "refund" })).rejects.toMatchObject({ code: "no-review" });
      expect((await readLedger(q, s))[0]).toMatchObject({ available: "500.000000", pendingReview: "0.000000" });
      await holdForReview(q, { ...m(s, a, "deposit-2"), amount: "20" });
      expect(await resolveReview(q, { ...m(s, a, "deposit-2"), amount: "20", outcome: "refund" })).toEqual({ applied: true });
      expect((await readLedger(q, s))[0]).toMatchObject({ available: "500.000000", pendingReview: "0.000000", payable: "20.000000" });
      expect(await payOut(q, { ...m(s, a, "refund-1"), amount: "20" })).toEqual({ applied: true });
      expect((await readLedger(q, s))[0]).toMatchObject({ payable: "0.000000", paidOut: "20.000000" });
    }, { commit: false });
  });
});
