import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createBootstrapTestDb, createTestDb, rejected, type TestDb } from "@/lib/testing/pglite";
import { CommandSchema, verifiedCommands } from "./command";
import { activeDecision, DecisionSchema } from "./decision";
import { DisclosureSchema, readComplete } from "./disclosure";
import { confirmedFacts, FactSchema } from "./fact";
import { approvedFollowers, AllocationMismatchError, beginFollowCutoff, closeLockOnFirstMet, FollowAllocationSchema, FollowClaimSchema, FollowerSchema, FollowLockSchema, holderAllocation, LockCloseRejected, lockedPrincipal, openClaims } from "./follow";
import { FillSchema, OrderIntentSchema } from "./order";
import { openPayouts, payoutHistory, PayoutSchema } from "./payout";
import { PositionMismatchError, PositionSchema, readPositions } from "./position";
import { latestReading, PriceReadingSchema } from "./price-reading";
import { pendingRedemptions, RedemptionSchema } from "./redemption";
import { samples } from "./samples";
import { latestScan, ScanReceiptSchema } from "./scan-receipt";
import { createProposal, openProposal, SellProposalSchema } from "./sell-proposal";
import { showcase, ShowcaseSchema } from "./showcase";
import { applyVariant, loadScenario } from "@/lib/debug/scenario";
import { SystemStateSchema } from "./system-state";

describe("每个契约的合成样例都合规", () => {
  it.each([
    ["disclosure", DisclosureSchema], ["priceReading", PriceReadingSchema], ["fact", FactSchema], ["decision", DecisionSchema], ["sellProposal", SellProposalSchema],
    ["command", CommandSchema], ["orderIntent", OrderIntentSchema], ["fill", FillSchema], ["position", PositionSchema], ["systemState", SystemStateSchema],
    ["scanReceipt", ScanReceiptSchema], ["follower", FollowerSchema], ["followClaim", FollowClaimSchema], ["followLock", FollowLockSchema],
    ["followAllocation", FollowAllocationSchema], ["redemption", RedemptionSchema], ["payout", PayoutSchema], ["showcase", ShowcaseSchema],
  ] as const)("%s", (name, schema) => {
    expect(schema.safeParse(samples[name]).success).toBe(true);
  });
});

describe("读取函数（真实表结构）", () => {
  let db: TestDb;
  const s = "e2e-contracts-1";
  beforeAll(async () => {
    db = await createTestDb("test");
  }, 120_000);
  afterAll(() => db.close());

  const w = <T,>(fn: Parameters<TestDb["as"]>[1]) => db.as("test_worker", fn) as Promise<T>;

  it("没读全的披露不返回", async () => {
    await w(async (q) => {
      await q.query("insert into disclosures (scope, produced_by, accession, form, complete) values ($1, 'disclosures.scan', '0000000000-27-000001', '6-K', true), ($1, 'disclosures.scan', '0000000000-27-000002', '6-K', false)", [s]);
      await q.query("insert into disclosure_documents (scope, produced_by, accession, name, complete) values ($1, 'x', '0000000000-27-000001', 'a.htm', true), ($1, 'x', '0000000000-27-000002', 'b.htm', true)", [s]);
      expect((await readComplete(q, s)).map((d) => d.accession)).toEqual(["0000000000-27-000001"]);
    });
  });

  it("行情表还没建时返回无法判断", async () => {
    // E1b 第二轮 G2-g6-01（收尾）：缺表对照放在只装引导迁移的库里。prices 的正式迁移进了 db/migrations 之后，
    // 上面全部迁移的库里就有这张表，读不到 price-readings-missing；对照的前提（没有这张表）要由测试自己保证，不靠 prices 还没交付。
    const bare = await createBootstrapTestDb("test");
    try {
      await bare.as("test_worker", async (q) => expect(await latestReading(q, s)).toEqual({ status: "unavailable", reason: "price-readings-missing" }));
    } finally {
      await bare.close();
    }
  }, 120_000);

  it("只返回确认的事实；有效的买入决策过期或规则版本不符就不返回", async () => {
    await w(async (q) => {
      await q.query("insert into facts (scope, produced_by, fact_key, value, period, accession, method, status) values ($1, 'facts.extract', 'current_ratio', '1.2', 'Q3', 'a', 'code', 'confirmed'), ($1, 'facts.extract', 'share_growth', '20', 'Q3', 'a', 'code', 'pending')", [s]);
      expect((await confirmedFacts(q, s)).map((f) => f.key)).toEqual(["current_ratio"]);
      await q.query("insert into decisions (scope, produced_by, decision_date, rule_version, results, condition_states, conclusion, tier, tranche, ratio, valid_until) values ($1, 'rules.decide', '2027-01-05', 'rules.v1', '[]', '[]', 'buy', 'scout-1', 1, 0.10, '2027-01-19')", [s]);
      expect((await activeDecision(q, s, "2027-01-19", "rules.v1"))?.tier).toBe("scout-1");
      expect(await activeDecision(q, s, "2027-01-20", "rules.v1")).toBeNull();
      expect(await activeDecision(q, s, "2027-01-10", "rules.v2")).toBeNull();
    });
  });

  it("发起人决定（2026-12-29，报告第 1 条）：有效决策按规则修订号比对，V-13 记录前后做的决策互不通用；修订号写得不一致的决策不可信", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-revision";
      const rev = "rules.v1+v13-0001899123-27-000021";
      const results = (r: string | null, n = 2) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ tier: "scout-1", key: `k${i}`, state: "met", basis: "b", ...(r ? { ruleRevision: r } : {}) })));
      const insert = (date: string, res: string) => q.query("insert into decisions (scope, produced_by, decision_date, rule_version, results, condition_states, conclusion, tier, tranche, ratio, valid_until) values ($1, 'rules.decide', $2, 'rules.v1', $3::jsonb, '[]', 'buy', 'scout-1', 1, 0.10, '2027-01-19')", [t, date, res]);
      // 旧行（没写修订号）按 rule_version 算，只对无 V-13 的修订号有效。
      await insert("2027-01-04", results(null));
      expect((await activeDecision(q, t, "2027-01-05", "rules.v1"))?.ruleRevision).toBe("rules.v1");
      expect(await activeDecision(q, t, "2027-01-05", rev)).toBeNull();
      // 有 V-13 记录时写出的决策：只对同一修订号有效；读回的 ruleRevision 就是写进 results 的那个。
      await insert("2027-01-05", results(rev));
      expect((await activeDecision(q, t, "2027-01-06", rev))?.decisionDate).toBe("2027-01-05");
      expect((await activeDecision(q, t, "2027-01-06", rev))?.results.every((x) => x.ruleRevision === rev)).toBe(true);
      expect((await activeDecision(q, t, "2027-01-06", "rules.v1"))?.decisionDate).toBe("2027-01-04");
      expect(await activeDecision(q, t, "2027-01-06", "rules.v1+v13-0001899123-27-000099")).toBeNull();
      // 同一条决策里修订号不一致、或只有一部分写了：读的时候抛错，不当作有效。
      await insert("2027-01-06", JSON.stringify([...JSON.parse(results(rev, 1)), ...JSON.parse(results("rules.v1+v13-x", 1))]));
      await expect(activeDecision(q, t, "2027-01-07", rev)).rejects.toThrow("不一致");
      await q.query("delete from decisions where scope = $1 and decision_date = '2027-01-06'", [t]);
      await insert("2027-01-06", JSON.stringify([...JSON.parse(results(rev, 1)), ...JSON.parse(results(null, 1))]));
      await expect(activeDecision(q, t, "2027-01-07", rev)).rejects.toThrow("没写规则修订号");
      await q.query("delete from decisions where scope = $1 and decision_date = '2027-01-06'", [t]);
      await insert("2027-01-06", results("rules.v2+v13-x"));
      await expect(activeDecision(q, t, "2027-01-07", rev)).rejects.toThrow("对不上");
    });
  });

  it("持仓从成交算；成交找不到订单时抛错；卖出建议股数超过持仓就拒绝、不写入", async () => {
    await w(async (q) => {
      const o = (await q.query<{ id: string }>("insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status) values ($1, 'trading.buy', 'scout-1', 1, 'scout-1-1-aaaaaaaaaaaaaaaaaaaaaaaaaa', 'BUY', 'buy', 3.06, 32, 'filled') returning id", [s])).rows[0]?.id;
      await q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'trading.buy', 'exec_1', $2, 'x', 32, 3.05, '2027-01-06T15:02:00Z')", [s, o]);
      const positions = await readPositions(q, s);
      expect(positions).toEqual([expect.objectContaining({ tier: "scout-1", shares: "32", cost: "97.60" })]);
      // 第七轮审查 F1 改正：原来用主动卖出、未确认（open）来测超过持仓——主动卖出不再写 open（会先被拒为 not-confirmed），
      // 超过持仓改用规则建议来测，并断言拒绝码确是 exceeds-position（原来只断言"被拒"）。时钟显式传，不随真实时间过期。
      const T0 = new Date("2027-01-06T16:00:00Z");
      await expect(createProposal(q, { scope: s, producedBy: "rules.sell", source: "rules", tier: "scout-1", shares: "33", reason: "R4", reasonKey: "R4:over", priceFloor: "2.94", validUntil: "2027-01-07T21:00:00Z" }, T0)).rejects.toMatchObject({ code: "exceeds-position" });
      const p = await createProposal(q, { scope: s, producedBy: "rules.sell", source: "rules", tier: "scout-1", shares: "32", reason: "R4", reasonKey: "R4:x", priceFloor: "2.94", validUntil: "2027-01-07T21:00:00Z" }, T0);
      await expect(createProposal(q, { scope: s, producedBy: "rules.sell", source: "rules", tier: "scout-1", shares: "32", reason: "R4", reasonKey: "R4:x", priceFloor: "2.94", validUntil: "2027-01-07T21:00:00Z" }, T0)).rejects.toMatchObject({ code: "duplicate-reason" });
      expect(await openProposal(q, s, p.id, new Date("2027-01-08T00:00:00Z"))).toMatchObject({ status: "invalid" });
      expect(await openProposal(q, s, p.id, new Date("2027-01-07T00:00:00Z"))).toMatchObject({ status: "open" });
      await q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'x', 'exec_orphan', gen_random_uuid(), 'x', 1, 3, now())", [s]);
      await expect(readPositions(q, s)).rejects.toBeInstanceOf(PositionMismatchError);
    });
  });

  it("赎回卖出按那位跟投人本人各档的股数扣；follow-passive 已清仓变体的整仓卖出能读回 0 股（审查返修 R2-F13，地基返修 a3：F12）", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-redeem";
      const order = async (key: string, side: string, purpose: string, qty: number) =>
        (await q.query<{ id: string }>(
          "insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status) values ($1, 'trading.buy', $2, 1, $3, $4, $5, 3, $6, 'filled') returning id",
          [t, key, `${key}-1-${"b".repeat(36 - key.length - 3)}`, side, purpose, qty],
        )).rows[0]?.id;
      const fill = async (id: string | undefined, exec: string, qty: number, at: string) =>
        q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'trading.buy', $2, $3, 'x', $4, 3, $5)", [t, exec, id, qty, at]);
      const alloc = (exec: string, rows: Array<[string, number]>) =>
        Promise.all(rows.map(([holder, shares]) => q.query("insert into follow_allocations (scope, produced_by, fill_id, holder, shares, amount, fee, lock_version) values ($1, 'trading.buy', $2, $3, $4, $5, 0, 1)", [t, exec, holder, shares, Math.abs(shares) * 3])));
      await fill(await order("scout-1", "BUY", "buy", 99), "e1", 99, "2027-01-06T15:00:00Z");
      await alloc("e1", [["owner", 66], ["A", 33]]);
      await fill(await order("scout-2", "BUY", "buy", 51), "e2", 51, "2027-02-06T15:00:00Z");
      await alloc("e2", [["owner", 34], ["A", 17]]);
      await fill(await order("redeem-a", "SELL", "redeem-sell", 50), "e3", 50, "2027-03-06T15:00:00Z");
      await alloc("e3", [["A", -50]]);
      // A 名下 scout-1 33 股、scout-2 17 股，卖 50 股就扣这两档各自的 33 与 17。
      expect((await readPositions(q, t)).map((p) => [p.tier, p.shares])).toEqual([["scout-1", "66"], ["scout-2", "34"]]);
      await fill(await order("redeem-b", "SELL", "redeem-sell", 101), "e4", 101, "2027-03-07T15:00:00Z");
      await alloc("e4", [["B", -101]]);
      await expect(readPositions(q, t)).rejects.toBeInstanceOf(PositionMismatchError);
    });
    const scenario = loadScenario("follow-passive");
    const cleared = applyVariant(scenario, "cleared").seed;
    const rows = [0, 1].map((i) => {
      const s = i === 0 ? scenario.seed : (scenario.variants.cleared?.seed ?? {});
      return { ...(s.order_intents?.[0] ?? {}), ...(s.fills?.[0] ?? {}) };
    });
    expect(cleared.fills).toHaveLength(2);
    const fake = { query: async () => ({ rows, rowCount: rows.length }) } as unknown as Parameters<typeof readPositions>[0];
    expect((await readPositions(fake, "e2e-contracts-passive")).map((p) => [p.tier, p.shares])).toEqual([["scout-1", "0"]]);
  });

  it("卖出按平均成本减剩余成本；买入条件只收这一档自己的（第三次审查 F5、F6）", async () => {
    const fake = (rows: Array<Record<string, unknown>>, allocs: Array<Record<string, unknown>> = []) =>
      ({ query: async (sql: string) => (sql.includes("from follow_allocations") ? { rows: allocs, rowCount: allocs.length } : { rows, rowCount: rows.length }) }) as unknown as Parameters<typeof readPositions>[0];
    const buy = { intent_key: "scout-1", purpose: "buy", side: "BUY", quantity: "100", price: "3", filled_at: "2027-01-04T15:00:00Z", execution_id: "b1" };
    const pool = [{ fill_id: "b1", holder: "owner", shares: "50" }, { fill_id: "b1", holder: "A", shares: "50" }, { fill_id: "r1", holder: "A", shares: "-50" }];
    expect((await readPositions(fake([buy, { ...buy, execution_id: "r1", intent_key: "redeem-a", purpose: "redeem-sell", side: "SELL", quantity: "50" }], pool), "e2e-position"))[0]).toMatchObject({ shares: "50", cost: "150.00" });
    expect((await readPositions(fake([buy, { ...buy, execution_id: "s1", intent_key: "scout-1-sell", purpose: "sell", side: "SELL", quantity: "25" }]), "e2e-position"))[0]).toMatchObject({ shares: "75", cost: "225.00" });
    const confirm = { ...buy, intent_key: "confirm", quantity: "1", results: [{ tier: "confirm", key: "rent", state: "met" }, { tier: "upgrade", key: "extra", state: "met" }, { tier: "confirm", key: "gap", state: "unmet" }] };
    expect((await readPositions(fake([confirm]), "e2e-position"))[0]?.conditionsAtBuy).toEqual(["rent"]);
    const scout2 = { ...buy, intent_key: "scout-2", results: [{ tier: "scout-1", key: "phase1", state: "met" }, { tier: "confirm", key: "rent", state: "met" }] };
    expect((await readPositions(fake([scout2]), "e2e-position"))[0]?.conditionsAtBuy).toEqual(["phase1"]);
  });

  it("地基返修 a3 F12：赎回只卖本人的份额——A 只在确认仓有 1 股时，只扣确认仓", async () => {
    const rowsOf = (rows: Array<Record<string, unknown>>, allocs: Array<Record<string, unknown>>) =>
      ({ query: async (sql: string) => ({ rows: sql.includes("from follow_allocations") ? allocs : rows }) }) as unknown as Parameters<typeof readPositions>[0];
    const b = { intent_key: "scout-1", purpose: "buy", side: "BUY", filled_at: "2027-01-04T15:00:00Z", quantity: "1", price: "3" };
    const rows = [1, 2, 3].map((i) => ({ ...b, execution_id: "b" + i }))
      .concat({ ...b, intent_key: "confirm", quantity: "2", price: "5", execution_id: "b4", filled_at: "2027-02-04T15:00:00Z" })
      .concat({ ...b, intent_key: "redeem-a", purpose: "redeem-sell", side: "SELL", execution_id: "s", filled_at: "2027-03-04T15:00:00Z" });
    // 发起人 2/3、A 1/3：先锋仓三笔各 1 股按最大余数都归发起人；确认仓 2 股两人各 1 股。
    const allocs = [
      ...[1, 2, 3].map((i) => ({ fill_id: "b" + i, holder: "owner", shares: "1" })),
      { fill_id: "b4", holder: "owner", shares: "1" }, { fill_id: "b4", holder: "A", shares: "1" },
      { fill_id: "s", holder: "A", shares: "-1" },
    ];
    const p = await readPositions(rowsOf(rows, allocs), "e2e-position");
    expect(p.map((x) => [x.tier, x.shares, x.cost])).toEqual([["scout-1", "3", "9.00"], ["confirm", "1", "5.00"]]);
    // 赎回成交没有分摊、或卖的超过他本人的股数，都抛错。
    await expect(readPositions(rowsOf(rows, allocs.slice(0, -1)), "e2e-position")).rejects.toBeInstanceOf(PositionMismatchError);
    const over = rows.map((r) => (r.execution_id === "s" ? { ...r, quantity: "2" } : r));
    await expect(readPositions(rowsOf(over, [...allocs.slice(0, -1), { fill_id: "s", holder: "A", shares: "-2" }]), "e2e-position")).rejects.toBeInstanceOf(PositionMismatchError);
  });

  it("地基返修 a3 F13、F14：分两日成交时记下最后一次买入日；日期按美东交易日，不按进程时区", async () => {
    const fake = (rows: Array<Record<string, unknown>>) => ({ query: async () => ({ rows }) }) as unknown as Parameters<typeof readPositions>[0];
    const b = { intent_key: "scout-1", purpose: "buy", side: "BUY", quantity: "1", price: "3", execution_id: "b1", filled_at: "2027-01-04T15:00:00Z" };
    const [p] = await readPositions(fake([b, { ...b, execution_id: "b2", filled_at: "2027-01-06T15:00:00Z" }]), "e2e-position");
    expect(p).toMatchObject({ boughtOn: "2027-01-04", lastBoughtOn: "2027-01-06" });
    // 2027-01-06T03:30Z 是美东 1 月 5 日 22:30。
    const [late] = await readPositions(fake([{ ...b, filled_at: "2027-01-06T03:30:00Z" }]), "e2e-position");
    expect(late).toMatchObject({ boughtOn: "2027-01-05", lastBoughtOn: "2027-01-05" });
    const tz = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      const [tokyo] = await readPositions(fake([{ ...b, filled_at: new Date("2027-01-05T15:00:00Z") }]), "e2e-position");
      expect(tokyo?.boughtOn).toBe("2027-01-05");
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });

  it("只返回已核验、没执行、没过期的指令；扫描记录过期或不完整时不可用", async () => {
    await w(async (q) => {
      // 地基返修 a3 F16：卖出确认必须带有效期，原来这里的"已核验、没写有效期的 sell"改成不需要有效期的 pause。
      await q.query("insert into commands (scope, produced_by, kind, verify_status, payload) values ($1, 'f', 'pause', 'verified', '{}'), ($1, 'f', 'sell', 'pending', '{}'), ($1, 'f', 'sell', 'verified', '{\"expiresAt\":\"2027-01-01T00:00:00Z\"}')", [s]);
      expect(await verifiedCommands(q, s, new Date("2027-01-05T00:00:00Z"))).toHaveLength(1);
      // 第二次审查 F9：有效期写成数字、空值、读不出的字符串，都不当作"不限期"。
      await q.query("insert into commands (scope, produced_by, kind, verify_status, payload) values ($1, 'f', 'sell', 'verified', '{\"expiresAt\":0}'), ($1, 'f', 'sell', 'verified', '{\"expiresAt\":null}'), ($1, 'f', 'sell', 'verified', '{\"expiresAt\":\"later\"}'), ($1, 'f', 'sell', 'verified', '{\"expiresAt\":\"2027-02-01T00:00:00Z\"}')", [s]);
      expect(await verifiedCommands(q, s, new Date("2027-01-05T00:00:00Z"))).toHaveLength(2);
      await q.query("insert into scan_receipts (scope, produced_by, scanned_at, complete, all_judged) values ($1, 'disclosures.scan', '2027-01-06T14:45:00Z', true, true)", [s]);
      expect(await latestScan(q, s, new Date("2027-01-06T15:00:00Z"))).toMatchObject({ complete: true });
      expect(await latestScan(q, s, new Date("2027-01-06T15:16:00Z"))).toEqual({ status: "unavailable", reason: "scan-stale" });
      // 审查返修 R1-F7/R2-F12：扫描时间晚于现在的不算有效凭证。
      expect(await latestScan(q, s, new Date("2027-01-06T14:44:59Z"))).toEqual({ status: "unavailable", reason: "scan-future" });
      expect(await latestScan(q, s, new Date("2027-01-06T14:45:00Z"))).toMatchObject({ complete: true });
    });
  });

  it("地基返修 a3 F16：卖出确认缺有效期、或有效期不是完整的 ISO 时刻，都不返回", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-a3-cmd";
      await q.query(
        "insert into commands (scope, produced_by, kind, verify_status, payload) values ($1, 'f', 'sell', 'verified', '{}'), ($1, 'f', 'manual-sell', 'verified', '{}'), ($1, 'f', 'sell', 'verified', '{\"expiresAt\":\"2099\"}'), ($1, 'f', 'sell', 'verified', '{\"expiresAt\":\"2027-02-30T21:00:00Z\"}'), ($1, 'f', 'sell', 'verified', '{\"expiresAt\":\"2027-01-02T21:00:00Z\"}'), ($1, 'f', 'pause', 'verified', '{\"expiresAt\":\"2099\"}')",
        [t],
      );
      const out = await verifiedCommands(q, t, new Date("2027-01-02T00:00:00Z"));
      expect(out.map((c) => [c.kind, c.payload.expiresAt ?? null])).toEqual([["sell", "2027-01-02T21:00:00Z"]]);
      expect(await verifiedCommands(q, t, new Date("2027-01-02T00:00:00Z"), ["sell"])).toHaveLength(1);
    });
  });

  it("地基返修 a3 F15：买入决策所属的那一轮已作废、过期或买完，就不再返回", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-a3-round";
      const id = (await q.query<{ id: string }>("insert into decisions (scope, produced_by, decision_date, rule_version, results, condition_states, conclusion, tier, valid_until) values ($1, 'rules.decide', '2027-01-04', 'rules.v1', '[]', '[]', 'buy', 'scout-1', '2027-01-19') returning id", [t])).rows[0]?.id;
      await q.query("insert into buy_rounds (scope, produced_by, tier, opened_on, expires_on, status, decision_id) values ($1, 'rules.decide', 'scout-1', '2027-01-04', '2027-01-19', 'open', $2)", [t, id]);
      expect((await activeDecision(q, t, "2027-01-05", "rules.v1"))?.id).toBe(id);
      for (const status of ["void", "expired", "filled"]) {
        await q.query("update buy_rounds set status = $2 where scope = $1", [t, status]);
        expect(await activeDecision(q, t, "2027-01-05", "rules.v1"), status).toBeNull();
      }
    });
  });

  it("地基返修收尾（plan 2.9 第 2 项，a5 F24、a6 F20）：先锋仓第一笔的买入决策在同一事务里截止跟投，截止时间是决策的写入时间；可以重跑；别的决策、别的状态不动", async () => {
    const t = "e2e-contracts-close";
    const decide = (q: Parameters<Parameters<TestDb["as"]>[1]>[0], tier: string, tranche: number, conclusion = "buy", at = "2027-02-02T01:30:00Z", date = "2027-02-01") =>
      q.query<{ id: string }>("insert into decisions (scope, produced_by, decision_date, rule_version, results, condition_states, conclusion, tier, tranche, ratio, valid_until, created_at) values ($1, 'rules.decide', $6, 'rules.v1', '[]', '[]', $4, $2, $3, 0.10, '2027-02-15', $5) returning id", [t, tier, tranche, conclusion, at, date]).then((r) => r.rows[0]?.id as string);
    await w(async (q) => {
      expect(await closeLockOnFirstMet(q, t, await decide(q, "scout-1", 1, "buy", "2027-01-30T01:30:00Z", "2027-01-29"), "rules.decide")).toEqual({ closed: false, reason: "no-current-lock" });
      await q.query("insert into follow_locks (scope, produced_by, version, state) values ($1, 'follow.lock', 1, 'open')", [t]);
      // 不是先锋仓第一笔的买入：拒绝，锁不动。
      await expect(closeLockOnFirstMet(q, t, await decide(q, "scout-1", 2, "buy", "2027-01-31T01:30:00Z", "2027-01-30"), "rules.decide")).rejects.toMatchObject({ code: "not-first-scout-buy" });
      await expect(closeLockOnFirstMet(q, t, await decide(q, "scout-1", 1, "no-buy", "2027-02-01T01:30:00Z", "2027-01-31"), "rules.decide")).rejects.toBeInstanceOf(LockCloseRejected);
      await expect(closeLockOnFirstMet(q, t, "00000000-0000-4000-8000-000000000000", "rules.decide")).rejects.toMatchObject({ code: "decision-not-found" });
      expect((await q.query("select state from follow_locks where scope = $1", [t])).rows).toEqual([{ state: "open" }]);
      // 地基修订 8 返修 F5：决策写在取门禁锁之前（没调 beginFollowCutoff）不能截止；截止时间和决策写入时间不是同一刻也不能。锁都不动。
      const early = await decide(q, "scout-1", 1, "buy", "2027-01-29T01:30:00Z", "2027-01-28");
      await expect(closeLockOnFirstMet(q, t, early, "rules.decide")).rejects.toMatchObject({ code: "cutoff-not-held" });
      // 返修第 2 轮 F6：这个运行记了场景时钟（登记时间取场景时钟），截止也取传入的任务时钟（场景里的假时钟）。
      await q.query("insert into e2e_runs (scope, produced_by, refs) values ($1, 'foundation.debug', $2::jsonb)", [t, JSON.stringify({ "~clock": "2027-02-02T01:31:00Z" })]);
      const cut = await beginFollowCutoff(q, t, () => new Date("2027-02-02T01:30:00Z"));
      expect(cut).toEqual({ scope: t, at: new Date("2027-02-02T01:30:00Z") });
      await expect(closeLockOnFirstMet(q, t, early, "rules.decide")).rejects.toMatchObject({ code: "cutoff-not-held" });
      expect((await q.query("select state from follow_locks where scope = $1", [t])).rows).toEqual([{ state: "open" }]);
      const first = await decide(q, "scout-1", 1, "buy", cut.at.toISOString());
      expect(await closeLockOnFirstMet(q, t, first, "rules.decide")).toEqual({ closed: true, closedAt: "2027-02-02T01:30:00.000Z", decisionId: first });
      const row = (await q.query<Record<string, unknown>>("select version, is_current, state, decision_id, closed_at, produced_by from follow_locks where scope = $1", [t])).rows;
      expect(row).toHaveLength(1);
      expect(row[0]).toMatchObject({ version: 1, is_current: true, state: "closed", decision_id: first, produced_by: "rules.decide" });
      expect(new Date(String(row[0]?.closed_at)).toISOString()).toBe("2027-02-02T01:30:00.000Z");
      expect(await lockedPrincipal(q, t)).toEqual({ kind: "not-tradeable", reason: "lock-closed" });
      // 重跑同一条决策：照样已截止，不改截止时间；换一条决策：不动。
      expect(await closeLockOnFirstMet(q, t, first, "rules.decide")).toEqual({ closed: true, closedAt: "2027-02-02T01:30:00.000Z", decisionId: first });
      const later = await decide(q, "scout-1", 1, "buy", "2027-02-03T01:30:00Z", "2027-02-02");
      expect(await closeLockOnFirstMet(q, t, later, "rules.decide")).toEqual({ closed: false, reason: "already-closed" });
      await q.query("update follow_locks set state = 'frozen' where scope = $1", [t]);
      expect(await closeLockOnFirstMet(q, t, later, "rules.decide")).toEqual({ closed: false, reason: "not-open" });
      expect((await q.query("select decision_id from follow_locks where scope = $1", [t])).rows).toEqual([{ decision_id: first }]);
    });
  });

  // 地基修订 8 返修第 2 轮 F6：登记时间与截止用同一个时钟来源。没有场景时钟（live，或 e2e- 还没跑过场景）时登记按数据库 now() 写，
  // 截止也取数据库时间（拿到门禁锁之后的 clock_timestamp()，向上取到毫秒），不调任务进程的时钟：进程时钟落后于数据库时，先提交的登记仍早于截止。
  it("返修第 2 轮 F6：没有场景时钟时截止取数据库时间、不调任务时钟；任务时钟落后一小时，先提交的登记 registered_at 仍早于 closed_at", async () => {
    const t = "e2e-contracts-cutoff-db-clock";
    const follower = "00000000-0000-4000-8000-0000000f6001";
    await w(async (q) => {
      await q.query("insert into follow_locks (scope, produced_by, version, state) values ($1, 'follow.lock', 1, 'open')", [t]);
      await q.query("insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status) values ($1, 'follow.web', $2, 8453, 500, '0x00000000000000000000000000000000000000c3', 'searching')", [t, follower]);
    });
    let called = false;
    const lagging = () => {
      called = true;
      return new Date(Date.now() - 3_600_000);
    };
    type Out = { cut: Awaited<ReturnType<typeof beginFollowCutoff>>; closed: Awaited<ReturnType<typeof closeLockOnFirstMet>> };
    const out = await w<Out>(async (q) => {
      const cut = await beginFollowCutoff(q, t, lagging);
      const d = (await q.query<{ id: string }>(
        "insert into decisions (scope, produced_by, decision_date, rule_version, results, condition_states, conclusion, tier, tranche, ratio, valid_until, created_at) values ($1, 'rules.decide', '2027-02-01', 'rules.v1', '[]', '[]', 'buy', 'scout-1', 1, 0.10, '2027-02-15', $2) returning id",
        [t, cut.at.toISOString()],
      )).rows[0];
      const closed = await closeLockOnFirstMet(q, t, String(d?.id), "rules.decide");
      return { cut, closed };
    });
    expect(called, "没有场景时钟时不该调任务时钟").toBe(false);
    expect(out.closed).toMatchObject({ closed: true, closedAt: out.cut.at.toISOString() });
    const times = await w(async (q) => (await q.query<{ before: boolean; same: boolean; recent: boolean }>(
      `select c.registered_at < l.closed_at as before, l.closed_at = d.created_at as same, l.closed_at > now() - interval '1 minute' as recent
         from follow_claims c, follow_locks l join decisions d on d.id = l.decision_id where c.scope = $1 and l.scope = $1 and l.is_current`,
      [t],
    )).rows[0]);
    expect(times).toEqual({ before: true, same: true, recent: true });
  });

  it("锁定本金：从来没有跟投人时只有发起人本金；已截止不可下单；已冻结返回快照", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-lock";
      expect(await lockedPrincipal(q, t)).toEqual({ kind: "owner-only", ownerPrincipal: "1000.00" });
      await q.query("insert into followers (scope, produced_by, privy_user_id, signer_address, email, approved_at, status) values ($1, 'follow.approve', 'did:privy:aaaaaaaaaaaaaaaaaaaaaaaaa', '0x00000000000000000000000000000000000000f1', 'a@example.com', now(), 'approved')", [t]);
      expect(await lockedPrincipal(q, t)).toEqual({ kind: "not-tradeable", reason: "no-snapshot" });
      await q.query("insert into follow_locks (scope, produced_by, version, state) values ($1, 'follow.lock', 1, 'closed')", [t]);
      expect(await lockedPrincipal(q, t)).toEqual({ kind: "not-tradeable", reason: "lock-closed" });
      await q.query("update follow_locks set state = 'frozen', owner_principal = 1000, total_principal = 1500, shares = $2::jsonb where scope = $1", [t, JSON.stringify(samples.followLock.shares)]);
      expect(await lockedPrincipal(q, t)).toMatchObject({ kind: "frozen", lock: { totalPrincipal: "1500.000000" } });
      // 审查返修 R1-F3：已结束不当作已冻结；快照缺持有人份额、合计对不上、没有发起人一行都算读不到。
      await q.query("update follow_locks set state = 'ended' where scope = $1", [t]);
      expect(await lockedPrincipal(q, t)).toEqual({ kind: "not-tradeable", reason: "lock-ended" });
      const [owner, a] = samples.followLock.shares;
      for (const shares of [[], [owner], [a], [owner, { ...a, principal: "400.000000", numerator: "400.000000" }], [owner, { ...a, denominator: "1000.000000" }], [owner, a, a]]) {
        await q.query("update follow_locks set state = 'frozen', shares = $2::jsonb where scope = $1", [t, JSON.stringify(shares)]);
        expect(await lockedPrincipal(q, t), JSON.stringify(shares)).toEqual({ kind: "not-tradeable", reason: "snapshot-unreadable" });
      }
      await q.query("update follow_locks set shares = $2::jsonb, owner_principal = 900 where scope = $1", [t, JSON.stringify(samples.followLock.shares)]);
      expect(await lockedPrincipal(q, t)).toEqual({ kind: "not-tradeable", reason: "snapshot-unreadable" });
      await q.query("update follow_locks set owner_principal = 1000 where scope = $1", [t]);
      expect(await lockedPrincipal(q, t)).toMatchObject({ kind: "frozen" });
      expect(await approvedFollowers(q, t)).toHaveLength(1);
      expect(await openClaims(q, t)).toEqual([]);
    });
  });

  it("分摊合计和成交对不上时抛错", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-alloc";
      const order = async (key: string, lockVersion: number | null, fee: string | null) =>
        (await q.query<{ id: string }>(
          "insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status, fee, lock_version) values ($1, 'trading.buy', $2, 1, $3, 'BUY', 'buy', 3.06, 99, 'filled', $4, $5) returning id",
          [t, key, `${key}-1-${"a".repeat(36 - key.length - 3)}`, fee, lockVersion],
        )).rows[0]?.id;
      const fill = (id: string | undefined, exec: string) =>
        q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'trading.buy', $2, $3, 'x', 99, 3, now())", [t, exec, id]);
      const alloc = (exec: string, rows: Array<[string, number, number, number]>) =>
        Promise.all(rows.map(([holder, shares, amount, fee]) => q.query("insert into follow_allocations (scope, produced_by, fill_id, holder, shares, amount, fee, lock_version) values ($1, 'trading.buy', $2, $3, $4, $5, $6, 1)", [t, exec, holder, shares, amount, fee])));
      await fill(await order("scout-1", 1, "0.50"), "exec_9");
      await alloc("exec_9", [["owner", 66, 198, 0.33], ["A", 33, 99, 0.17]]);
      expect(await holderAllocation(q, t, "exec_9")).toHaveLength(2);
      await q.query("update follow_allocations set shares = 32 where scope = $1 and holder = 'A'", [t]);
      await expect(holderAllocation(q, t, "exec_9")).rejects.toBeInstanceOf(AllocationMismatchError);
      // 审查返修 R1-F4：成交用了快照却一行分摊都没有、手续费合计对不上、金额合计对不上，都要抛错。
      await fill(await order("scout-2", 1, "0.50"), "exec_none");
      await expect(holderAllocation(q, t, "exec_none")).rejects.toBeInstanceOf(AllocationMismatchError);
      await fill(await order("confirm", 1, "0.50"), "exec_fee");
      await alloc("exec_fee", [["owner", 66, 198, 0], ["A", 33, 99, 0]]);
      await expect(holderAllocation(q, t, "exec_fee")).rejects.toThrow(/手续费/);
      await fill(await order("upgrade", 1, "0.50"), "exec_amount");
      await alloc("exec_amount", [["owner", 66, 198, 0.33], ["A", 33, 98, 0.17]]);
      await expect(holderAllocation(q, t, "exec_amount")).rejects.toThrow(/金额/);
      // 只有发起人本金的订单（没有快照版本）不写分摊。
      await fill(await order("scout-1-x", null, "0.50"), "exec_owner");
      expect(await holderAllocation(q, t, "exec_owner")).toEqual([]);
      await q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'x', 'exec_orphan', gen_random_uuid(), 'x', 1, 3, now())", [t]);
      await expect(holderAllocation(q, t, "exec_orphan")).rejects.toBeInstanceOf(AllocationMismatchError);
    });
  });

  it("地基返修 a3 F9、F10：每位持有人的金额要等于自己的股数 × 成交价；订单到终态后有成交没分摊就抛错", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-a3-alloc";
      const order = async (key: string, status: string, fee: string | null) =>
        (await q.query<{ id: string }>(
          "insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status, fee, lock_version) values ($1, 'trading.buy', $2, 1, $3, 'BUY', 'buy', 3.06, 2, $4, $5, 1) returning id",
          [t, key, `${key}-1-${"c".repeat(36 - key.length - 3)}`, status, fee],
        )).rows[0]?.id;
      const fill = (id: string | undefined, exec: string, qty: number) =>
        q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'trading.buy', $2, $3, 'x', $4, 3, now())", [t, exec, id, qty]);
      const alloc = (exec: string, rows: Array<[string, number, number, number]>) =>
        Promise.all(rows.map(([holder, shares, amount, fee]) => q.query("insert into follow_allocations (scope, produced_by, fill_id, holder, shares, amount, fee, lock_version) values ($1, 'trading.buy', $2, $3, $4, $5, $6, 1)", [t, exec, holder, shares, amount, fee])));
      // F9：两人各 1 股、每股 3：分成 2 和 4 合计仍是 6，但每人都对不上。
      await fill(await order("scout-1", "filled", null), "f9", 2);
      await alloc("f9", [["owner", 1, 2, 0], ["A", 1, 4, 0]]);
      await expect(holderAllocation(q, t, "f9")).rejects.toThrow(/金额/);
      // F10：已到终态、手续费 0.50；两笔成交只有一笔写了分摊（分到的手续费为 0）。
      const o = await order("scout-2", "filled", "0.50");
      await fill(o, "f10-a", 1);
      await fill(o, "f10-b", 1);
      await alloc("f10-a", [["owner", 1, 3, 0]]);
      await expect(holderAllocation(q, t, "f10-a")).rejects.toThrow(/没有分摊/);
      // 订单还没到终态（还在成交中）时，后一笔没分摊不算错。
      const open = await order("confirm", "accepted", null);
      await fill(open, "f10-c", 1);
      await fill(open, "f10-d", 1);
      await alloc("f10-c", [["owner", 1, 3, 0]]);
      expect(await holderAllocation(q, t, "f10-c")).toHaveLength(1);
      // 两笔都分摊完、手续费合计等于订单手续费时正常返回。
      await alloc("f10-b", [["owner", 1, 3, 0.5]]);
      expect(await holderAllocation(q, t, "f10-a")).toHaveLength(1);
    });
  });

  it("地基返修 a3 F11：只有发起人时本金按原值算，不提前取到分", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-a3-owner";
      await q.query("insert into trial_runs (scope, produced_by, status, loss_usdc) values ($1, 'trading.trial', 'passed', 0.000001)", [t]);
      expect(await lockedPrincipal(q, t)).toEqual({ kind: "owner-only", ownerPrincipal: "999.999999" });
      await q.query("update trial_runs set loss_usdc = 1.2 where scope = $1", [t]);
      expect(await lockedPrincipal(q, t)).toEqual({ kind: "owner-only", ownerPrincipal: "998.80" });
    });
  });

  it("赎回只返回已核验的；付款单待付列表不含已付和作废，历史含全部版本", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-pay";
      const f = "00000000-0000-4000-8000-00000000000a";
      await q.query("insert into redemptions (scope, produced_by, follower_id, trigger_kind, verify_status) values ($1, 'follow.redeem', $2, 'self', 'pending')", [t, f]);
      expect(await pendingRedemptions(q, t)).toHaveLength(0);
      await q.query("update redemptions set verify_status = 'verified' where scope = $1", [t]);
      expect(await pendingRedemptions(q, t)).toHaveLength(1);
      const addr = "0x00000000000000000000000000000000000000c3";
      const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
      await q.query("insert into payouts (scope, produced_by, version, payout_address, chain_id, usdc_contract, amount, status, redemption_id) values ($1, 'follow.payout', 1, $2, 8453, $3, 619, 'void', $4), ($1, 'follow.payout', 2, $2, 8453, $3, 619, 'pending', $4)", [t, addr, usdc, f]);
      expect((await openPayouts(q, t)).map((p) => p.version)).toEqual([2]);
      expect((await payoutHistory(q, t)).map((p) => p.version)).toEqual([1, 2]);
    });
  });

  it("第六轮审查 F1：金额不符的付款单读回时带原因；少付带交易编号，地址不对、早于付款单的不带（计划 4.8）", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-r6-mismatch";
      const addr = "0x00000000000000000000000000000000000000c3";
      const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
      const ins = "insert into payouts (scope, produced_by, version, payout_address, chain_id, usdc_contract, amount, status, mismatch_reason, tx_hash, redemption_id) values ($1, 'follow.payout', 1, $2, 8453, $3, 619, 'mismatch', $4, $5, $6)";
      await q.query(ins, [t, addr, usdc, "short", "0x" + "f2".repeat(32), "00000000-0000-4000-8000-0000000000b1"]);
      await q.query(ins, [t, addr, usdc, "wrong-address", null, "00000000-0000-4000-8000-0000000000b2"]);
      await q.query(ins, [t, addr, usdc, "before-sheet", null, "00000000-0000-4000-8000-0000000000b3"]);
      for (const read of [openPayouts, payoutHistory]) {
        const got = (await read(q, t)).map((p) => [p.status, p.mismatchReason, p.txHash]).sort();
        expect(got).toEqual([["mismatch", "before-sheet", null], ["mismatch", "short", "0x" + "f2".repeat(32)], ["mismatch", "wrong-address", null]]);
      }
    });
    // 契约本身也拦：金额不符不带原因、别的状态带原因、不核销的带交易编号，都不合契约。
    const ok = samples.payout;
    expect(PayoutSchema.safeParse({ ...ok, status: "mismatch", mismatchReason: "short", txHash: "0x01" }).success).toBe(true);
    expect(PayoutSchema.safeParse({ ...ok, status: "mismatch", mismatchReason: null }).success).toBe(false);
    expect(PayoutSchema.safeParse({ ...ok, status: "paid", mismatchReason: "short" }).success).toBe(false);
    expect(PayoutSchema.safeParse({ ...ok, status: "mismatch", mismatchReason: "wrong-chain", txHash: "0x01" }).success).toBe(false);
  });

  // 主动卖出的已确认建议要一条和它完全对得上的指令（第七轮审查 F1）：下面几个用例共用的场景。
  const T0 = new Date("2027-01-06T16:00:00Z");
  const EXPIRES = "2027-01-07T21:00:00.000Z";
  const manualPayload = (over: Record<string, unknown> = {}) => ({ tier: "scout-1", shares: "1", priceFloor: "2.94", confirmedPrice: "3.00", expiresAt: EXPIRES, ...over });
  const holding = async (q: Queryable, t: string, code: string, opts: { mode?: string; pause?: string; noState?: boolean } = {}) => {
    const o = (await q.query<{ id: string }>("insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status) values ($1, 'trading.buy', 'scout-1', 1, $2, 'BUY', 'buy', 3.06, 32, 'filled') returning id", [t, `scout-1-1-${code.repeat(26).slice(0, 26)}`])).rows[0]?.id;
    await q.query("insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'trading.buy', $2, $3, 'x', 32, 3.05, '2027-01-06T15:02:00Z')", [t, `exec_${t}`, o]);
    if (!opts.noState) await q.query("insert into system_state (scope, produced_by, updated_by, mode, pause_level) values ($1, 'fixture', 'fixture', $2, $3)", [t, opts.mode ?? "live", opts.pause ?? "none"]);
  };
  const manualCommand = async (q: Queryable, t: string, payload: Record<string, unknown>, over: { kind?: string; verify?: string; exec?: string } = {}) =>
    (await q.query<{ id: string }>("insert into commands (scope, produced_by, kind, verify_status, exec_status, payload) values ($1, 'console.web', $2, $3, $4, $5::jsonb) returning id", [t, over.kind ?? "manual-sell", over.verify ?? "verified", over.exec ?? "pending", JSON.stringify(payload)])).rows[0]?.id;
  const manualInput = (t: string, reasonKey: string, commandId: string | undefined, over: Record<string, unknown> = {}) =>
    ({ scope: t, producedBy: "console.manual", source: "manual" as const, tier: "scout-1" as const, shares: "1", reason: "manual", reasonKey, priceFloor: "2.94", confirmedPrice: "3.00", validUntil: EXPIRES, status: "confirmed" as const, commandId, ...over });

  it("地基返修 a3 F17：规则建议不能直接写成已确认；只有主动卖出、带一条已核验的卖出指令时才能", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-a3-proposal";
      await holding(q, t, "d");
      const base = { scope: t, tier: "scout-1" as const, shares: "10", reason: "manual", priceFloor: "2.94", validUntil: EXPIRES };
      await expect(createProposal(q, { ...base, producedBy: "rules.sell", source: "rules", reasonKey: "r:1", status: "confirmed" }, T0)).rejects.toMatchObject({ code: "not-confirmed" });
      await expect(createProposal(q, { ...manualInput(t, "m:1", undefined), shares: "10", commandId: null }, T0)).rejects.toMatchObject({ code: "not-confirmed" });
      const pending = await manualCommand(q, t, manualPayload({ shares: "10" }), { verify: "pending" });
      await expect(createProposal(q, manualInput(t, "m:2", pending, { shares: "10" }), T0)).rejects.toMatchObject({ code: "not-confirmed" });
      // 别的种类的已核验指令不算（原来用 pause；第七轮起还没处理的暂停指令本身就让确认被拒为 blocked，换成同样不是卖出的 later）。
      const other = await manualCommand(q, t, manualPayload({ shares: "10" }), { kind: "later" });
      await expect(createProposal(q, manualInput(t, "m:3", other, { shares: "10" }), T0)).rejects.toMatchObject({ code: "not-confirmed" });
      expect((await q.query("select 1 from sell_proposals where scope = $1", [t])).rows).toHaveLength(0);
      const ok = await manualCommand(q, t, manualPayload({ shares: "10" }));
      expect(await createProposal(q, manualInput(t, "m:4", ok, { shares: "10" }), T0)).toMatchObject({ status: "confirmed", source: "manual" });
      expect(await createProposal(q, { ...base, producedBy: "rules.sell", source: "rules", reasonKey: "r:2" }, T0)).toMatchObject({ status: "open" });
      // 确认时价格写进 sell_proposals.confirmed_price（trading 做"参考价低于确认时价格的 98% 就作废"要用）。
      expect((await q.query<{ confirmed_price: string }>("select confirmed_price::text from sell_proposals where scope = $1 and command_id = $2", [t, ok])).rows).toEqual([{ confirmed_price: "3.000000" }]);
    });
  });

  it("第六轮审查 F2：一条卖出指令只能确认一次——已执行、失败、跳过的指令，和已被别的建议用过的指令，都不能再生成已确认的建议（plan 2.6、2.7）", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-r6-proposal";
      await holding(q, t, "e");
      const base = manualInput(t, "", undefined);
      const cmd = async (exec: string) => manualCommand(q, t, manualPayload(), { exec });
      // 已执行（审查给的复现）、执行失败、跳过：都算用过。
      for (const exec of ["done", "failed", "skipped"]) {
        await expect(createProposal(q, { ...base, reasonKey: `m:${exec}`, commandId: await cmd(exec) }, T0), exec).rejects.toMatchObject({ code: "not-confirmed" });
      }
      expect((await q.query("select 1 from sell_proposals where scope = $1", [t])).rows).toHaveLength(0);
      // 还没执行的：第一次能确认；同一条指令再拿来确认另一条（理由不同）被拒，不写入。
      const fresh = await cmd("pending");
      expect(await createProposal(q, { ...base, reasonKey: "m:first", commandId: fresh }, T0)).toMatchObject({ status: "confirmed" });
      await expect(createProposal(q, { ...base, reasonKey: "m:second", commandId: fresh }, T0)).rejects.toMatchObject({ code: "not-confirmed" });
      expect((await q.query("select reason_key from sell_proposals where scope = $1 and command_id = $2", [t, fresh])).rows).toEqual([{ reason_key: "m:first" }]);
      // 并发的后一个由唯一索引挡下：绕过前面的检查直接写第二行，照样被拒；不同范围互不影响。
      const ins = "insert into sell_proposals (scope, produced_by, source, tier, shares, reason, reason_key, valid_until, status, command_id) values ($1, 'console.manual', 'manual', 'scout-1', 1, 'manual', $2, '2027-01-07T21:00:00Z', 'confirmed', $3)";
      expect(await rejected(q, ins, [t, "m:race", fresh])).toMatch(/duplicate key|sell_proposals_command_once/);
      expect(await rejected(q, ins, ["e2e-contracts-r6-other", "m:race", fresh])).toBeNull();
      // 两个请求都过了前面的检查（这里把"有没有被引用过"那一句藏起来模拟），后写的那个撞上索引，也拒绝为 not-confirmed。
      const racing: typeof q = { query: (sql: string, params?: unknown[]) => (sql.startsWith("select 1 from sell_proposals where scope = $1 and command_id") ? Promise.resolve({ rows: [] }) : q.query(sql, params)) } as typeof q;
      await q.query("savepoint race");
      await expect(createProposal(racing, { ...base, reasonKey: "m:race-2", commandId: fresh }, T0)).rejects.toMatchObject({ code: "not-confirmed" });
      await q.query("rollback to savepoint race");
    });
  });

  it("第七轮审查 F1：已确认的建议逐条对照计划 2.5、2.6、2.7、4.6——过期、档位股数价格有效期不符、指令种类不对、超过持仓、模式或暂停不允许，都不写入", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-r7-proposal";
      await holding(q, t, "f");
      const count = async () => (await q.query("select 1 from sell_proposals where scope = $1", [t])).rows.length;
      const denied = async (label: string, payload: Record<string, unknown>, code: string, over: Record<string, unknown> = {}, cmdOver: { kind?: string } = {}) => {
        const id = await manualCommand(q, t, payload, cmdOver);
        await expect(createProposal(q, manualInput(t, `m:${label}`, id, over), T0), label).rejects.toMatchObject({ code });
      };
      // 审查给的复现：指令已过期，授权的档位是确认仓、股数是 1，建议却是先锋仓 2 股。
      await denied("review-repro", { tier: "confirm", shares: "1", expiresAt: "2020-01-01T00:00:00Z", priceFloor: "2.94", confirmedPrice: "3.00" }, "not-confirmed", { shares: "2" });
      // 条件 4：没过期。指令有效期已过、缺、读不出（不是真实日历日）；建议的有效期晚于指令的有效期。
      await denied("cmd-expired", manualPayload({ expiresAt: "2027-01-06T15:59:59Z" }), "not-confirmed");
      await denied("no-expiry", manualPayload({ expiresAt: undefined }), "not-confirmed");
      await denied("bad-expiry", manualPayload({ expiresAt: "2027-02-30T21:00:00Z" }), "not-confirmed");
      await denied("outlives-cmd", manualPayload({ expiresAt: "2027-01-07T20:00:00Z" }), "not-confirmed");
      // 条件 5：授权的内容一致。档位、股数、价格下限、确认时价格任一不同或缺。
      await denied("tier", manualPayload({ tier: "confirm" }), "not-confirmed");
      await denied("no-tier", manualPayload({ tier: undefined }), "not-confirmed");
      await denied("shares", manualPayload({ shares: "2" }), "not-confirmed");
      await denied("shares-number", manualPayload({ shares: 1 }), "not-confirmed");
      await denied("floor", manualPayload({ priceFloor: "2.95" }), "not-confirmed");
      await denied("no-floor", manualPayload({ priceFloor: undefined }), "not-confirmed");
      await denied("confirmed-price", manualPayload({ confirmedPrice: "3.01" }), "not-confirmed");
      await denied("no-confirmed-price", manualPayload({ confirmedPrice: null }), "not-confirmed", { confirmedPrice: null });
      await denied("null-floor", manualPayload({ priceFloor: null }), "not-confirmed", { priceFloor: null });
      // 条件 1：只认主动卖出指令；对某条已有建议的确认（sell）不能拿来新建另一条。
      await denied("sell-kind", { ...manualPayload(), proposalId: "00000000-0000-4000-8000-000000000001" }, "not-confirmed", {}, { kind: "sell" });
      expect(await count()).toBe(0);
      // 有效期已过的建议，不论来源都不写（expired）。
      await expect(createProposal(q, { scope: t, producedBy: "rules.sell", source: "rules", tier: "scout-1", shares: "1", reason: "R4", reasonKey: "r:expired", priceFloor: "2.94", validUntil: T0.toISOString() }, T0)).rejects.toMatchObject({ code: "expired" });
      // 规则建议只写 open，不带指令、不带确认时价格；主动卖出不写 open。
      const spare = await manualCommand(q, t, manualPayload());
      await expect(createProposal(q, { scope: t, producedBy: "rules.sell", source: "rules", tier: "scout-1", shares: "1", reason: "R4", reasonKey: "r:with-cmd", priceFloor: "2.94", validUntil: EXPIRES, commandId: spare }, T0)).rejects.toMatchObject({ code: "not-confirmed" });
      await expect(createProposal(q, { scope: t, producedBy: "rules.sell", source: "rules", tier: "scout-1", shares: "1", reason: "R4", reasonKey: "r:with-price", priceFloor: "2.94", confirmedPrice: "3.00", validUntil: EXPIRES }, T0)).rejects.toMatchObject({ code: "not-confirmed" });
      await expect(createProposal(q, { ...manualInput(t, "m:open", undefined), status: "open", commandId: null, confirmedPrice: null }, T0)).rejects.toMatchObject({ code: "not-confirmed" });
      expect(await count()).toBe(0);
      // 条件 7：模式与暂停。不是 live、全停、有一条还没处理的暂停指令：blocked；停买不拦（plan 1.5"已确认的卖出照常执行"）。
      for (const [mode, pause] of [["shadow", "none"], ["trial", "none"], ["watch", "none"], ["live", "all"]] as const) {
        await q.query("update system_state set mode = $2, pause_level = $3 where scope = $1", [t, mode, pause]);
        await denied(`state-${mode}-${pause}`, manualPayload(), "blocked");
      }
      await q.query("update system_state set mode = 'live', pause_level = 'none' where scope = $1", [t]);
      const pausing = await manualCommand(q, t, {}, { kind: "pause" });
      await denied("pending-pause", manualPayload(), "blocked");
      await q.query("update commands set exec_status = 'done' where id = $1", [pausing]);
      expect(await count()).toBe(0);
      await q.query("update system_state set pause_level = 'buy' where scope = $1", [t]);
      const first = await manualCommand(q, t, manualPayload({ shares: "30" }));
      expect(await createProposal(q, manualInput(t, "m:buy-paused", first, { shares: "30" }), T0)).toMatchObject({ status: "confirmed" });
      // 条件 6：加上这一档已确认、没用掉、没过期的 30 股，再确认 3 股就超过 32 股的持仓；2 股正好。
      await denied("over-with-pending", manualPayload({ shares: "3" }), "exceeds-position", { shares: "3" });
      const fits = await manualCommand(q, t, manualPayload({ shares: "2.0" }));
      expect(await createProposal(q, manualInput(t, "m:fits", fits, { shares: "2" }), T0)).toMatchObject({ status: "confirmed" });
      expect((await q.query<{ reason_key: string }>("select reason_key from sell_proposals where scope = $1 order by reason_key", [t])).rows.map((r) => r.reason_key)).toEqual(["m:buy-paused", "m:fits"]);
      // 没有系统状态行的范围按不允许处理（读不到就不卖，plan 1.5"读不到数据库也不发单"）。
      const bare = "e2e-contracts-r7-bare";
      await holding(q, bare, "g", { noState: true });
      const lone = await manualCommand(q, bare, manualPayload());
      await expect(createProposal(q, manualInput(bare, "m:bare", lone), T0)).rejects.toMatchObject({ code: "blocked" });
    });
  });

  it("地基返修 a3 F21：退款付款单读回时带着原始跟投登记编号", async () => {
    await w(async (q) => {
      const t = "e2e-contracts-a3-refund";
      const claim = "11111111-1111-4111-8111-111111111111";
      const addr = "0x00000000000000000000000000000000000000c3";
      await q.query("insert into payouts (scope, produced_by, version, payout_address, chain_id, usdc_contract, amount, status, kind, refund_claim_id) values ($1, 'follow.refund', 1, $2, 8453, $3, 1, 'pending', 'refund', $4)", [t, addr, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", claim]);
      for (const read of [openPayouts, payoutHistory]) expect((await read(q, t))[0]).toMatchObject({ kind: "refund", refundClaimId: claim, refundDepositId: null });
    });
  });

  it("展示投影只有条件状态和结论日期，不带依据文字和金额", async () => {
    await db.as("test_web", async (q) => {
      const t = "e2e-contracts-show";
      await q.query(
        "insert into decisions (scope, produced_by, decision_date, rule_version, results, condition_states, conclusion, valid_until) values ($1, 'rules.decide', '2027-01-04', 'rules.v1', '[]', $2::jsonb, 'no-buy', '2027-01-04')",
        [t, JSON.stringify([{ tier: "scout-1", key: "rate", state: "unmet", basis: "rate 9.80% amount 100000000" }])],
      );
      const out = await showcase(q, t);
      expect(out.latest).toEqual({ decisionDate: "2027-01-04", conclusion: "no-buy", ruleVersion: "rules.v1" });
      expect(out.conditions).toEqual([{ tier: "scout-1", key: "rate", state: "unmet" }]);
      expect(JSON.stringify(out)).not.toContain("100000000");
      expect(JSON.stringify(out)).not.toContain("9.80");
    }, { viewer: "system" });
  });
});
