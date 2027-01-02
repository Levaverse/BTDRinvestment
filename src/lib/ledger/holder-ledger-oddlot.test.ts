import Decimal from "decimal.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { credit, creditSaleProceeds, LedgerRejected, oddLotSettlement, readLedger, recordSale, reserve, settle, settleOddLot } from "./holder-ledger";

// 地基修订 8（follow 审查 r1 F9，plan 2.9"赎回""算账与付款"）：发起人按当天收盘价买下跟投人卖完整步长后剩下的零头，折成现金记进他的赎回应付。
// 要证明：两边股数合计、现金合计守恒；同一赎回重复执行只过账一次；任一边过账失败（发起人现金不够、股数对不上）整笔回滚，两边都不写；
// 卖出所得还没到账、赎回不属于这位跟投人都拒绝。
const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b2";
const move = (scope: string, holder: string, ref: string) => ({ scope, holder, ref, reason: "fixture", lockVersion: 1, producedBy: "fixture" });

describe("持有人账本：零头折现（W-33 补充，地基修订 8 F9）", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  const worker = <T,>(fn: (q: Queryable) => Promise<T>) => db.as("test_worker", fn);
  /** 发起人可用 ownerCash；A 先入金再买进 aShares 股（预留 → 结算），名下剩 aCash 现金；建一条 A 的赎回。 */
  const seed = async (scope: string, opts: { ownerCash: string; aShares: string; aCash: string; redemptionOf?: string }) =>
    worker(async (q) => {
      await credit(q, { ...move(scope, "owner", "owner-principal"), amount: opts.ownerCash });
      const cost = new Decimal(opts.aShares).times(3).toFixed(6);
      await credit(q, { ...move(scope, A, "a-principal"), amount: new Decimal(cost).plus(opts.aCash).toFixed(6) });
      await reserve(q, { ...move(scope, A, "buy-1"), amount: cost });
      await settle(q, { ...move(scope, A, "buy-1"), reserved: cost, spent: cost, sharesDelta: opts.aShares });
      const r = await q.query<{ id: string }>(
        "insert into redemptions (scope, produced_by, follower_id, trigger_kind, exec_status) values ($1, 'fixture', $2, 'self', 'selling') returning id::text as id",
        [scope, opts.redemptionOf ?? A],
      );
      return r.rows[0]!.id;
    });
  const totals = async (scope: string) => {
    const rows = await worker((q) => readLedger(q, scope));
    const cash = (h: string) => {
      const r = rows.find((x) => x.holder === h);
      return r ? (["available", "reserved", "payable", "pendingReview", "paidOut"] as const).reduce((acc, k) => acc.plus(r[k]), new Decimal(0)) : new Decimal(0);
    };
    const get = (h: string) => rows.find((x) => x.holder === h);
    return {
      shares: rows.reduce((acc, r) => acc.plus(r.shares), new Decimal(0)).toFixed(8),
      cash: (cash("owner").plus(cash(A))).toFixed(6),
      owner: { available: get("owner")?.available, shares: get("owner")?.shares },
      a: { available: get(A)?.available, payable: get(A)?.payable, shares: get(A)?.shares },
    };
  };
  const oddMoves = async (scope: string, id: string) =>
    (await worker((q) => q.query<{ holder: string; kind: string; amount: string; shares: string }>(
      "select holder, kind, amount::text as amount, shares::text as shares from holder_ledger_moves where scope = $1 and ref = $2 order by holder, kind",
      [scope, `odd-lot:${id}`],
    ))).rows;
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return "ok";
    } catch (error) {
      return error instanceof LedgerRejected ? error.code : String(error);
    }
  };

  it("0.25 股按收盘价 3.013 折现：发起人可用 −0.753250、股数 +0.25；A 股数归零、赎回应付 +0.753250；两边股数与现金合计都不变；重复执行只过账一次", async () => {
    const s = "e2e-f9-odd-lot";
    const id = await seed(s, { ownerCash: "1000", aShares: "0.25", aCash: "0" });
    const before = await totals(s);
    const input = { scope: s, follower: A, redemptionId: id, shares: "0.25", closePrice: "3.013", tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" };
    const first = await worker((q) => settleOddLot(q, input));
    expect(first).toEqual({ applied: true, settlement: { redemptionId: id, follower: A, shares: "0.25000000", closePrice: "3.013000", tradingDay: "2027-01-05", amount: "0.753250", lockVersion: 1 } });
    const after = await totals(s);
    expect(after.shares).toBe(before.shares);
    expect(after.cash).toBe(before.cash);
    expect(after.owner).toEqual({ available: "999.246750", shares: "0.25000000" });
    expect(after.a).toEqual({ available: "0.000000", payable: "0.753250", shares: "0.00000000" });
    expect(await oddMoves(s, id)).toEqual([
      { holder: A, kind: "credit", amount: "0.753250", shares: "0.00000000" },
      { holder: A, kind: "move_to_payable", amount: "0.753250", shares: "0.00000000" },
      { holder: A, kind: "settle", amount: "0.000000", shares: "-0.25000000" },
      { holder: "owner", kind: "settle", amount: "0.753250", shares: "0.25000000" },
    ]);
    // 重跑（哪怕入参换了收盘价）：返回第一次记下的明细，不再过账。
    const again = await worker((q) => settleOddLot(q, { ...input, closePrice: "9.99" }));
    expect(again).toEqual({ applied: false, duplicate: true, settlement: first.applied ? first.settlement : null });
    expect(await totals(s)).toEqual(after);
    expect(await oddMoves(s, id)).toHaveLength(4);
    expect(await worker((q) => oddLotSettlement(q, s, id))).toEqual({ status: "settled", ...(first.applied ? first.settlement : {}) });
  });

  it("折现金额向下取到 6 位：0.33333333 股 × 3.01 = 1.0033333233 → 1.003333", async () => {
    const s = "e2e-f9-odd-lot-round";
    const id = await seed(s, { ownerCash: "1000", aShares: "0.33333333", aCash: "0" });
    const r = await worker((q) => settleOddLot(q, { scope: s, follower: A, redemptionId: id, shares: "0.33333333", closePrice: "3.01", tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" }));
    expect(r).toMatchObject({ applied: true, settlement: { amount: "1.003333" } });
  });

  // 地基修订 8 返修（PR #92 r1 F2）：W-05 的收盘价是不限精度的 numeric，可以超过 6 位小数；6 位只是 USDC 入账金额的精度（plan 2.9 Q12）。
  it("收盘价超过 6 位小数照收：明细原样记收盘价，金额精确相乘后向下取到 6 位；读回一致；重跑只过账一次", async () => {
    const s = "e2e-f9-odd-lot-precise-close";
    const id = await seed(s, { ownerCash: "1000", aShares: "0.25", aCash: "0" });
    const input = { scope: s, follower: A, redemptionId: id, shares: "0.25", closePrice: "3.0123456789", tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" };
    const r = await worker((q) => settleOddLot(q, input));
    // 0.25 × 3.0123456789 = 0.753086419725 → 0.753086
    expect(r).toEqual({ applied: true, settlement: { redemptionId: id, follower: A, shares: "0.25000000", closePrice: "3.0123456789", tradingDay: "2027-01-05", amount: "0.753086", lockVersion: 1 } });
    expect((await totals(s)).a).toEqual({ available: "0.000000", payable: "0.753086", shares: "0.00000000" });
    expect(await worker((q) => oddLotSettlement(q, s, id))).toEqual({ status: "settled", ...(r.applied ? r.settlement : {}) });
    expect(await worker((q) => settleOddLot(q, input))).toEqual({ applied: false, duplicate: true, settlement: r.applied ? r.settlement : null });
    expect(await oddMoves(s, id)).toHaveLength(4);
  });

  it("精确相乘再向下取：0.5 股 × 5.999999999999999999999 = 2.9999999999999999999995 → 2.999999（按 20 位有效数字先进位会错成 3.000000）", async () => {
    const s = "e2e-f9-odd-lot-exact-floor";
    const id = await seed(s, { ownerCash: "1000", aShares: "0.5", aCash: "0" });
    const r = await worker((q) => settleOddLot(q, { scope: s, follower: A, redemptionId: id, shares: "0.5", closePrice: "5.999999999999999999999", tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" }));
    expect(r).toMatchObject({ applied: true, settlement: { amount: "2.999999", closePrice: "5.999999999999999999999" } });
  });

  it("收盘价写法不对照旧拒绝 bad-amount：0、负数、科学计数法、超过 30 位小数", async () => {
    const s = "e2e-f9-odd-lot-bad-close";
    const id = await seed(s, { ownerCash: "1000", aShares: "0.25", aCash: "0" });
    for (const closePrice of ["0", "0.000000", "-3", "3e0", "3." + "1".repeat(31)]) {
      expect(await code(worker((q) => settleOddLot(q, { scope: s, follower: A, redemptionId: id, shares: "0.25", closePrice, tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" }))), closePrice).toBe("bad-amount");
    }
    expect(await oddMoves(s, id)).toEqual([]);
  });

  it("发起人可用不够买下零头：整笔拒绝 insufficient，两边都不写（A 的股数、应付不变，没有任何 odd-lot 流水）", async () => {
    const s = "e2e-f9-odd-lot-poor-owner";
    const id = await seed(s, { ownerCash: "0.5", aShares: "0.25", aCash: "0" });
    const before = await totals(s);
    expect(await code(worker((q) => settleOddLot(q, { scope: s, follower: A, redemptionId: id, shares: "0.25", closePrice: "3.013", tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" })))).toBe("insufficient");
    expect(await totals(s)).toEqual(before);
    expect(await oddMoves(s, id)).toEqual([]);
    expect(await worker((q) => oddLotSettlement(q, s, id))).toEqual({ status: "unsettled" });
  });

  it("跟投人一边对不上（零头股数不是他名下剩下的全部股数）：整笔拒绝 odd-lot-mismatch，发起人的可用与股数都不动", async () => {
    const s = "e2e-f9-odd-lot-mismatch";
    const id = await seed(s, { ownerCash: "1000", aShares: "1.25", aCash: "0" });
    const before = await totals(s);
    expect(await code(worker((q) => settleOddLot(q, { scope: s, follower: A, redemptionId: id, shares: "0.25", closePrice: "3", tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" })))).toBe("odd-lot-mismatch");
    expect(await totals(s)).toEqual(before);
    expect(await oddMoves(s, id)).toEqual([]);
  });

  it("卖出已扣股、所得还没到账：拒绝 proceeds-pending；所得到账之后才能折现", async () => {
    const s = "e2e-f9-odd-lot-pending";
    const id = await seed(s, { ownerCash: "1000", aShares: "1.25", aCash: "0" });
    await worker((q) => recordSale(q, { scope: s, holder: A, executionId: "exec-1", shares: "1", lockVersion: 1, producedBy: "follow.redemptions" }));
    const input = { scope: s, follower: A, redemptionId: id, shares: "0.25", closePrice: "3", tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" };
    expect(await code(worker((q) => settleOddLot(q, input)))).toBe("proceeds-pending");
    expect(await oddMoves(s, id)).toEqual([]);
    await worker((q) => creditSaleProceeds(q, { scope: s, holder: A, executionId: "exec-1", amount: "2.97", lockVersion: 1, producedBy: "follow.redemptions", redemptionId: id }));
    expect(await worker((q) => settleOddLot(q, input))).toMatchObject({ applied: true, settlement: { amount: "0.750000" } });
    expect((await totals(s)).a).toEqual({ available: "0.000000", payable: "3.720000", shares: "0.00000000" });
  });

  // 地基修订 8 返修第 3 轮 F4：读回与重跑都按对手方与分录逐条核对，只数到四条不算已结算。
  describe("读回逐条核对（返修第 3 轮 F4）", () => {
    const DETAIL = "oddlot.v1 shares=0.25000000 close=3.013000 day=2027-01-05 amount=0.753250";
    type Row = { holder: string; kind: string; amount: string; shares: string; reason?: string; lockVersion?: number | null };
    const full = (f: string): Row[] => [
      { holder: "owner", kind: "settle", amount: "0.753250", shares: "0.25" },
      { holder: f, kind: "settle", amount: "0", shares: "-0.25", reason: DETAIL },
      { holder: f, kind: "credit", amount: "0.753250", shares: "0" },
      { holder: f, kind: "move_to_payable", amount: "0.753250", shares: "0" },
    ];
    /** 直接写流水（不经 settleOddLot，也不动 holder_ledger 各栏），造出"四条但不对"的账。 */
    const plant = async (scope: string, id: string, rows: Row[]) =>
      worker(async (q) => {
        for (const r of rows) {
          await q.query(
            "insert into holder_ledger_moves (scope, produced_by, holder, kind, ref, amount, shares, reason, lock_version) values ($1, 'fixture', $2, $3, $4, $5, $6, $7, $8)",
            [scope, r.holder, r.kind, `odd-lot:${id}`, r.amount, r.shares, r.reason ?? "fixture", r.lockVersion === undefined ? 1 : r.lockVersion],
          );
        }
      });
    const input = (scope: string, id: string) => ({ scope, follower: A, redemptionId: id, shares: "0.25", closePrice: "3.013", tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" });

    it("对照：照 settleOddLot 的写法手写的四条读回 settled（核对本身不误伤正确的账）", async () => {
      const s = "e2e-f4-odd-lot-planted-ok";
      const id = await seed(s, { ownerCash: "1000", aShares: "0.25", aCash: "0" });
      await plant(s, id, full(A));
      expect(await worker((q) => oddLotSettlement(q, s, id))).toEqual({
        status: "settled", redemptionId: id, follower: A, shares: "0.25000000", closePrice: "3.013000", tradingDay: "2027-01-05", amount: "0.753250", lockVersion: 1,
      });
      expect(await worker((q) => settleOddLot(q, input(s, id)))).toMatchObject({ applied: false, duplicate: true });
    });

    const broken: Array<[string, (rows: Row[]) => Row[]]> = [
      // 审查的复现：明细可解析、共四条，但缺发起人的 settle（第四条是别人的流水）。
      ["缺发起人 settle，第四条记给了另一位持有人", (rows) => [...rows.filter((r) => r.holder !== "owner"), { holder: B, kind: "credit", amount: "0.753250", shares: "0" }]],
      ["缺发起人 settle，第四条是发起人的 credit", (rows) => [...rows.filter((r) => r.holder !== "owner"), { holder: "owner", kind: "credit", amount: "0.753250", shares: "0" }]],
      ["缺跟投人的应付分录 move_to_payable，第四条是发起人的 credit", (rows) => [...rows.filter((r) => r.kind !== "move_to_payable"), { holder: "owner", kind: "credit", amount: "0.753250", shares: "0" }]],
      ["应付分录金额对不上", (rows) => rows.map((r) => (r.kind === "move_to_payable" ? { ...r, amount: "0.5" } : r))],
      ["发起人 settle 的股数对不上", (rows) => rows.map((r) => (r.holder === "owner" ? { ...r, shares: "0.2" } : r))],
      ["跟投人 settle 的股数不是 −零头", (rows) => rows.map((r) => (r.holder === A && r.kind === "settle" ? { ...r, shares: "-0.2" } : r))],
      ["明细里的金额不等于股数 × 收盘价向下取整", (rows) => rows.map((r) => (r.holder === A && r.kind === "settle" ? { ...r, reason: DETAIL.replace("amount=0.753250", "amount=0.753251") } : r))],
      ["快照版本不一致", (rows) => rows.map((r) => (r.kind === "credit" ? { ...r, lockVersion: 2 } : r))],
    ];
    for (const [name, mutate] of broken) {
      it(`${name}：读回 unreadable，重跑拒绝 review-mismatch、不补记`, async () => {
        const s = `e2e-f4-odd-lot-${broken.findIndex(([n]) => n === name)}`;
        const id = await seed(s, { ownerCash: "1000", aShares: "0.25", aCash: "0" });
        await plant(s, id, mutate(full(A)));
        expect(await oddMoves(s, id)).toHaveLength(4);
        expect(await worker((q) => oddLotSettlement(q, s, id))).toEqual({ status: "unreadable" });
        const before = await totals(s);
        expect(await code(worker((q) => settleOddLot(q, input(s, id))))).toBe("review-mismatch");
        expect(await totals(s)).toEqual(before);
        expect(await oddMoves(s, id)).toHaveLength(4);
      });
    }

    it("四条都对，但对手方不是这笔赎回的跟投人（记给了 B，赎回属于 A）：读回 unreadable，A 重跑拒绝 review-mismatch", async () => {
      const s = "e2e-f4-odd-lot-counterparty";
      const id = await seed(s, { ownerCash: "1000", aShares: "0.25", aCash: "0" });
      await plant(s, id, full(B));
      expect(await worker((q) => oddLotSettlement(q, s, id))).toEqual({ status: "unreadable" });
      expect(await code(worker((q) => settleOddLot(q, input(s, id))))).toBe("review-mismatch");
    });

    it("赎回读不到（流水齐全但没有这条赎回）：读回 unreadable", async () => {
      const s = "e2e-f4-odd-lot-no-redemption";
      const id = "00000000-0000-4000-8000-00000000dead";
      await plant(s, id, full(A));
      expect(await worker((q) => oddLotSettlement(q, s, id))).toEqual({ status: "unreadable" });
    });
  });

  it("赎回不属于这位跟投人、名下已没有股数：分别拒绝 odd-lot-mismatch、返回 zero，都不写", async () => {
    const s = "e2e-f9-odd-lot-owner-of";
    const other = await seed(s, { ownerCash: "1000", aShares: "0.25", aCash: "0", redemptionOf: B });
    expect(await code(worker((q) => settleOddLot(q, { scope: s, follower: A, redemptionId: other, shares: "0.25", closePrice: "3", tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" })))).toBe("odd-lot-mismatch");
    expect(await oddMoves(s, other)).toEqual([]);
    const z = "e2e-f9-odd-lot-zero";
    const id = await seed(z, { ownerCash: "1000", aShares: "0", aCash: "1" });
    expect(await worker((q) => settleOddLot(q, { scope: z, follower: A, redemptionId: id, shares: "0", closePrice: "3", tradingDay: "2027-01-05", lockVersion: 1, producedBy: "follow.redemptions" }))).toEqual({ applied: false, zero: true });
    expect(await oddMoves(z, id)).toEqual([]);
  });

  // 地基修订 8 返修第 4 轮 F1：没有零头不要求当天行情（follow:settlement 有股数为零、无当日行情的赎回，仍要生成付款单）。
  it("名下没有零头、当天没有行情（收盘价、交易日传 null）：返回 zero、不写；账本前提照旧核对；确有零头而没有行情拒绝 bad-amount、不写", async () => {
    const z = "e2e-f1r4-odd-lot-zero-no-quote";
    const id = await seed(z, { ownerCash: "1000", aShares: "0", aCash: "1" });
    const before = await totals(z);
    const noQuote = { scope: z, follower: A, redemptionId: id, shares: "0", closePrice: null, tradingDay: null, lockVersion: 1, producedBy: "follow.redemptions" };
    expect(await worker((q) => settleOddLot(q, noQuote))).toEqual({ applied: false, zero: true });
    // 收盘价写法不对也不影响零头为零的结果（零头为零时不看行情）。
    expect(await worker((q) => settleOddLot(q, { ...noQuote, closePrice: "", tradingDay: "" }))).toEqual({ applied: false, zero: true });
    expect(await totals(z)).toEqual(before);
    expect(await oddMoves(z, id)).toEqual([]);
    // 零头为零时记账前提照旧：赎回不属于他 odd-lot-mismatch；还有所得没到账 proceeds-pending。
    const other = await seed("e2e-f1r4-odd-lot-zero-other", { ownerCash: "1000", aShares: "0", aCash: "1", redemptionOf: B });
    expect(await code(worker((q) => settleOddLot(q, { ...noQuote, scope: "e2e-f1r4-odd-lot-zero-other", redemptionId: other })))).toBe("odd-lot-mismatch");
    const p = "e2e-f1r4-odd-lot-zero-pending";
    const pid = await seed(p, { ownerCash: "1000", aShares: "1", aCash: "0" });
    await worker((q) => recordSale(q, { scope: p, holder: A, executionId: "exec-z", shares: "1", lockVersion: 1, producedBy: "follow.redemptions" }));
    expect(await code(worker((q) => settleOddLot(q, { ...noQuote, scope: p, redemptionId: pid })))).toBe("proceeds-pending");
    // 对照：确有零头时没有行情拒绝 bad-amount，两边都不写。
    const n = "e2e-f1r4-odd-lot-nonzero-no-quote";
    const nid = await seed(n, { ownerCash: "1000", aShares: "0.25", aCash: "0" });
    const nb = await totals(n);
    for (const quote of [{ closePrice: null, tradingDay: "2027-01-05" }, { closePrice: "3", tradingDay: null }, { closePrice: null, tradingDay: null }]) {
      expect(await code(worker((q) => settleOddLot(q, { ...noQuote, scope: n, redemptionId: nid, shares: "0.25", ...quote }))), JSON.stringify(quote)).toBe("bad-amount");
    }
    expect(await totals(n)).toEqual(nb);
    expect(await oddMoves(n, nid)).toEqual([]);
  });
});
