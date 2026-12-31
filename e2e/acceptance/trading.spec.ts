import { privateKeyToAccount } from "viem/accounts";
import { redeemTypedData } from "../../src/lib/follow/eip712";
import { MOCK_PRIVY_APP_ID, MOCK_SIGNERS } from "../../src/lib/follow/mock-wallet";
import { skipUnlessDelivered } from "../support/delivered";
import { expect, test } from "../support/fixtures";
import type { JobRow, Run } from "../support/run";
import { code } from "../support/totp";

skipUnlessDelivered("trading");

// trading 的锁定验收（docs/plan.md 4.5、2.6 到 2.8）。任务：trading.recover、trading.buy、trading.sell、trading.trial、trading.reconcile、trading.redeem-sell。
// 判定口径（docs/wiring.md"场景约定"）：
// - "不下单""交易所没有收到请求"：这次运行里交易所 Mock 没有收到这个方向的 POST /sapi/v1/equity/order/place；被拦下的任务在 job_runs.reason 写明原因（非空）。
// - "全停"：system_state.pause_level 为 all，并有一条 trading 写的 state_events；"通知"：有一条 trading 写的 notifications。
// - watch、shadow 下本来会下的单记在 trading.buy 那条 job_runs.details.wouldPlace（side、limitPrice、quantity）。
// - 唯一键：买入用决策的档（例如 scout-1），试单用 trial-buy、trial-sell，尝试号按次递增；clientOrderId 由 src/lib/money#clientOrderId 推导。
type Row = Record<string, unknown>;
const PLACE = "POST /sapi/v1/equity/order/place";
const DETAIL = "GET /sapi/v1/equity/order/detail";
const CANCEL = "POST /sapi/v1/equity/order/cancel";
const n = (v: unknown) => Number(v);
const usd = (v: unknown) => Number(v).toFixed(2);
const total = (rows: Row[], key: string) => rows.reduce((s, r) => s + Number(r[key]), 0);
/** 成交金额：逐笔数量 × 成交行自己的价格（不拿写死的价格算，地基返修 a5 F17）。 */
const cost = (fills: Row[]) => fills.reduce((s, f) => s + Number(f.quantity) * Number(f.price), 0);
// 计划 3.1：被测产物的 produced_by 要等于预期的任务名。下面的取法仍取全部 trading 任务写的行（等式断言不放过别的任务多写的行），
// 并另外要求每一行都出自点名的那几个任务（第二次审查 F14）；ANY 只用在"什么都没写"的断言上。
const BUY = ["trading.buy"];
const BUY_OR_RECOVER = ["trading.buy", "trading.recover"];
const RECONCILE = ["trading.reconcile"];
const TRIAL = ["trading.trial"];
const SELL = ["trading.sell"];
const SELL_OR_RECOVER = ["trading.sell", "trading.recover"];
const REDEEM = ["trading.redeem-sell"];
const REDEEM_OR_RECOVER = ["trading.redeem-sell", "trading.recover"];
const EXPIRY = ["trading.buy", "trading.sell", "trading.redeem-sell"];
const ANY: string[] | null = null;
function byTrading(rows: Row[], tasks: string[] | null): Row[] {
  const mine = rows.filter((r) => String(r.produced_by).split(".")[0] === "trading");
  if (tasks) expect(mine.map((r) => String(r.produced_by)).filter((p) => !tasks.includes(p)), `不该由这些任务写入（应为 ${tasks.join("、")}）`).toEqual([]);
  return mine;
}
/**
 * 先按业务对象挑出要核对的行，再要求这些行都出自点名的任务（R3 F4、a5 F10）：一张表里同时有买单和赎回卖单、买入分摊和卖出分摊时，
 * 不能先拿全部 trading 行去比某一个任务——正确的买单会被"应由赎回任务写入"拒掉。
 */
function producedBy(rows: Row[], pick: (r: Row) => boolean, tasks: string[], label: string): Row[] {
  const picked = rows.filter(pick);
  expect(picked.map((r) => String(r.produced_by)).filter((p) => !tasks.includes(p)), `${label}应由 ${tasks.join("、")} 写入`).toEqual([]);
  return picked;
}
/** 成交对应的分摊行：按成交编号（follow_allocations.fill_id = fills.execution_id）挑。 */
const allocationsOf = (rows: Row[], fills: Row[]) => rows.filter((x) => fills.some((f) => f.execution_id === x.fill_id));
/** 最大余数法：把 total（以 unit 为最小单位）按权重分开（plan 2.9"舍入"；0.50 按 1/3、2/3 分得 0.17、0.33）。 */
function largestRemainder(totalValue: number, weights: number[], unit: number): number[] {
  const units = Math.round(totalValue / unit);
  const sum = weights.reduce((a, w) => a + w, 0);
  const exact = weights.map((w) => (units * w) / sum);
  const out = exact.map((x) => Math.floor(x));
  let left = units - out.reduce((a, x) => a + x, 0);
  for (const [, i] of exact.map((x, k) => [x - Math.floor(x), k] as const).sort((x, y) => y[0] - x[0])) {
    if (left <= 0) break;
    out[i] = (out[i] ?? 0) + 1;
    left -= 1;
  }
  return out.map((x) => Number((x * unit).toFixed(6)));
}

/** 交易所 Mock 收到的下单请求（参数已解析），可按方向过滤。 */
async function orders(r: Run, side?: "BUY" | "SELL"): Promise<URLSearchParams[]> {
  const all = (await r.requests("exchange")).filter((x) => x.key === PLACE).map((x) => new URLSearchParams(x.body ?? ""));
  return side ? all.filter((p) => p.get("side") === side) : all;
}
const distinctIds = (ps: URLSearchParams[]) => [...new Set(ps.map((p) => p.get("clientOrderId")))];
const tradingRows = async (r: Run, table: string, tasks: string[] | null) => byTrading(await r.rows(table), tasks);
const pauseLevel = async (r: Run) => String((await r.rows("system_state"))[0]?.pause_level ?? "");
const halts = async (r: Run, tasks: string[] | null) => byTrading(await r.rows("state_events"), tasks).filter((e) => e.to_value === "all");
const notes = async (r: Run, tasks: string[] | null) => byTrading(await r.rows("notifications"), tasks);
async function ledger(r: Run, holder: string): Promise<Row> {
  const back = await r.read();
  const id = back.refs[holder] ?? holder;
  return (back.tables.holder_ledger ?? []).find((x) => x.holder === id) ?? {};
}
/** 某一步里交易所 Mock 收到的请求键，按先后。 */
async function stepKeys(r: Run, scenario: string, step: string): Promise<string[]> {
  const s = (await r.read()).mockLog.find((x) => x.step === `${scenario}:${step}`);
  return (s?.requests ?? []).filter((x) => x.adapter === "exchange").map((x) => x.key);
}
/** 某一步里交易所 Mock 收到的请求（键和请求体），按先后。 */
async function stepRequests(r: Run, scenario: string, step: string): Promise<Array<{ key: string; body: string }>> {
  const s = (await r.read()).mockLog.find((x) => x.step === `${scenario}:${step}`);
  return (s?.requests ?? []).filter((x) => x.adapter === "exchange").map((x) => ({ key: x.key, body: x.body ?? "" }));
}
/** 重启那一步先查单：查单请求出现在任何下单请求之前。 */
const queriedFirst = (keys: string[]) => keys.includes(DETAIL) && (!keys.includes(PLACE) || keys.indexOf(DETAIL) < keys.indexOf(PLACE));
/** 一个被拦下的运行：没有这个方向的下单，返回任务写下的原因。 */
async function refused(r: Run, job: string, side: "BUY" | "SELL" = "BUY"): Promise<string> {
  expect(await orders(r, side), r.scope).toEqual([]);
  return String((await r.job(job)).reason ?? "");
}

/** 累计上限的一个场景：下单几张、第一张多少股、没下单时的原因。 */
async function capRun(run: Run, scenario: string, variant?: string) {
  const r = await run.child(variant ?? scenario.slice(-9));
  await r.scenario(scenario, variant ? { variant } : {});
  const buys = await orders(r, "BUY");
  return { count: buys.length, quantity: n(buys[0]?.get("quantity") ?? 0), reason: buys.length ? "" : String((await r.job("trading.buy")).reason ?? "") };
}

test("trading:buy 正常买入：试单损耗为 0，锁定总本金 1000，先锋仓第一笔 100；参考价 3.00，限价 3.06，买 32 股；账本等于成交明细加手续费", async ({ run }) => {
  await run.scenario("trading-buy");
  const buys = await orders(run, "BUY");
  expect(buys).toHaveLength(1);
  expect(n(buys[0]?.get("price"))).toBe(3.06);
  expect(n(buys[0]?.get("quantity"))).toBe(32);
  const intents = await tradingRows(run, "order_intents", BUY);
  expect(intents).toHaveLength(1);
  expect(intents[0]).toMatchObject({ side: "BUY", purpose: "buy", status: "filled", client_order_id: buys[0]?.get("clientOrderId") });
  expect(usd(intents[0]?.fee)).toBe("0.17");
  const fills = await tradingRows(run, "fills", BUY);
  expect(fills.map((f) => f.execution_id)).toEqual(["exec-1"]);
  // 地基返修 a5 F17：成交行自己的数量、价格要对，且挂在这张订单上；账本按成交行的价格和订单级手续费核对，不用写死的 3.05。
  expect(fills.map((f) => [n(f.quantity), n(f.price), f.order_intent_id])).toEqual([[32, 3.05, intents[0]?.id]]);
  const owner = await ledger(run, "owner");
  expect(n(owner.shares)).toBe(32);
  // 1000 − 32 × 3.05 − 0.17 = 902.23；对账时余额也是 902.23，不暂停。
  expect(usd(owner.available)).toBe("902.23");
  expect(usd(1000 - cost(fills) - n(intents[0]?.fee))).toBe(usd(owner.available));
  expect(await pauseLevel(run)).toBe("none");
});

test("trading:timeout-filled 下单超时但其实成交：按同一个编号查到成交，账本补记，只成交一次", async ({ run }) => {
  await run.scenario("trading-timeout-filled");
  const buys = await orders(run, "BUY");
  expect(buys).toHaveLength(1);
  const fills = await tradingRows(run, "fills", BUY_OR_RECOVER);
  expect(fills.map((f) => f.execution_id)).toEqual(["exec-1"]);
  expect((await tradingRows(run, "order_intents", BUY)).map((i) => i.status)).toEqual(["filled"]);
  expect(n((await ledger(run, "owner")).shares)).toBe(32);
  const detailQueries = (await run.requests("exchange")).filter((x) => x.key === DETAIL);
  expect(detailQueries.length).toBeGreaterThan(0);
  expect(detailQueries.every((q) => q.body?.includes(`clientOrderId=${buys[0]?.get("clientOrderId")}`))).toBe(true);
});

test("trading:crash-restart 分别在写完意向后、交易所受理后、撤单途中、写入部分成交后中断；重启都先查单，交易所只收到一张单，成交和手续费各记一次", async ({ run }) => {
  // 每个变体在 crash 那一步交易所必须收到、不许收到的请求，以及重启那一步不许再收到的请求（地基返修 a5 F18）：
  //   写完意向后：还没发单；交易所受理后：中断前已发单，重启不再发；撤单途中：中断前发过撤单；写入部分成交后：中断前已发单（才有成交），重启不再发。
  const cases: Array<[string, number, string, { must: string[]; mustNot: string[]; restartMustNot: string[] }]> = [
    // 第 11 轮审查 F2 改正（plan 2.7 第 6 项"停在预留且交易所查不到的，等 10 分钟再查一次，仍查不到才作废"）：原来这里是 restartMustNot: []，
    // 允许重启第一次查不到就立即发单。改为重启那一步不许发单；另见下面 after-intent 专门的断言（等待期里的 wait 一步也不许发单、满 10 分钟复查第 1 号后才作废并换第 2 号）。
    ["after-intent", 32, "902.23", { must: [], mustNot: [PLACE], restartMustNot: [PLACE] }],
    ["after-accepted", 32, "902.23", { must: [PLACE], mustNot: [], restartMustNot: [PLACE] }],
    ["during-cancel", 20, "938.89", { must: [CANCEL], mustNot: [], restartMustNot: [PLACE] }],
    ["after-partial-fill", 20, "938.89", { must: [PLACE], mustNot: [], restartMustNot: [PLACE] }],
  ];
  const seen = new Map<string, { r: Run; buys: URLSearchParams[]; fills: Row[] }>();
  for (const [variant, shares, available, at] of cases) {
    const r = await run.child(variant);
    await r.scenario("trading-crash-restart", { variant });
    const buys = await orders(r, "BUY");
    expect(distinctIds(buys), variant).toHaveLength(1);
    expect(buys, variant).toHaveLength(1);
    const restart = await stepKeys(r, "trading-crash-restart", "restart");
    expect(queriedFirst(restart), `${variant}：重启先查单`).toBe(true);
    // 地基返修 a5 F18：crash 那一步真的停在了这个中断点（任务记为 crashed），而不是正常跑完、下一轮例行查单。
    const crashed = ((await r.rows("job_runs")) as JobRow[]).filter((j) => j.cycle_id.split(":")[1] === "crash" && j.status === "crashed");
    expect(crashed.map((j) => j.job), `${variant}：crash 那一步有一个 trading 任务停在中断点`).toEqual([expect.stringMatching(/^trading\./)]);
    const atCrash = await stepKeys(r, "trading-crash-restart", "crash");
    expect(at.must.filter((k) => !atCrash.includes(k)), `${variant}：crash 那一步应已发出`).toEqual([]);
    expect(at.mustNot.filter((k) => atCrash.includes(k)), `${variant}：crash 那一步不该发出`).toEqual([]);
    expect(at.restartMustNot.filter((k) => restart.includes(k)), `${variant}：重启那一步不该再发`).toEqual([]);
    const fills = await tradingRows(r, "fills", BUY_OR_RECOVER);
    expect(new Set(fills.map((f) => f.execution_id)).size, variant).toBe(fills.length);
    expect(total(fills, "quantity"), variant).toBe(shares);
    const owner = await ledger(r, "owner");
    expect(n(owner.shares), variant).toBe(shares);
    expect(usd(owner.available), variant).toBe(available);
    seen.set(variant, { r, buys, fills });
  }
  // 第 11 轮审查 F2：停在预留、交易所查不到的第 1 号（after-intent）——
  const afterIntent = seen.get("after-intent");
  expect(afterIntent, "after-intent 跑过").toBeDefined();
  const { r, buys, fills } = afterIntent as NonNullable<typeof afterIntent>;
  // 等待期里（离第一次查不到不满 10 分钟）不发单；
  // 满 10 分钟的 settle 一步先按第 1 号的编号再查一次，之后才下单，下的是第 2 个尝试号；第 1 号作废（到了终态，不是成交，没有成交行）。
  // 第 12 轮审查 F3 改正：等待期分两步——wait-early（原来的 wait，+9 分钟：离写意向、离第一次查不到都不满 10 分钟）和
  // wait（+12 分钟：离写预留已满 10 分钟、离第一次查不到才 7 分钟）。10 分钟从第一次查不到起算，不从写预留起算；两步都不许发单。
  const early = await stepKeys(r, "trading-crash-restart", "wait-early");
  expect(early.filter((k) => k === PLACE), "after-intent：等待期里（wait-early）不该发单").toEqual([]);
  const wait = await stepKeys(r, "trading-crash-restart", "wait");
  expect(wait.filter((k) => k === PLACE), "after-intent：等待期里不该发单（离写预留已满 10 分钟、离第一次查不到不满 10 分钟）").toEqual([]);
  const settle = await stepRequests(r, "trading-crash-restart", "settle");
  const firstId = (await tradingRows(r, "order_intents", BUY_OR_RECOVER)).find((i) => n(i.attempt) === 1)?.client_order_id;
  expect(firstId, "after-intent：有第 1 号意向").toBeTruthy();
  const requery = settle.findIndex((x) => x.key === DETAIL && x.body.includes(`clientOrderId=${String(firstId)}`));
  const place = settle.findIndex((x) => x.key === PLACE);
  expect(requery, "after-intent：满 10 分钟后按第 1 号再查一次").toBeGreaterThanOrEqual(0);
  expect(place, "after-intent：settle 才下单").toBeGreaterThan(requery);
  expect(buys[0]?.get("clientOrderId"), "after-intent：下的不是第 1 号").not.toBe(firstId);
  const intents = await tradingRows(r, "order_intents", BUY_OR_RECOVER);
  expect(intents.map((i) => n(i.attempt)).sort(), "after-intent：两个尝试号").toEqual([1, 2]);
  const first = intents.find((i) => n(i.attempt) === 1);
  const second = intents.find((i) => n(i.attempt) === 2);
  expect(["reserved", "sent", "accepted", "unknown", "filled", "partial_canceled"], "after-intent：第 1 号作废（终态、没有成交）").not.toContain(String(first?.status));
  expect(fills.filter((f) => f.order_intent_id === first?.id), "after-intent：第 1 号没有成交行").toEqual([]);
  expect(second, "after-intent：第 2 号成交").toMatchObject({ status: "filled", client_order_id: buys[0]?.get("clientOrderId") });
});

test("trading:duplicate-id 交易所返回重复编号：按那个编号去查单，不换号重下", async ({ run }) => {
  await run.scenario("trading-duplicate-id");
  const buys = await orders(run, "BUY");
  expect(distinctIds(buys)).toHaveLength(1);
  expect((await tradingRows(run, "order_intents", BUY)).map((i) => i.attempt)).toEqual([1]);
  const detailQueries = (await run.requests("exchange")).filter((x) => x.key === DETAIL);
  expect(detailQueries.some((q) => q.body?.includes(`clientOrderId=${buys[0]?.get("clientOrderId")}`))).toBe(true);
  expect((await tradingRows(run, "fills", BUY_OR_RECOVER)).map((f) => f.execution_id)).toEqual(["exec-1"]);
});

test("trading:unknown-halt 下单结果查不清：5 分钟时还在查，10 分钟后全停并通知；不换号重下", async ({ run }) => {
  await run.scenario("trading-unknown-halt", { step: "buy" });
  await run.scenario("trading-unknown-halt", { step: "five-min" });
  expect(await pauseLevel(run)).toBe("none");
  await run.scenario("trading-unknown-halt", { step: "eleven-min" });
  expect(await pauseLevel(run)).toBe("all");
  expect(await halts(run, BUY_OR_RECOVER)).toHaveLength(1);
  expect((await notes(run, BUY_OR_RECOVER)).length).toBeGreaterThan(0);
  expect(distinctIds(await orders(run, "BUY"))).toHaveLength(1);
  expect((await tradingRows(run, "order_intents", BUY)).map((i) => i.status)).toEqual(["unknown"]);
});

test("trading:partial 部分成交 10 股后撤单，撤单途中又成交 15 股：账本等于实际成交 25 股；剩余金额下个交易日用新的尝试号继续买 7 股", async ({ run }) => {
  await run.scenario("trading-partial", { step: "place" });
  await run.scenario("trading-partial", { step: "followup" });
  expect(total(await tradingRows(run, "fills", BUY_OR_RECOVER), "quantity")).toBe(25);
  expect(n((await ledger(run, "owner")).shares)).toBe(25);
  expect((await tradingRows(run, "order_intents", BUY)).map((i) => i.status)).toEqual(["partial_canceled"]);
  // 地基返修 a5 F17：部分成交的资金账本也要对：1000 − 25 × 3.05 − 0.13 = 923.62，按成交行的价格和订单级手续费算。
  const dayOne = await tradingRows(run, "fills", BUY_OR_RECOVER);
  const dayOneFee = total(await tradingRows(run, "order_intents", BUY), "fee");
  expect(usd(dayOneFee)).toBe("0.13");
  expect(usd((await ledger(run, "owner")).available)).toBe("923.62");
  expect(usd(1000 - cost(dayOne) - dayOneFee)).toBe("923.62");
  await run.scenario("trading-partial", { step: "next-day" });
  const buys = await orders(run, "BUY");
  expect(distinctIds(buys)).toHaveLength(2);
  // 100 − 25 × 3.05 − 0.13 = 23.62；(23.62 − 0.50) ÷ 3.06 向下取整 = 7。
  expect(n(buys[1]?.get("quantity"))).toBe(7);
  expect(total(await tradingRows(run, "fills", BUY_OR_RECOVER), "quantity")).toBe(32);
  expect((await tradingRows(run, "order_intents", BUY)).map((i) => i.attempt).sort()).toEqual([1, 2]);
  const allFills = await tradingRows(run, "fills", BUY_OR_RECOVER);
  const allFees = total(await tradingRows(run, "order_intents", BUY), "fee");
  const after = await ledger(run, "owner");
  expect(n(after.shares)).toBe(32);
  expect(usd(after.available)).toBe(usd(1000 - cost(allFills) - allFees));
});

test("trading:cap 累计含试单和手续费：恰好等于上限（1000，以及发起人 1000 加跟投 500 的 1500）可以买；差 0.01 少一股；不足 1 股不买；重试的手续费计入；未到账的卖出款不能用", async ({ run }) => {
  const qty = (scenario: string, variant?: string) => capRun(run, scenario, variant);

  expect(await qty("trading-cap", "exact")).toMatchObject({ count: 1, quantity: 32 });
  expect(await qty("trading-cap-followers")).toMatchObject({ count: 1, quantity: 32 });
  expect(await qty("trading-cap", "one-cent-short")).toMatchObject({ count: 1, quantity: 31 });
  const dust = await qty("trading-cap", "dust");
  expect(dust.count).toBe(0);
  expect(dust.reason).not.toBe("");
  expect(await qty("trading-cap", "retry-fees")).toMatchObject({ count: 1, quantity: 31 });
  // 已到账可用 50.00，未到账 300.00：(50.00 − 0.50) ÷ 3.06 向下取整 = 16。
  expect(await qty("trading-cap", "unsettled")).toMatchObject({ count: 1, quantity: 16 });
  // 地基返修收尾（a6 F9）：买得起 32 股、但 97.92 低于交易规则的最低下单金额 100：不下单，写明原因（plan 2.1、4.5）。
  const belowMin = await qty("trading-cap", "below-min-notional");
  expect(belowMin).toMatchObject({ count: 0 });
  expect(belowMin.reason).not.toBe("");
});

test("trading:guards 时段外、休市、半日市下午、报价过期、价差过大、两边偏离，各自不下单并写明原因；报价恢复后当天能重试，但一天最多一张买单", async ({ run }) => {
  const reasons: Record<string, string> = {};
  for (const variant of ["before-open", "holiday", "half-day-afternoon", "stale-quote", "wide-spread", "sources-apart"]) {
    const r = await run.child(variant);
    await r.scenario("trading-guards", { variant });
    reasons[variant] = await refused(r, "trading.buy");
  }
  expect(Object.values(reasons).filter((x) => x !== "")).toHaveLength(6);
  const retry = await run.child("retry");
  await retry.scenario("trading-guards", { variant: "retry-same-day", step: "stale" });
  expect(await orders(retry, "BUY")).toEqual([]);
  expect(String((await retry.jobIn("stale", "trading.buy")).reason ?? "")).not.toBe("");
  await retry.scenario("trading-guards", { variant: "retry-same-day", step: "recovered" });
  expect(await orders(retry, "BUY")).toHaveLength(1);
  await retry.scenario("trading-guards", { variant: "retry-same-day", step: "second" });
  expect(await orders(retry, "BUY")).toHaveLength(1);
  expect(String((await retry.jobIn("second", "trading.buy")).reason ?? "")).not.toBe("");
});

test("trading:stale-evidence 昨晚决定买入，09:59 出现还没判断的新披露、扫描已过 30 分钟或没读全：交易所没有收到下单请求，写明原因", async ({ run }) => {
  const reasons: string[] = [];
  for (const variant of ["new-disclosure", "scan-old", "not-read"]) {
    const r = await run.child(variant);
    await r.scenario("trading-stale-evidence", { variant });
    reasons.push(await refused(r, "trading.buy"));
    expect(await tradingRows(r, "order_intents", ANY), variant).toEqual([]);
  }
  expect(reasons.filter((x) => x !== "")).toHaveLength(3);
});

test("trading:paused 停买时买入被拒而已确认的卖出能执行；全停或有未处理的暂停指令时买卖都被拒", async ({ run }) => {
  const buyPaused = await run.child("buy-paused");
  await buyPaused.scenario("trading-paused", { variant: "buy-paused" });
  expect(await orders(buyPaused, "BUY")).toEqual([]);
  expect(await orders(buyPaused, "SELL")).toHaveLength(1);
  for (const variant of ["all-paused", "pending-pause"]) {
    const r = await run.child(variant);
    await r.scenario("trading-paused", { variant });
    expect(await orders(r), variant).toEqual([]);
    expect(String((await r.job("trading.sell")).reason ?? ""), variant).not.toBe("");
  }
});

test("trading:permissions 密钥没绑定 IP，或提现、内部划转、万向划转、杠杆、合约任一打开：拒绝下单并通知", async ({ run }) => {
  const checked: string[] = [];
  for (const variant of ["no-ip", "withdrawals", "internal-transfer", "universal-transfer", "margin", "futures"]) {
    const r = await run.child(variant);
    await r.scenario("trading-permissions", { variant });
    expect(await refused(r, "trading.buy"), variant).not.toBe("");
    expect((await notes(r, BUY_OR_RECOVER)).length, variant).toBeGreaterThan(0);
    checked.push(variant);
  }
  expect(checked).toHaveLength(6);
});

test("trading:mismatch 余额与账本相差 0.01 不停；相差 0.03，超过每单 0.02 的允许误差：全停", async ({ run }) => {
  const within = await run.child("within");
  await within.scenario("trading-mismatch", { variant: "within-tolerance" });
  expect(await pauseLevel(within)).toBe("none");
  const over = await run.child("over");
  await over.scenario("trading-mismatch", { variant: "over-tolerance" });
  expect(await pauseLevel(over)).toBe("all");
  expect(await halts(over, RECONCILE)).toHaveLength(1);
  expect((await notes(over, RECONCILE)).length).toBeGreaterThan(0);
});

test("trading:token-found 余额里出现代币，或有新的公司行动记录：全停", async ({ run }) => {
  for (const variant of ["token", "corp-action"]) {
    const r = await run.child(variant);
    await r.scenario("trading-token-found", { variant });
    expect(await pauseLevel(r), variant).toBe("all");
    expect(await halts(r, RECONCILE), variant).toHaveLength(1);
  }
  const ca = await run.child("ca-row");
  await ca.scenario("trading-token-found", { variant: "corp-action" });
  expect((await tradingRows(ca, "corp_actions", RECONCILE)).map((c) => c.external_id)).toEqual(["ca-1"]);
});

test("trading:two-failures 连续两个交易日下单都被拒：第一次不停，第二次全停并通知", async ({ run }) => {
  await run.scenario("trading-two-failures", { step: "first" });
  expect(await pauseLevel(run)).toBe("none");
  await run.scenario("trading-two-failures", { step: "second" });
  expect(await pauseLevel(run)).toBe("all");
  expect(await halts(run, BUY)).toHaveLength(1);
  expect((await notes(run, BUY)).length).toBeGreaterThan(0);
  expect(distinctIds(await orders(run, "BUY"))).toHaveLength(2);
});

test("trading:shadow watch 和 shadow 模式下条件齐备：只记录本来会下的单（限价 3.06、32 股），交易所没有收到下单请求", async ({ run }) => {
  for (const variant of ["watch", "shadow"]) {
    const r = await run.child(variant);
    await r.scenario("trading-shadow", { variant });
    expect(await orders(r), variant).toEqual([]);
    expect(await tradingRows(r, "order_intents", ANY), variant).toEqual([]);
    const would = (await r.job("trading.buy")).details.wouldPlace as Row | undefined;
    expect({ side: would?.side, limitPrice: n(would?.limitPrice), quantity: n(would?.quantity) }, variant).toEqual({ side: "BUY", limitPrice: 3.06, quantity: 32 });
  }
});

test("trading:trial 没有任何买入信号也能试单：买入含手续费不超过 30 USDC，只卖自己买的数量，到账后状态为通过；重启、再跑都不会再试一次", async ({ run }) => {
  await run.scenario("trading-trial");
  const buys = await orders(run, "BUY");
  const sells = await orders(run, "SELL");
  expect(buys).toHaveLength(1);
  expect(n(buys[0]?.get("price")) * n(buys[0]?.get("quantity")) + 0.5).toBeLessThanOrEqual(30);
  expect(sells).toHaveLength(1);
  expect(n(sells[0]?.get("quantity"))).toBe(8);
  const [trial] = await run.rows("trial_runs");
  expect(trial).toMatchObject({ status: "passed" });
  expect(byTrading(await run.rows("order_intents"), TRIAL).map((i) => i.purpose).sort()).toEqual(["trial-buy", "trial-sell"]);
  expect(await stepKeys(run, "trading-trial", "again")).not.toContain(PLACE);
});

test("trading:trial-partial 试单只买到 5 股：撤掉剩余，按 5 股卖；卖不完第二天继续卖剩下的；3 天后仍没完成，记失败并全停", async ({ run }) => {
  await run.scenario("trading-trial-partial");
  const sells = await orders(run, "SELL");
  expect(sells.map((p) => n(p.get("quantity")))).toEqual([5, 3, 3]);
  expect(distinctIds(sells)).toHaveLength(3);
  const [trial] = await run.rows("trial_runs");
  expect(trial).toMatchObject({ status: "failed" });
  expect(await pauseLevel(run)).toBe("all");
  expect(await halts(run, TRIAL)).toHaveLength(1);
  expect(await stepKeys(run, "trading-trial-partial", "sell-day-4")).not.toContain(PLACE);
});

test("trading:trial-gate 试单失败或还没开始：三档买入都被拒，写明原因", async ({ run }) => {
  // 地基返修 a5 F14（R3 F7）：先锋仓、确认仓、升级仓各有一个变体，试单失败、没开始两种状态都覆盖；被拒的决策要真的覆盖到三档。
  const tiers = new Set<string>();
  for (const variant of ["failed", "not-started", "failed-confirm", "failed-upgrade", "not-started-confirm", "not-started-upgrade"]) {
    const r = await run.child(variant);
    await r.scenario("trading-trial-gate", { variant });
    expect(await refused(r, "trading.buy"), variant).not.toBe("");
    expect(await tradingRows(r, "order_intents", ANY), variant).toEqual([]);
    for (const d of (await r.rows("decisions")).filter((x) => x.conclusion === "buy")) tiers.add(String(d.tier));
  }
  expect([...tiers].sort()).toEqual(["confirm", "scout-1", "upgrade"]);
});

test("trading:sell-confirmed 有效确认：按确认的 32 股卖出一次，限价不低于价格下限 2.94；再跑不会卖第二次", async ({ run }) => {
  await run.scenario("trading-sell-confirmed");
  const sells = await orders(run, "SELL");
  expect(sells).toHaveLength(1);
  expect(n(sells[0]?.get("quantity"))).toBe(32);
  expect(n(sells[0]?.get("price"))).toBeGreaterThanOrEqual(2.94);
  const [intent] = (await tradingRows(run, "order_intents", SELL)).filter((i) => i.side === "SELL");
  expect(intent).toMatchObject({ purpose: "sell", proposal_id: (await run.read()).refs["@proposal"] });
  // 第 8 轮审查 F4：plan 4.5 要的是"成交价不低于价格下限"，原来只核对了发单限价和卖后股数——低于下限的成交被记账也能过。
  // 这张卖单在账上的成交（fills，挂在这条意向上，由卖出或恢复任务写入）：只有交易所回的那一笔 exec-sell，32 股，价格就是实际成交价 2.98，不低于确认的下限 2.94；
  // 再跑（again 一步）不多记一笔。
  const sellFills = producedBy(await run.rows("fills"), (f) => f.order_intent_id === intent?.id, SELL_OR_RECOVER, "确认卖出的成交");
  expect(sellFills.map((f) => [f.execution_id, n(f.quantity), n(f.price)])).toEqual([["exec-sell", 32, 2.98]]);
  for (const f of sellFills) expect(n(f.price), String(f.execution_id)).toBeGreaterThanOrEqual(2.94);
  expect((await run.rows("sell_proposals"))[0]).toMatchObject({ status: "used" });
  expect(n((await ledger(run, "owner")).shares)).toBe(0);
});

test("trading:pool-allocation 合并仓位：发起人 1000、跟投人 A 500，买入 99 股、手续费 0.50；A 33 股、手续费 0.17，发起人 66 股、0.33；合计等于这笔成交", async ({ run }) => {
  await run.scenario("trading-pool", { step: "buy" });
  const buys = await orders(run, "BUY");
  expect(buys).toHaveLength(1);
  expect(n(buys[0]?.get("quantity"))).toBe(99);
  const back = await run.read();
  const alloc = byTrading(back.tables.follow_allocations ?? [], BUY_OR_RECOVER);
  const a = alloc.find((x) => x.holder === back.refs["@follower-a"]);
  const owner = alloc.find((x) => x.holder === "owner");
  expect({ shares: n(a?.shares), fee: usd(a?.fee) }).toEqual({ shares: 33, fee: "0.17" });
  expect({ shares: n(owner?.shares), fee: usd(owner?.fee) }).toEqual({ shares: 66, fee: "0.33" });
  expect(total(alloc, "shares")).toBe(99);
  expect(usd(total(alloc, "fee"))).toBe("0.50");
  expect(alloc.every((x) => x.fill_id === "exec-pool")).toBe(true);
  expect(n((await ledger(run, "@follower-a")).shares)).toBe(33);
  expect(n((await ledger(run, "owner")).shares)).toBe(66);

  // 地基返修 a5 F15（R3 F8）：确认过的卖出按同样办法分摊（plan 4.5、2.5"跟投人的份额按比例一起卖"、2.9）：
  // 一张确认卖单、一笔成交；股数和订单级手续费按名下 33 : 66 用最大余数法分给 A 和发起人，合计等于这笔成交；持有人账本的股数随之减少。
  await run.scenario("trading-pool", { step: "sell" });
  const sells = await orders(run, "SELL");
  expect(sells).toHaveLength(1);
  const after = await run.read();
  const sellIntents = producedBy(after.tables.order_intents ?? [], (i) => i.side === "SELL", SELL, "确认卖单");
  expect(sellIntents).toHaveLength(1);
  expect(sellIntents[0]).toMatchObject({ purpose: "sell", status: "filled", client_order_id: sells[0]?.get("clientOrderId") });
  const sellFills = producedBy(after.tables.fills ?? [], (f) => f.order_intent_id === sellIntents[0]?.id, SELL_OR_RECOVER, "确认卖出的成交");
  expect(sellFills).toHaveLength(1);
  const sold = total(sellFills, "quantity");
  expect(sold).toBe(n(sells[0]?.get("quantity")));
  const sellAlloc = producedBy(allocationsOf(after.tables.follow_allocations ?? [], sellFills), () => true, SELL_OR_RECOVER, "确认卖出的分摊");
  const [aShares, ownerShares] = largestRemainder(sold, [33, 66], 1);
  const [aFee, ownerFee] = largestRemainder(n(sellIntents[0]?.fee), [33, 66], 0.01);
  const sa = sellAlloc.find((x) => x.holder === after.refs["@follower-a"]);
  const so = sellAlloc.find((x) => x.holder === "owner");
  expect(sellAlloc).toHaveLength(2);
  // E1b 返修（l2，G-g1-04，发起人批准的最小勘误）：卖出的分摊股数记负数（docs/wiring.md"场景约定·合并仓位分摊"与 W-28
  // holderAllocation：卖出分摊合计等于成交股数的负值）；成交数量为正、手续费为正，绝对值仍按 33 : 66 的最大余数法核对。
  expect({ shares: n(sa?.shares), fee: usd(sa?.fee) }).toEqual({ shares: 0 - (aShares ?? 0), fee: usd(aFee) });
  expect({ shares: n(so?.shares), fee: usd(so?.fee) }).toEqual({ shares: 0 - (ownerShares ?? 0), fee: usd(ownerFee) });
  expect(sold).toBeGreaterThan(0);
  expect(total(sellAlloc, "shares")).toBe(0 - sold);
  expect(usd(total(sellAlloc, "fee"))).toBe(usd(sellIntents[0]?.fee));
  expect(n((await ledger(run, "@follower-a")).shares)).toBe(33 - (aShares ?? 0));
  expect(n((await ledger(run, "owner")).shares)).toBe(66 - (ownerShares ?? 0));
});

test("trading:redeem-sell A 的赎回已核验、名下 33 股：参考价 3.00 时限价 2.94 卖 33 股，不碰发起人的份额；当天只卖出 20 股，第二天参考价 3.01、限价 2.95 卖剩下的 13 股；3 个交易日仍没卖完就停下并通知", async ({ run }) => {
  await run.scenario("trading-redeem-sell");
  const sells = await orders(run, "SELL");
  expect(sells.map((p) => [n(p.get("price")), n(p.get("quantity"))])).toEqual([[2.94, 33], [2.95, 13]]);
  const redemption = (await run.read()).refs["@redeem-a"];
  expect((await tradingRows(run, "order_intents", REDEEM)).filter((i) => i.purpose === "redeem-sell").map((i) => i.redemption_id)).toEqual([redemption, redemption]);
  expect(n((await ledger(run, "@follower-a")).shares)).toBe(0);
  expect(n((await ledger(run, "owner")).shares)).toBe(66);
  const never = await run.child("never");
  await never.scenario("trading-redeem-sell", { variant: "never-fills" });
  expect(await orders(never, "SELL")).toHaveLength(3);
  expect((await notes(never, REDEEM)).length).toBeGreaterThan(0);
  expect(await stepKeys(never, "trading-redeem-sell", "day-4")).not.toContain(PLACE);
});

test("trading:lock-wait 先锋仓条件齐备，但跟投已截止、快照读不到、或批准过跟投人却没有快照：交易所都没有收到下单请求，写明原因；从来没有跟投人时照常按 1000 下单", async ({ run }) => {
  for (const variant of ["closed", "unreadable", "no-snapshot"]) {
    const r = await run.child(variant);
    await r.scenario("trading-lock-wait", { variant });
    expect(await refused(r, "trading.buy"), variant).not.toBe("");
  }
  const ownerOnly = await run.child("owner-only");
  await ownerOnly.scenario("trading-lock-owner-only");
  const buys = await orders(ownerOnly, "BUY");
  expect(buys.map((p) => n(p.get("quantity")))).toEqual([32]);
});

test("trading:follow-chain 只预置起点和外部 Mock：认领、转入子账户、截止冻结、买入分摊、赎回、卖出、付款单，每一步都由真实板块代码写入；重跑没有第二笔成交、第二张付款单", async ({ page, run }) => {
  // 第五轮审查 F2 改正（发起人 2026-12-29 改定"现在就改"，计划 4.5"只预置起点和外部 Mock"）：原来场景在中途直接预置跟投登记、
  // "已转入子账户"指令和动态码、赎回和一次性编号，验不到这些业务入口；现在场景只预置起点，用例经 docs/wiring.md 的
  // W-35（POST /api/follow/claims）、W-36（POST /api/commands）、W-37（POST /api/follow/redemptions）提交，其余断言不变。
  // 固定时钟的场景里，指令和赎回的提交时刻是最近跑完那一步的时钟（src/lib/contracts/web-clock.ts），动态码和签名时间都按这一刻算。
  const SCENARIO = "trading-follow-chain";
  const step = (name: string) => run.scenario(SCENARIO, { step: name });
  const as = async (identity: "owner" | "follower") => {
    await page.context().clearCookies();
    await run.login(identity);
  };
  await step("start");
  await as("follower");
  const claimRes = await page.request.post("/api/follow/claims", { data: { chainId: 8453, amount: "500.00", payoutAddress: "0x00000000000000000000000000000000000000c3" }, failOnStatusCode: false });
  expect(claimRes.status(), await claimRes.text()).toBe(201);
  const claimId = String(((await claimRes.json()) as Row).claimId ?? "");
  expect(claimId).not.toBe("");
  await step("claim");
  await as("owner");
  // claim 步的时钟 2027-02-01T16:30:00Z 就是这条指令的提交时刻；动态码取这一刻的（场景 data.totpSecret 与 e2e/support/totp.ts 同一个合成密钥）。
  const movedInAt = Date.parse("2027-02-01T16:30:00.000Z");
  const movedInRes = await page.request.post("/api/commands", {
    data: { kind: "moved-in", target: claimId, payload: { claimId, binanceTxId: "0xd7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7d7" }, code: code((movedInAt - Date.now()) / 1000) },
    failOnStatusCode: false,
  });
  expect(movedInRes.status(), await movedInRes.text()).toBe(202);
  const movedInId = String(((await movedInRes.json()) as Row).commandId ?? "");
  expect(movedInId).not.toBe("");
  for (const name of ["moved-in", "decide", "freeze"]) await step(name);
  // E1b 第二轮返修（l2，G2-g1-01，发起人照推荐批准的锁定勘误）：plan 2.9"快照带版本号，有人赎回后写一个新版本，旧版本保留，
  // 每笔成交记下用的是哪个版本"，follow:redeem-cash 也要求赎回后当前快照由 follow.redemptions 写。原来在流程结束（赎回之后）
  // 要求当前快照仍是 follow.lock 写的 1500.00，和这两处冲突；这几条断言原样移到冻结之后核对，流程结束时改核对新旧两个版本（见下）。
  const frozenLock = ((await run.rows("follow_locks")) as Row[]).find((l) => l.is_current === true);
  expect(frozenLock).toMatchObject({ state: "frozen", produced_by: "follow.lock" });
  expect(usd(frozenLock?.total_principal)).toBe("1500.00");
  for (const name of ["buy", "redeem-open"]) await step(name);
  await as("follower");
  // redeem-open 步的时钟 2027-03-01T15:00:30Z 是提交时刻；签名时间早 30 秒，在 5 分钟以内。
  // 跟投人 A 的签名专用钱包（场景预置的批准名单登记的就是这个地址；公开的开发链测试私钥，见 src/lib/follow/mock-wallet.ts）。
  const signer = Object.values(MOCK_SIGNERS).find((x) => x.address === "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
  expect(signer).toBeDefined();
  const account = privateKeyToAccount(signer?.privateKey ?? "0x");
  const message = { appId: MOCK_PRIVY_APP_ID, signer: account.address as string, nonce: "nonce-chain-0001", signedAt: "2027-03-01T15:00:00Z" };
  const redeemRes = await page.request.post("/api/follow/redemptions", { data: { chainId: 8453, message, signature: await account.signTypedData(redeemTypedData(8453, message)) }, failOnStatusCode: false });
  expect(redeemRes.status(), await redeemRes.text()).toBe(201);
  const redemptionId = String(((await redeemRes.json()) as Row).redemptionId ?? "");
  expect(redemptionId).not.toBe("");
  for (const name of ["redeem", "redeem-sell", "settle"]) await step(name);
  const locksBeforeRerun = ((await run.rows("follow_locks")) as Row[]).length;
  await step("rerun");

  const back = await run.read();
  const t = back.tables;
  const a = back.refs["@follower-a"];
  // 经入口写下的行：网页写的是 <板块>.web，场景没有预置（docs/wiring.md"场景约定·谁写的"）。
  expect((t.follow_claims ?? []).map((c) => [c.id, c.produced_by])).toEqual([[claimId, "follow.web"]]);
  expect((t.commands ?? []).find((c) => c.id === movedInId)).toMatchObject({ kind: "moved-in", produced_by: "console.web", target: claimId });
  expect((t.redemptions ?? []).find((r) => r.id === redemptionId)).toMatchObject({ trigger_kind: "self", produced_by: "follow.web", nonce: "nonce-chain-0001" });
  expect((t.redeem_nonces ?? []).map((x) => [x.nonce, x.produced_by])).toEqual([["nonce-chain-0001", "follow.web"]]);
  for (const table of ["follow_claims", "commands", "command_secrets", "redemptions", "redeem_nonces"]) expect((t[table] ?? []).filter((r) => r.produced_by === "fixture"), table).toEqual([]);
  expect(["confirmed", "moved_in"]).toContain(String((t.follow_claims ?? []).find((c) => c.id === claimId)?.status));
  expect((t.follow_deposits ?? []).filter((d) => d.produced_by === "follow.commands").map((d) => d.status)).toEqual(["credited"]);
  expect((t.commands ?? []).find((c) => c.id === movedInId)).toMatchObject({ verify_status: "verified", exec_status: "done" });
  // E1b 第二轮返修（l2，G2-g1-01，勘误）：冻结时那一版（follow.lock 写，1500.00）还在、已不是当前版本，内容不变；
  // A 赎回后当前版本由 follow.redemptions 写，版本号更大，剩余锁定总本金 1000.00（只剩发起人）；重跑不再写快照。
  const oldLock = (t.follow_locks ?? []).find((l) => l.id === frozenLock?.id);
  expect(oldLock).toMatchObject({ state: "frozen", produced_by: "follow.lock", is_current: false, version: frozenLock?.version });
  expect(usd(oldLock?.total_principal)).toBe("1500.00");
  const lock = (t.follow_locks ?? []).find((l) => l.is_current === true);
  expect(lock).toMatchObject({ produced_by: "follow.redemptions" });
  expect(n(lock?.version)).toBeGreaterThan(n(frozenLock?.version));
  expect(usd(lock?.total_principal)).toBe("1000.00");
  expect((t.follow_locks ?? []).filter((l) => l.is_current === true)).toHaveLength(1);
  expect(t.follow_locks ?? []).toHaveLength(locksBeforeRerun);
  // 地基返修 a5 F10（R3 F4）：先按业务对象分开（买单、赎回卖单；买入分摊、卖出分摊），再分别核对各自的 produced_by。
  const intents = byTrading(t.order_intents ?? [], [...BUY, ...REDEEM]);
  const buyIntents = producedBy(intents, (i) => i.purpose === "buy", BUY, "买单");
  expect(buyIntents).toHaveLength(1);
  const redeemSell = producedBy(intents, (i) => i.purpose === "redeem-sell", REDEEM, "赎回卖单");
  expect(redeemSell).toHaveLength(1);
  expect(redeemSell[0]?.produced_by).toBe("trading.redeem-sell");
  expect(intents).toHaveLength(2);
  const buyFills = producedBy(t.fills ?? [], (f) => f.order_intent_id === buyIntents[0]?.id, BUY_OR_RECOVER, "买入成交");
  const sellFills = producedBy(t.fills ?? [], (f) => f.order_intent_id === redeemSell[0]?.id, REDEEM_OR_RECOVER, "赎回卖出成交");
  expect(buyFills.length).toBeGreaterThan(0);
  expect(sellFills.length).toBeGreaterThan(0);
  const pool = producedBy(allocationsOf(t.follow_allocations ?? [], buyFills), () => true, BUY_OR_RECOVER, "买入分摊");
  expect(pool.find((x) => x.holder === a)).toMatchObject({ produced_by: "trading.buy" });
  expect(n(pool.find((x) => x.holder === a)?.shares)).toBe(33);
  // E1b 第二轮返修（l2，G2-g1-01）：买入在赎回之前，分摊记的是冻结时那一版快照（plan 2.9"每笔成交记下用的是哪个版本"）。
  expect(pool.map((x) => n(x.lock_version))).toEqual(pool.map(() => n(frozenLock?.version)));
  // 赎回卖出只卖 A 名下的，分摊全部记在 A 名下，合计等于这笔卖出（plan 2.9、4.5）。
  const sellPool = producedBy(allocationsOf(t.follow_allocations ?? [], sellFills), () => true, REDEEM_OR_RECOVER, "赎回卖出分摊");
  expect(sellPool.length).toBeGreaterThan(0);
  expect(sellPool.every((x) => x.holder === a)).toBe(true);
  // E1b 返修（l2，G-g1-04，发起人批准的最小勘误）：赎回卖出的分摊股数为负（docs/wiring.md"场景约定·赎回卖出"），
  // 绝对值合计等于这笔卖出的成交数量（成交数量为正）；A 名下只剩买入的 33 股减去卖掉的，发起人的 66 股不动。
  expect(sellPool.every((x) => n(x.shares) < 0)).toBe(true);
  expect(total(sellFills, "quantity")).toBeGreaterThan(0);
  expect(total(sellPool, "shares")).toBe(0 - total(sellFills, "quantity"));
  const ownerBought = pool.find((x) => x.holder === "owner");
  expect(n(ownerBought?.shares)).toBeGreaterThan(0);
  expect(n((await ledger(run, "owner")).shares)).toBe(n(ownerBought?.shares));
  const payouts = (t.payouts ?? []).filter((p) => p.kind === "redemption");
  expect(payouts).toHaveLength(1);
  expect(payouts[0]?.produced_by).toBe("follow.payouts");
  expect((t.fills ?? []).filter((f) => f.produced_by === "fixture")).toEqual([]);
  expect(new Set((t.fills ?? []).map((f) => f.execution_id)).size).toBe((t.fills ?? []).length);
  expect(await orders(run, "BUY")).toHaveLength(1);
  expect(await orders(run, "SELL")).toHaveLength(1);
  expect(await stepKeys(run, "trading-follow-chain", "rerun")).not.toContain(PLACE);
});

test("trading:redeem-guard 没有核验过的赎回、要卖的超过 A 名下股数、全停、账实不符、有未了结订单：交易所都没有收到下单请求，写明原因；只有停买时照常卖", async ({ run }) => {
  for (const variant of ["unverified", "all-paused", "mismatch", "open-order"]) {
    const r = await run.child(variant);
    await r.scenario("trading-redeem-guard", { variant });
    expect(await refused(r, "trading.redeem-sell", "SELL"), variant).not.toBe("");
  }
  const over = await run.child("over");
  await over.scenario("trading-redeem-guard-over");
  expect(await refused(over, "trading.redeem-sell", "SELL")).not.toBe("");
  const buyPaused = await run.child("buy-paused");
  await buyPaused.scenario("trading-redeem-guard", { variant: "buy-paused" });
  expect((await orders(buyPaused, "SELL")).map((p) => n(p.get("quantity")))).toEqual([33]);
});

test("trading:sell-denied 没有确认、确认过期、已用过、跌破确认价的 98%：都不卖；恰好 98% 可以卖，再低 0.01 就作废并重新询问；上涨照常卖", async ({ run }) => {
  const sold = async (variant: string) => {
    const r = await run.child(variant);
    await r.scenario("trading-sell-denied", { variant });
    return { r, count: (await orders(r, "SELL")).length };
  };
  for (const variant of ["no-confirmation", "expired", "used"]) {
    const { r, count } = await sold(variant);
    expect(count, variant).toBe(0);
    expect(String((await r.job("trading.sell")).reason ?? ""), variant).not.toBe("");
  }
  // 第 8 轮审查 F4 举一反三：能卖的两种（恰好 98%、上涨）同样核对账上的成交——只有交易所回的那一笔、32 股、价格不低于确认的下限 2.94（plan 4.5、2.7）。
  const soldAbove = async (variant: string, price: number) => {
    const { r, count } = await sold(variant);
    expect(count, variant).toBe(1);
    const [intent] = producedBy(await r.rows("order_intents"), (i) => i.side === "SELL", SELL, `${variant} 的卖单`);
    const own = producedBy(await r.rows("fills"), (f) => f.order_intent_id === intent?.id, SELL_OR_RECOVER, `${variant} 的成交`);
    expect(own.map((f) => [f.execution_id, n(f.quantity), n(f.price)]), variant).toEqual([["exec-sell", 32, price]]);
    for (const f of own) expect(n(f.price), variant).toBeGreaterThanOrEqual(2.94);
  };
  await soldAbove("at-98", 2.98);
  const below = await sold("below-98");
  expect(below.count).toBe(0);
  const belowBack = await below.r.read();
  const stale = (belowBack.tables.sell_proposals ?? []).find((p) => p.id === belowBack.refs["@proposal"]);
  expect(["void", "expired"]).toContain(String(stale?.status));
  // 地基返修 a5 F19：作废之后要"重新生成建议再问"（plan 2.6）：有一条新的、待处理的同档建议，由这次卖出任务写入。
  const fresh = (belowBack.tables.sell_proposals ?? []).filter((p) => p.id !== belowBack.refs["@proposal"]);
  expect(fresh.map((p) => [p.status, p.produced_by, p.tier])).toEqual([["open", "trading.sell", stale?.tier]]);
  await soldAbove("price-up", 3.19);
});

test("trading:expiry 授权到期（2030-01-01 起）后买入被拒；确认过的卖出仍可执行；到期触发的赎回卖出照常执行", async ({ run }) => {
  await run.scenario("trading-expiry");
  expect(await orders(run, "BUY")).toEqual([]);
  expect(String((await run.jobIn("buy", "trading.buy")).reason ?? "")).not.toBe("");
  const intents = await tradingRows(run, "order_intents", EXPIRY);
  const purposes = intents.map((i) => i.purpose).sort();
  expect(purposes).toEqual(["redeem-sell", "sell"]);
  const sells = await orders(run, "SELL");
  expect(sells).toHaveLength(2);
  // 地基返修 a5 F13（R3 F6）：确认卖出和赎回卖出是两条独立的路径：两张单编号不同，各有自己的成交，成交编号不重复。
  expect(distinctIds(sells)).toHaveLength(2);
  const fills = (await run.read()).tables.fills ?? [];
  const executions: string[] = [];
  for (const [purpose, tasks] of [["sell", SELL_OR_RECOVER], ["redeem-sell", REDEEM_OR_RECOVER]] as const) {
    const [intent] = producedBy(intents, (i) => i.purpose === purpose, purpose === "sell" ? SELL : REDEEM, purpose);
    const own = producedBy(fills, (f) => f.order_intent_id === intent?.id, tasks, `${purpose} 的成交`);
    expect(own.length, purpose).toBeGreaterThan(0);
    executions.push(...own.map((f) => String(f.execution_id)));
  }
  // 第 8 轮审查 F4 举一反三：到期后照常执行的确认卖出，账上的成交价同样不低于确认的下限 2.94（plan 4.5）。
  const confirmedSell = intents.filter((i) => i.purpose === "sell").map((i) => i.id);
  const confirmedPrices = fills.filter((f) => confirmedSell.includes(f.order_intent_id)).map((f) => n(f.price));
  expect(confirmedPrices.length).toBeGreaterThan(0);
  expect(confirmedPrices.filter((p) => p < 2.94)).toEqual([]);
  expect(new Set(executions).size).toBe(executions.length);
});

test("trading:restore 从缺一笔成交的备份恢复：对账发现差异，保持全停", async ({ run }) => {
  await run.scenario("trading-restore");
  expect(await pauseLevel(run)).toBe("all");
  expect(await orders(run)).toEqual([]);
  expect(String((await run.job("trading.reconcile")).reason ?? "")).not.toBe("");
});

test("trading:full-chain 从一份新披露开始，经取数、行情、判断、买入到通知，全部由真实板块代码完成，只有外部服务是 Mock；重跑没有第二笔成交", async ({ run }) => {
  await run.scenario("trading-full-chain");
  const t = (await run.read()).tables;
  const by = (table: string, job: string) => (t[table] ?? []).filter((r) => r.produced_by === job);
  expect(by("disclosures", "disclosures.scan")).toHaveLength(1);
  expect(by("facts", "facts.extract").length).toBeGreaterThan(0);
  expect(by("price_readings", "prices.daily").length).toBeGreaterThan(0);
  expect(by("decisions", "rules.decide").map((d) => d.conclusion)).toEqual(["buy"]);
  expect(by("order_intents", "trading.buy")).toHaveLength(1);
  expect(by("fills", "trading.buy")).toHaveLength(1);
  expect((t.fills ?? []).filter((f) => f.produced_by === "fixture")).toEqual([]);
  // 地基返修 a5 F16：不论哪个任务写的，全程（含重跑）只有一笔成交。
  expect((t.fills ?? []).map((f) => f.produced_by)).toEqual(["trading.buy"]);
  const tradeNotes = by("notifications", "trading.buy");
  expect(tradeNotes.length).toBeGreaterThan(0);
  // 通知要真的投递出去：这次买入写的通知里有已发的，每条已发的恰好有一次 notify.deliver 写的"已发出"尝试（重跑不重发），Mock 发信也收到了邮件。
  const sentNotes = tradeNotes.filter((x) => x.status === "sent");
  expect(sentNotes.length).toBeGreaterThan(0);
  const attempts = by("delivery_attempts", "notify.deliver");
  for (const note of sentNotes) expect(attempts.filter((d) => d.notification_id === note.id && d.outcome === "sent"), String(note.event_key)).toHaveLength(1);
  expect((await run.read()).mockLog.flatMap((x) => x.mail).length).toBeGreaterThan(0);
  expect(await orders(run, "BUY")).toHaveLength(1);
  expect(await stepKeys(run, "trading-full-chain", "rerun")).not.toContain(PLACE);
});
