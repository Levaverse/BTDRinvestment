import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { allocateLargestRemainder } from "@/lib/money";
import { createChain } from "@/lib/adapters/chain";
import { mockTransport, type Script } from "@/lib/adapters/transport";
import { expectedEta } from "../../../e2e/support/follow";
import { applyVariant, loadScenario, mergeMocks, resolveValues, type Scenario, type ScenarioStep } from "./scenario";

// 地基返修（a6）：follow-* 场景的夹具要和 plan 2.9、4.8 对得上（a6 通查 F20、F21、F22、F27）。
// 只看夹具本身：锁定用例 e2e/acceptance/follow.spec.ts 按步骤名跑这些场景，这里核对它跑到的每一步里预置的数据是否成立。
type Row = Record<string, unknown>;
const SCOPE = "e2e-a6-follow";
const at = (v: unknown) => new Date(String(v)).getTime();

function resolved(s: Scenario) {
  const refs: Record<string, string> = {};
  const ctx = { scope: SCOPE, clock: s.clock, refs, data: s.data };
  const stepClock = (st: ScenarioStep) => (st.clock ? resolveValues(st.clock, ctx) : s.clock);
  return { refs, ctx, seed: resolveValues(s.seed, ctx), stepClock, stepSeed: (st: ScenarioStep) => resolveValues(st.seed ?? {}, ctx) };
}
const stepNamed = (s: Scenario, name: string) => {
  const st = s.steps.find((x) => x.name === name);
  if (!st) throw new Error(`场景 ${s.name} 没有步骤 ${name}`);
  return st;
};

describe("follow-lock：截止、等待转入、冻结（a6 F20、F21）", () => {
  const s = loadScenario("follow-lock");
  const r = resolved(s);
  // 锁定用例：close 之后 closed_at 必须正好是这一刻（plan 2.9：截止时间就是先锋仓首次满足的那条决策的写入时间）。
  const CUTOFF = at("2027-02-02T01:30:00.000Z");
  // 锁定用例在 freeze 之前依次跑的步骤。
  const beforeFreeze = ["close", "waiting", "restart"].map((n) => stepNamed(s, n));
  const freeze = stepNamed(s, "freeze");

  it("F20 close 由 rules.decide 写决策，时钟就是截止时刻；夹具不预置决策", () => {
    const close = stepNamed(s, "close");
    expect(close.jobs).toContain("rules.decide");
    // 地基返修收尾：截止和决策同一个事务（plan 2.9 第 2 项），由 rules.decide 调 closeLockOnFirstMet 完成；这一步不跑 follow.lock（锁定用例 follow:lock）。
    expect(close.jobs).toEqual(["rules.decide"]);
    expect(at(r.stepClock(close))).toBe(CUTOFF);
    expect(s.seed.decisions ?? []).toEqual([]);
    for (const st of s.steps) expect(st.seed?.decisions ?? [], st.name).toEqual([]);
  });

  it("F20 转入子账户不预置：没有预置的充值入账，登记不预置成已转入，由等待期间的已核验指令经 follow.commands 写入", () => {
    expect(s.seed.follow_deposits ?? []).toEqual([]);
    for (const st of s.steps) expect(st.seed?.follow_deposits ?? [], st.name).toEqual([]);
    expect((r.seed.follow_claims ?? []).filter((c) => c.status === "moved_in")).toEqual([]);
    const movers = beforeFreeze.filter((st) => (st.seed?.commands ?? []).some((c) => c.kind === "moved-in"));
    expect(movers.length).toBeGreaterThan(0);
    for (const st of movers) {
      expect(st.jobs, st.name).toContain("follow.commands");
      const now = at(r.stepClock(st));
      // 截止之后、冻结之前：等待的那 1 个交易日里转入（plan 2.9"已冻结"）。
      expect(now, st.name).toBeGreaterThan(CUTOFF);
      expect(now, st.name).toBeLessThan(at(r.stepClock(freeze)));
      for (const c of r.stepSeed(st).commands ?? []) {
        expect(c.verify_status).toBe("verified");
        expect(at(c.submitted_at)).toBeLessThanOrEqual(at(c.verified_at));
        expect(at(c.verified_at)).toBeLessThanOrEqual(now);
      }
    }
  });

  const deposits = () => {
    const hisrec = (s.mocks.exchange as Record<string, { body: Row[] }> | undefined)?.["GET /sapi/v1/capital/deposit/hisrec"]?.body ?? [];
    const cmds = beforeFreeze.flatMap((st) => (r.stepSeed(st).commands ?? []).filter((c) => c.kind === "moved-in").map((c) => ({ c, now: at(r.stepClock(st)) })));
    return { hisrec, cmds };
  };

  it("F21 截止后 1 秒到账的 B 也在等待期内转进了子账户：充值记录成功、金额不超过登记，只能靠截止时间排除", () => {
    const claims = r.seed.follow_claims ?? [];
    const late = claims.find((c) => at(c.block_time) === CUTOFF + 1000);
    const early = claims.find((c) => at(c.block_time) === CUTOFF - 1000);
    expect(late).toBeDefined();
    expect(early).toBeDefined();
    const { hisrec, cmds } = deposits();
    for (const claim of [early, late]) {
      const mine = cmds.filter(({ c }) => (c.payload as Row).claimId === claim?.id);
      expect(mine, String(claim?.id)).toHaveLength(1);
      const tx = String((mine[0]?.c.payload as Row).binanceTxId);
      const rec = hisrec.find((d) => d.txId === tx);
      expect(rec, tx).toBeDefined();
      expect(rec).toMatchObject({ status: 1, travelRuleStatus: 0, coin: "USDC" });
      expect(new Decimal(String(rec?.amount)).lte(String(claim?.amount))).toBe(true);
      // 记录在转账到达发起人钱包之后、指令提交之前。
      expect(Number(rec?.insertTime)).toBeGreaterThan(at(claim?.block_time));
      expect(Number(rec?.insertTime)).toBeLessThanOrEqual(at(mine[0]?.c.submitted_at));
    }
    // 截止前到达的 A 按到账金额算进快照：锁定用例要 A 500.00。
    const aTx = String((cmds.find(({ c }) => (c.payload as Row).claimId === early?.id)?.c.payload as Row).binanceTxId);
    expect(Number(hisrec.find((d) => d.txId === aTx)?.amount)).toBe(500);
    // 两条充值记录各自独立，不会被当成"已被别的登记用过"。
    expect(new Set(hisrec.map((d) => d.id)).size).toBe(hisrec.length);
  });

  it("F21 截止前到达却没转入的 C 没有转入指令；退款正好是 B 300、C 200", () => {
    const claims = r.seed.follow_claims ?? [];
    const { cmds } = deposits();
    const moved = new Set(cmds.map(({ c }) => String((c.payload as Row).claimId)));
    const notMoved = claims.filter((c) => !moved.has(String(c.id)));
    expect(notMoved.map((c) => at(c.block_time) < CUTOFF)).toEqual([true]);
    const late = claims.filter((c) => at(c.block_time) >= CUTOFF);
    expect([...notMoved, ...late].map((c) => Number(c.amount)).sort((x, y) => x - y)).toEqual([200, 300]);
  });
});

describe("follow-passive：被动赎回前的持有人账本（a6 F22）", () => {
  const base = loadScenario("follow-passive");
  for (const v of Object.keys(base.variants)) {
    it(`F22 follow-passive#${v}：持有人账本的股数和现金等于分摊合计`, () => {
      const s = applyVariant(base, v);
      const seed = resolved(s).seed;
      const ledger = seed.holder_ledger ?? [];
      expect(new Set(ledger.map((x) => x.holder)).size, "每人一行").toBe(ledger.length);
      const lock = (seed.follow_locks ?? [])[0];
      const principal = new Map(((lock?.shares ?? []) as Row[]).map((x) => [String(x.holder), new Decimal(String(x.principal))]));
      const orders = new Map((seed.order_intents ?? []).map((o) => [String(o.id), o]));
      const fills = new Map((seed.fills ?? []).map((f) => [String(f.execution_id), f]));
      for (const [holder, p] of principal) {
        const mine = (seed.follow_allocations ?? []).filter((x) => x.holder === holder);
        const shares = mine.reduce((acc, x) => acc.plus(String(x.shares)), new Decimal(0));
        const cash = mine.reduce((acc, x) => {
          const side = orders.get(String(fills.get(String(x.fill_id))?.order_intent_id))?.side;
          const amount = new Decimal(String(x.amount));
          return (side === "SELL" ? acc.plus(amount) : acc.minus(amount)).minus(String(x.fee));
        }, p);
        const row = ledger.find((x) => x.holder === holder);
        expect(new Decimal(String(row?.shares ?? 0)).toFixed(), `${holder} 股数`).toBe(shares.toFixed());
        expect(new Decimal(String(row?.available ?? 0)).toFixed(6), `${holder} 可用`).toBe(cash.toFixed(6));
      }
    });
  }
  it("F22 只有 cleared 变体里 A 名下是 0 股（已清仓），其余变体 A 仍有 33 股", () => {
    const a = (v: string) => {
      const s = applyVariant(base, v);
      const r = resolved(s);
      return Number((r.seed.holder_ledger ?? []).find((x) => x.holder === r.refs["@follower-a"])?.shares);
    };
    expect([a("cleared"), a("expiry"), a("end-follow")]).toEqual([0, 33, 33]);
  });
});

describe("follow-view：A 名下 33 股出自发得出去的买单（a6 F27）", () => {
  const s = loadScenario("follow-view");
  const r = resolved(s);
  const lock = (r.seed.follow_locks ?? [])[0] as Row;
  const total = new Decimal(String(lock.total_principal));
  const shares = (lock.shares ?? []) as Array<{ holder: string; numerator: string; denominator: string }>;
  const buys = (r.seed.order_intents ?? []).filter((o) => o.side === "BUY");
  const fillOf = (o: Row) => (r.seed.fills ?? []).filter((f) => f.order_intent_id === o.id);

  it("F27 每张买单不超过这一档的金额：股数 ≤（档金额 − 0.50）÷ 限价，成交额加手续费不超过档金额", () => {
    expect(buys.length).toBeGreaterThan(0);
    for (const o of buys) {
      // plan 2.2：先锋仓两笔各 10%（确认仓、升级仓 40%）。
      const ratio = String(o.intent_key).startsWith("scout-") ? "0.10" : "0.40";
      const budget = total.mul(ratio);
      const max = budget.minus("0.50").div(String(o.limit_price)).floor();
      expect(new Decimal(String(o.quantity)).lte(max), `${String(o.intent_key)} 股数`).toBe(true);
      const spent = fillOf(o).reduce((acc, f) => acc.plus(new Decimal(String(f.quantity)).mul(String(f.price))), new Decimal(0)).plus(String(o.fee));
      expect(spent.lte(budget), `${String(o.intent_key)} 金额`).toBe(true);
      for (const f of fillOf(o)) expect(new Decimal(String(f.price)).lte(String(o.limit_price))).toBe(true);
    }
  });

  it("F27 先锋仓第二笔在第一笔成交满 28 天后；成交都在冻结之后、场景时钟之前，批准在截止之前", () => {
    const fillAt = (key: string) => at(fillOf(buys.find((o) => o.intent_key === key) ?? {})[0]?.filled_at);
    if (buys.some((o) => o.intent_key === "scout-2")) expect(fillAt("scout-2") - fillAt("scout-1")).toBeGreaterThanOrEqual(28 * 86_400_000);
    for (const f of r.seed.fills ?? []) {
      expect(at(f.filled_at)).toBeGreaterThan(at(lock.frozen_at));
      expect(at(f.filled_at)).toBeLessThan(at(s.clock));
    }
    for (const f of r.seed.followers ?? []) expect(at(f.approved_at)).toBeLessThan(at(lock.closed_at));
  });

  it("F27 按快照用最大余数法分摊后 A 正好 33 股（锁定用例的 33 股、99.00），预置的分摊与账本一致", () => {
    const a = r.refs["@follower-a"];
    let aShares = new Decimal(0);
    for (const o of buys) {
      for (const f of fillOf(o)) {
        const want = allocateLargestRemainder(String(f.quantity), shares, shares[0]?.denominator ?? "0", "1");
        const rows = (r.seed.follow_allocations ?? []).filter((x) => x.fill_id === f.execution_id);
        for (const row of rows) expect(new Decimal(String(row.shares)).toFixed(), String(row.holder)).toBe(new Decimal(want[String(row.holder)] ?? "0").toFixed());
        aShares = aShares.plus(want[String(a)] ?? "0");
      }
    }
    expect(aShares.toNumber()).toBe(33);
    const row = (r.seed.holder_ledger ?? []).find((x) => x.holder === a);
    expect(Number(row?.shares)).toBe(33);
    const spent = (r.seed.follow_allocations ?? []).filter((x) => x.holder === a).reduce((acc, x) => acc.plus(String(x.amount)).plus(String(x.fee)), new Decimal(0));
    expect(new Decimal(String(row?.available)).toFixed(6)).toBe(new Decimal(500).minus(spent).toFixed(6));
  });
});

describe("follow-moved-in#used：先用掉这条充值记录的是另一条真实的登记（a6 F23 夹具部分）", () => {
  it("F23 variant used 里已入账的 dep_0101 指向一条存在的、别人的已转入登记", () => {
    const s = applyVariant(loadScenario("follow-moved-in"), "used");
    const r = resolved(s);
    const used = (r.seed.follow_deposits ?? []).find((d) => d.binance_deposit_id === "dep_0101");
    const claim = (r.seed.follow_claims ?? []).find((c) => c.id === used?.claim_id);
    expect(claim).toMatchObject({ status: "moved_in", follower_id: used?.follower_id });
    expect(claim?.follower_id).not.toBe(r.refs["@follower-a"]);
  });
  it("发起人决定（2026-12-29，报告第 5 条）：锁定用例核对 @claim-a 变为 pending_review、dep_0101 只有那一行入账——场景里 @claim-a 起初是 confirmed，dep_0101 只预置一行", () => {
    const r = resolved(applyVariant(loadScenario("follow-moved-in"), "used"));
    expect((r.seed.follow_claims ?? []).find((c) => c.id === r.refs["@claim-a"])?.status).toBe("confirmed");
    expect((r.seed.follow_deposits ?? []).filter((d) => d.binance_deposit_id === "dep_0101")).toHaveLength(1);
    expect(r.seed.holder_ledger_moves ?? []).toEqual([]);
    expect(r.seed.notifications ?? []).toEqual([]);
  });
});

// ---- 地基返修收尾（a6 返修报告"需要别的线配合"第 5 项，审计 F24）：Mock 公链可以声明高于最终确认块的链头 ----
describe("follow-claim：固定时钟上的公链时间线（a6 F24、F25，发起人 2026-12-29 定，报告第 6 条）", () => {
  const s = loadScenario("follow-claim");
  const GOOD = "0x" + "e1ff".padStart(64, "0");
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const tx = (tail: string) => "0x" + tail.padStart(64, "0");
  const search = (sc: Scenario, st: ScenarioStep) => {
    const rs = resolved(sc);
    const now = new Date(rs.stepClock(st));
    const base = at(rs.ctx.clock);
    const chain = (mergeMocks(resolveValues(sc.mocks, rs.ctx), resolveValues(st.mocks ?? {}, rs.ctx)).chain as Record<string, Script>)["8453"] as Script;
    // 认领窗口：点"已跟投"前 20 分钟到点击后 1 小时（CR-005）；登记时间就是场景时钟（e2e- 范围取场景时钟）。
    return createChain(() => mockTransport(chain, () => now), { real: false }).usdcTransfersTo({
      chainId: 8453, to: "0x00000000000000000000000000000000000000b0", usdc: USDC,
      windowStart: new Date(base - 20 * 60_000).toISOString(), windowEnd: new Date(base + 60 * 60_000).toISOString(), amount: "500.00",
    });
  };
  it("场景时钟固定在常规时段：2027-02-03（周三）美东 10:00，锁定用例按这一刻算预计时间", () => {
    expect(s.clock).toBe("2027-02-03T15:00:00Z");
    expect(expectedEta(30, new Date(s.clock))).toBe("预计约 5 分钟内看到你的转账，再约 30 分钟确认到账");
  });
  // 第五轮审查 F3 改正：时间线改为 5 分钟一块（创世 06:40Z，块 0x64 = 15:00 = 登记时刻），转账落在计划 4.8 锁定的时刻：
  // 登记前 25 分钟 0x5f（e101，不算）、登记后 50 分钟 0x6e（e1ff，算）、登记后 2 小时 0x7c（e102，不算）；认领窗口 14:40–16:00 = 0x60–0x70。
  it("seen 步（15:55）：链头 0x6f（15:55），那笔转账在 0x6e（15:50），最终确认块 0x69（15:25），已看到、没确认，窗口也没结束", async () => {
    const res = await search(s, stepNamed(s, "seen"));
    expect(res).toMatchObject({ ok: true, value: { transfers: [{ txHash: GOOD, blockNumber: 0x6e, blockTime: "2027-02-03T15:50:00.000Z", finalized: false }], windowFinalized: false, fromBlock: 0x60, toBlock: 0x6f } });
    if (res.ok) expect(res.value.transfers).toHaveLength(1);
  });
  it("final 步（17:35）：窗口到 16:00 的块 0x70 已最终确认，同一笔已确认；登记前 25 分钟（0x5f）、登记后 2 小时（0x7c，已出块且已最终确认）、别的币、别的地址都不算", async () => {
    const res = await search(s, stepNamed(s, "final"));
    expect(res).toMatchObject({ ok: true, value: { transfers: [{ txHash: GOOD, blockNumber: 0x6e, finalized: true }], windowFinalized: true, fromBlock: 0x60, toBlock: 0x70 } });
    if (res.ok) expect(res.value.transfers).toHaveLength(1);
  });
  it("none 变体：窗口结束且已最终确认时一笔都没有；two 变体：同额两笔都在窗口里", async () => {
    const none = applyVariant(s, "none");
    for (const name of ["after-window", "after-window-2", "assigned", "assigned-again"]) {
      expect(await search(none, stepNamed(none, name)), name).toMatchObject({ ok: true, value: { transfers: [], windowFinalized: true } });
    }
    const two = applyVariant(s, "two");
    const res = await search(two, stepNamed(two, "after-window"));
    expect(res).toMatchObject({ ok: true, value: { windowFinalized: true } });
    if (res.ok) expect(res.value.transfers.map((t) => t.txHash)).toEqual([tx("e1f1"), tx("e1f2")]);
  });
  it("第五轮审查 F3：窗口覆盖计划 4.8 与 CR-005 锁定的三个时刻——登记前 25 分钟、登记后 50 分钟、登记后 120 分钟各有一笔转入收款地址的 500.00 原生 USDC；只有登记后 50 分钟那笔算", async () => {
    const final = stepNamed(s, "final");
    const rs = resolved(s);
    const chain = (resolveValues(final.mocks ?? {}, rs.ctx).chain as Record<string, Script>)["8453"] as Script;
    const listed = ((chain["rpc alchemy_getAssetTransfers"] as { body: { result: { transfers: Array<{ hash: string; to: string; rawContract: { address: string; value: string }; metadata: { blockTimestamp: string } }> } } }).body.result.transfers);
    const native500 = listed.filter((t) => t.to.toLowerCase() === "0x00000000000000000000000000000000000000b0" && t.rawContract.address.toLowerCase() === USDC.toLowerCase() && BigInt(t.rawContract.value) === 500_000_000n);
    const offset = (t: { metadata: { blockTimestamp: string } }) => (at(t.metadata.blockTimestamp) - at(s.clock)) / 60_000;
    expect(native500.map((t) => [t.hash, offset(t)])).toEqual([[tx("e101"), -25], [tx("e1ff"), 50], [tx("e102"), 120]]);
    // 登记后 2 小时那笔在 final 步已经出块、已最终确认：只靠窗口把它排除，不靠"还没出块"或"还没确认"。
    const head = Number.parseInt((chain["rpc eth_getBlockByNumber:latest"] as { body: { result: { number: string } } }).body.result.number, 16);
    const fin = Number.parseInt((chain["rpc eth_getBlockByNumber"] as { body: { result: { number: string } } }).body.result.number, 16);
    expect(fin).toBeGreaterThanOrEqual(0x7c);
    expect(head).toBeGreaterThanOrEqual(fin);
    const res = await search(s, final);
    if (res.ok) expect(res.value.transfers.map((t) => t.txHash)).toEqual([GOOD]);
    // none、two 变体做判断的那几步，登记后 2 小时那笔也已出块、已最终确认。
    for (const [variant, names] of [["none", ["after-window", "after-window-2", "assigned", "assigned-again"]], ["two", ["after-window"]]] as const) {
      const sc = applyVariant(s, variant);
      const r = resolved(sc);
      for (const name of names) {
        const c = (resolveValues(stepNamed(sc, name).mocks ?? {}, r.ctx).chain as Record<string, Script>)["8453"] as Script;
        expect(Number.parseInt((c["rpc eth_getBlockByNumber"] as { body: { result: { number: string } } }).body.result.number, 16), `${variant} ${name}`).toBeGreaterThanOrEqual(0x7c);
      }
    }
  });
  it("每一步的各块时间都按创世时刻固定（块 n = 06:40Z + n × 5 分钟），不随步骤时钟变；转账时间等于所在块的时间", async () => {
    for (const sc of [s, ...Object.keys(s.variants).map((v) => applyVariant(s, v))]) {
      const rs = resolved(sc);
      for (const st of sc.steps) {
        const chain = ((mergeMocks(resolveValues(sc.mocks, rs.ctx), resolveValues(st.mocks ?? {}, rs.ctx)).chain ?? {}) as Record<string, Script>)["8453"];
        if (!chain) continue;
        const t = mockTransport(chain, () => new Date(rs.stepClock(st)));
        const block = async (tag: string) => JSON.parse((await t({ key: `rpc eth_getBlockByNumber:${tag}`, method: "POST", url: "x", headers: {}, timeoutMs: 1 })).text).result as { timestamp: string } | null;
        expect(Number.parseInt((await block("0x6e"))?.timestamp ?? "", 16) * 1000, `${sc.name} ${st.name}`).toBe(at("2027-02-03T15:50:00Z"));
        expect(Number.parseInt((await block("0x5f"))?.timestamp ?? "", 16) * 1000).toBe(at("2027-02-03T14:35:00Z"));
        const listed = JSON.parse((await t({ key: "rpc alchemy_getAssetTransfers", method: "POST", url: "x", headers: {}, body: JSON.stringify({ params: [{ fromBlock: "0x0" }] }), timeoutMs: 1 })).text) as { result: { transfers: Array<{ blockNum: string; metadata: { blockTimestamp: string } }> } };
        for (const x of listed.result.transfers) expect(at(x.metadata.blockTimestamp)).toBe(at("2027-02-03T06:40:00Z") + Number.parseInt(x.blockNum, 16) * 300_000);
      }
    }
  });
  it("follow-* 带公链的场景都写了 mock timeline（固定时间线）：每一步链头不晚于步骤时钟，转账时间等于所在块的时间", async () => {
    for (const name of ["follow-claim", "follow-claim-once", "follow-payout-verify"]) {
      const base = loadScenario(name);
      for (const sc of [base, ...Object.keys(base.variants).map((v) => applyVariant(base, v))]) {
        const rs = resolved(sc);
        for (const st of sc.steps) {
          const chains = (mergeMocks(resolveValues(sc.mocks, rs.ctx), resolveValues(st.mocks ?? {}, rs.ctx)).chain ?? {}) as Record<string, Script>;
          for (const [id, script] of Object.entries(chains)) {
            const where = `${sc.name} ${st.name} ${id}`;
            expect(script["mock timeline"], where).toBeDefined();
            const t = mockTransport(script, () => new Date(rs.stepClock(st)));
            await t({ key: "rpc eth_getBlockByNumber:latest", method: "POST", url: "x", timeoutMs: 1 });
            await t({ key: "rpc alchemy_getAssetTransfers", method: "POST", url: "x", body: JSON.stringify({ params: [{ fromBlock: "0x0" }] }), timeoutMs: 1 });
          }
        }
      }
    }
  });
  it("跟投相关场景的每一步：列出的转账所在的块都已经出了（不高于这一步的链头）", () => {
    for (const name of ["follow-claim", "follow-claim-once", "follow-payout-verify", "trading-follow-chain"]) {
      const base = loadScenario(name);
      for (const sc of [base, ...Object.keys(base.variants).map((v) => applyVariant(base, v))]) {
        const rs = resolved(sc);
        for (const st of sc.steps.length ? sc.steps : [{ name: "-", jobs: [] } as ScenarioStep]) {
          const chains = (mergeMocks(resolveValues(sc.mocks, rs.ctx), resolveValues(st.mocks ?? {}, rs.ctx)).chain ?? {}) as Record<string, Script>;
          for (const [id, script] of Object.entries(chains)) {
            const pick = (k: string) => (script[k] as { body?: { result?: { number?: string; transfers?: Array<{ blockNum: string }> } } } | undefined)?.body?.result;
            const f = pick("rpc eth_getBlockByNumber")?.number;
            if (!f) continue;
            const head = Number.parseInt(pick("rpc eth_getBlockByNumber:latest")?.number ?? f, 16);
            for (const t of pick("rpc alchemy_getAssetTransfers")?.transfers ?? []) expect(Number.parseInt(t.blockNum, 16), `${sc.name} ${st.name} ${id}`).toBeLessThanOrEqual(head);
          }
        }
      }
    }
  });
});
