import { readFileSync } from "node:fs";
import { join } from "node:path";
import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { buyLimitPrice } from "@/lib/money";
import { Deferred } from "@/lib/runner/types";
import type { Transport } from "../transport";
import { createExchange, MAX_DEPOSIT_PAGES, PRIORITY_RANK, RATE_LIMIT_PAUSE_MS } from "./index";
import { collectTrades, parseDepositConfig, parseDepositHistory, parseQuote } from "./parse";
import { testGate } from "./test-gate";

// 第二次审查（返修后）F1、F4。
describe("密钥权限核对（F1，plan 2.6 第 11 项）", () => {
  const seen: string[] = [];
  const t: Transport = async (req) => {
    seen.push(req.headers?.["X-MBX-APIKEY"] ?? "");
    return { status: 200, headers: {}, text: JSON.stringify({ ipRestrict: true }) };
  };
  const ex = createExchange(t, { real: true, keys: { readKey: "dummy-read", readSecret: "r", tradeKey: "dummy-trade", tradeSecret: "t" }, now: () => 1 });
  it("默认核对实际下单用的交易密钥；V-2 显式传 read 才用只读密钥", async () => {
    await ex.permissions();
    await ex.permissions("trade");
    await ex.permissions("read");
    expect(seen).toEqual(["dummy-trade", "dummy-trade", "dummy-read"]);
  });
});

describe("充值与提现设置（F4，plan 2.9）", () => {
  it("每条链的提现费从共享适配器读得到", () => {
    const sample = JSON.parse(readFileSync(join(process.cwd(), "e2e/fixtures/scenarios/follow-settlement.json"), "utf8")) as { mocks: { exchange: Record<string, { body: unknown }> } };
    const rows = parseDepositConfig(sample.mocks.exchange["GET /sapi/v1/capital/config/getall"]?.body);
    expect(rows[0]).toMatchObject({ network: "BASE", withdrawFee: "1.00", withdrawMultiple: "0.01" });
  });
  it("提现费不是十进制字符串时记 null", () => {
    expect(parseDepositConfig([{ coin: "USDC", networkList: [{ network: "BASE", withdrawFee: 1 }] }])[0]?.withdrawFee).toBeNull();
  });
});

describe("充值记录（第三次审查 F2，plan 2.9、W-25）", () => {
  // 充值地址也是 BD-03 要核对的字段（第四次审查 F6）：字段齐全的记录带上它。
  const ok = { id: "dep_1", amount: "499.5", coin: "USDC", network: "BASE", status: 1, txId: "0x" + "c1".repeat(32), address: "0x00000000000000000000000000000000000000b2", travelRuleStatus: 0 };
  it("字段齐全的 USDC 记录照常计入", () => {
    expect(parseDepositHistory([ok])[0]).toMatchObject({ verdict: "credit" });
  });
  it("缺充值编号、交易编号、币种或网络：待核实；不是 USDC：待核实", () => {
    expect(parseDepositHistory([{ amount: "499.5", status: 1, travelRuleStatus: 0 }])[0]).toMatchObject({ verdict: "review", reason: "missing-id-txId-coin-network" });
    for (const k of ["id", "txId", "coin", "network"] as const) {
      const row: Record<string, unknown> = { ...ok };
      delete row[k];
      expect(parseDepositHistory([row])[0]?.verdict, k).toBe("review");
    }
    expect(parseDepositHistory([{ ...ok, coin: "USDT" }])[0]).toMatchObject({ verdict: "review", reason: "not-usdc" });
  });
});

describe("公司行动分页（第三次审查 F7）", () => {
  const ex = (pages: unknown[]) => {
    let i = 0;
    return createExchange(async () => ({ status: 200, headers: {}, text: JSON.stringify(pages[Math.min(i++, pages.length - 1)]) }), { real: false });
  };
  it("只有 nextTime、没有 nextId：读不全，不返回空列表", async () => {
    expect(await ex([{ rows: [], nextTime: 123 }]).corpActions()).toEqual({ ok: false, failure: { kind: "malformed" } });
    expect(await ex([{ rows: [], nextId: "x" }]).corpActions()).toEqual({ ok: false, failure: { kind: "malformed" } });
  });
  it("没有分页信息：最后一页；两样都有：继续翻", async () => {
    expect(await ex([{ rows: [{ id: 1 }] }]).corpActions()).toEqual({ ok: true, value: [{ id: 1 }] });
    expect(await ex([{ rows: [{ id: 1 }], nextTime: 1, nextId: "a" }, { rows: [{ id: 2 }] }]).corpActions()).toEqual({ ok: true, value: [{ id: 1 }, { id: 2 }] });
  });
});

// ---- 第四次审查 F1、F2、F3、F4、F5、F6、F10、F11 ----
const ORDER = { side: "BUY" as const, price: "3.05", quantity: "32", clientOrderId: "scout-1-1-0123456789abcdef0123456789" };
const accepted = () => ({ status: 200, headers: {}, text: JSON.stringify({ status: "S", orderId: "o1" }) });

describe("发单前一刻复核暂停与锁（F1，plan 1.4、1.5）", () => {
  const counting = () => {
    const seen: string[] = [];
    const ex = createExchange(async (req) => { seen.push(req.key); return accepted(); }, { real: false });
    return { ex, seen };
  };
  it("一切正常：查过暂停、确认锁还在，才发出", async () => {
    const { ex, seen } = counting();
    const gate = testGate();
    expect(await ex.placeOrder(ORDER, gate)).toEqual({ ok: true, value: { status: "accepted", orderId: "o1" } });
    expect(gate.queries.some((q) => /system_state/.test(q))).toBe(true);
    expect(gate.queries.some((q) => /from commands/.test(q))).toBe(true);
    expect(seen).toEqual(["POST /sapi/v1/equity/order/place"]);
  });
  it("停买拦买入、不拦卖出；全停买卖都拦；有没处理的暂停指令、读不到数据库都按全停；锁丢了停发。拦下时一个请求都不发", async () => {
    const cases: Array<[Parameters<typeof testGate>[0], "BUY" | "SELL", string | null]> = [
      [{ level: "buy" }, "BUY", "paused-buy"],
      [{ level: "buy" }, "SELL", null],
      [{ level: "all" }, "SELL", "paused-all"],
      [{ pendingPause: true }, "SELL", "paused-all"],
      [{ dbDown: true }, "BUY", "paused-all"],
      [{ level: null }, "BUY", "paused-all"],
      [{ lock: false }, "SELL", "runner-lock-lost"],
    ];
    for (const [g, side, reason] of cases) {
      const { ex, seen } = counting();
      const run = ex.placeOrder({ ...ORDER, side }, testGate(g));
      if (reason === null) {
        await expect(run).resolves.toMatchObject({ ok: true });
        expect(seen, JSON.stringify(g)).toHaveLength(1);
      } else {
        await expect(run).rejects.toMatchObject({ name: "OrderBlockedError", reason });
        expect(seen, JSON.stringify(g)).toHaveLength(0);
      }
    }
  });
  it("锁的检查抛错也当作锁不在", async () => {
    const { ex, seen } = counting();
    await expect(ex.placeOrder(ORDER, { ...testGate(), ensureRunnerLock: async () => { throw new Error("synthetic"); } })).rejects.toMatchObject({ reason: "runner-lock-lost" });
    expect(seen).toHaveLength(0);
  });
});

describe("报价中间价与价差不提前舍入（F2，plan 2.1、2.6 第 8 项）", () => {
  const q = (bidPrice: string, askPrice: string) => parseQuote({ status: 200, headers: {}, text: JSON.stringify({ bidPrice, askPrice, bidQty: "1", askQty: "1" }) });
  it("2.99/3.00 的中间价是 2.995，算出的买入限价是 3.05（旧实现先舍成 3.00，得 3.06）", () => {
    expect(q("2.99", "3.00")?.mid).toBe("2.995");
    expect(buyLimitPrice(q("2.99", "3.00")?.mid as string, "4")).toBe("3.05");
  });
  it("整分的中间价仍写两位：2.99/3.01 是 3.00", () => {
    expect(q("2.99", "3.01")?.mid).toBe("3.00");
  });
  it("略超 2% 的价差不会被压到门槛内", () => {
    expect(new Decimal(q("99", "101.00001")?.spreadPct as string).gt(2)).toBe(true);
    expect(q("99", "101")?.spreadPct).toBe("2.0000");
  });
});

describe("公司行动返回不对的形状（F3，BN-17）", () => {
  const ex = (text: string) => createExchange(async () => ({ status: 200, headers: {}, text }), { real: false });
  it("HTTP 200 的 {}、null、rows 不是数组：读不全，不当成功空页", async () => {
    for (const text of ["{}", "null", "[]", JSON.stringify({ rows: null }), JSON.stringify({ rows: [null] })]) {
      expect(await ex(text).corpActions(), text).toEqual({ ok: false, failure: { kind: "malformed" } });
    }
  });
  it("rows 是空数组：真的没有公司行动", async () => {
    expect(await ex(JSON.stringify({ rows: [] })).corpActions()).toEqual({ ok: true, value: [] });
  });
});

describe("成交分页（F4，BN-15、plan 2.7、2.8）", () => {
  const row = (id: string, qty = "1", price = "3") => ({ executionId: id, qty, price });
  it("后一页的 total 变小不能覆盖前一页：不完整", () => {
    expect(collectTrades([{ total: 2, rows: [row("1")] }, { total: 1, rows: [] }])).toMatchObject({ complete: false, broken: true });
  });
  it("股数、价格不是正的十进制数，或缺成交编号：不完整", () => {
    for (const bad of [row("1", "?"), row("1", "0"), row("1", "1", "-3"), row("1", "1", "abc"), { qty: "1", price: "3" }, null]) {
      expect(collectTrades([{ total: 1, rows: [bad] }]).complete, JSON.stringify(bad)).toBe(false);
    }
  });
  it("total 缺失或不是非负整数：不完整；同一编号两次给出不同数字：不完整", () => {
    expect(collectTrades([{ rows: [row("1")] }]).complete).toBe(false);
    expect(collectTrades([{ total: 1.5, rows: [row("1")] }]).complete).toBe(false);
    expect(collectTrades([{ total: 1, rows: [row("1")] }, { total: 1, rows: [row("1", "2")] }]).complete).toBe(false);
  });
  it("正常两页取满：完整；空成交 total 0：完整", () => {
    expect(collectTrades([{ total: 2, rows: [row("1")] }, { total: 2, rows: [row("2")] }])).toEqual({ trades: [row("1"), row("2")], complete: true });
    expect(collectTrades([{ total: 0, rows: [] }])).toEqual({ trades: [], complete: true });
  });
  it("适配器看到坏数据就停在这一页，标不完整", async () => {
    let calls = 0;
    const ex = createExchange(async () => { calls++; return { status: 200, headers: {}, text: JSON.stringify({ total: 2, rows: [row("1", "?")] }) }; }, { real: false });
    expect(await ex.tradeHistory(0, 1)).toEqual({ ok: true, value: { trades: [], complete: false } });
    expect(calls).toBe(1);
  });
});

describe("充值记录翻页（F5，BD-03 一次最多 1000 条）", () => {
  const dep = (i: number) => ({ id: `d${i}`, coin: "USDC", network: "BASE", txId: "0x" + i.toString(16).padStart(64, "0"), address: "0x00000000000000000000000000000000000000b2", amount: "1", status: 1, travelRuleStatus: 0 });
  const pages = (sizes: number[]) => {
    const urls: string[] = [];
    let start = 0;
    const bodies = sizes.map((n) => { const b = Array.from({ length: n }, (_, k) => dep(start + k)); start += n; return b; });
    const ex = createExchange(async (req) => { urls.push(req.url); return { status: 200, headers: {}, text: JSON.stringify(bodies[Math.min(urls.length - 1, bodies.length - 1)]) }; }, { real: false });
    return { ex, urls };
  };
  it("收满 1000 条就按 offset 翻下一页，直到某页不满", async () => {
    const { ex, urls } = pages([1000, 3]);
    const r = await ex.depositHistory(0, 1);
    expect(r.ok && r.value).toHaveLength(1003);
    expect(urls.map((u) => new URL(u).searchParams.get("offset"))).toEqual(["0", "1000"]);
    expect(urls.every((u) => new URL(u).searchParams.get("limit") === "1000")).toBe(true);
  });
  it("正好 1000 条、下一页为空：查完", async () => {
    const r = await pages([1000, 0]).ex.depositHistory(0, 1);
    expect(r.ok && r.value).toHaveLength(1000);
  });
  it("翻到上限还满着：读不全，不当查完", async () => {
    const { ex, urls } = pages(Array(MAX_DEPOSIT_PAGES + 1).fill(1000));
    expect(await ex.depositHistory(0, 1)).toEqual({ ok: false, failure: { kind: "malformed" } });
    expect(urls).toHaveLength(MAX_DEPOSIT_PAGES);
  });
  it("翻页期间来了新充值、旧记录挪到下一页：按充值编号去重", async () => {
    const first = Array.from({ length: 1000 }, (_, k) => dep(k));
    let n = 0;
    const ex = createExchange(async () => ({ status: 200, headers: {}, text: JSON.stringify(n++ === 0 ? first : [dep(999), dep(1000)]) }), { real: false });
    const r = await ex.depositHistory(0, 1);
    expect(r.ok && r.value.map((d) => d.id)).toHaveLength(1001);
  });
  it("返回的不是数组或有一条不是对象：读不全", async () => {
    for (const body of [{}, [null]]) {
      const ex = createExchange(async () => ({ status: 200, headers: {}, text: JSON.stringify(body) }), { real: false });
      expect(await ex.depositHistory(0, 1)).toEqual({ ok: false, failure: { kind: "malformed" } });
    }
  });
});

describe("充值地址（F6，BD-03、plan 2.9）", () => {
  const base = { id: "1", coin: "USDC", network: "BASE", txId: "0x" + "ab".repeat(32), amount: "1", status: 1, travelRuleStatus: 0 };
  it("缺充值地址：待核实，不计入；带地址：计入，并把地址交给调用方去和链上核对", () => {
    expect(parseDepositHistory([base])[0]).toMatchObject({ verdict: "review", reason: "missing-address", address: null });
    expect(parseDepositHistory([{ ...base, address: "" }])[0]).toMatchObject({ verdict: "review", reason: "missing-address" });
    expect(parseDepositHistory([{ ...base, address: "0x00000000000000000000000000000000000000b2" }])[0]).toMatchObject({ verdict: "credit", address: "0x00000000000000000000000000000000000000b2" });
  });
  it("待确认的记录缺地址仍是先等（地址只在要计入时才核）", () => {
    expect(parseDepositHistory([{ ...base, status: 0 }])[0]?.verdict).toBe("wait");
  });
});

describe("HTTP 200 带 -1003（F10，BN-19）", () => {
  it("推迟任务，并停 5 分钟：冷却期间同服务的请求不发出；过了 5 分钟照常", async () => {
    let now = Date.parse("2027-01-05T15:00:00Z");
    let calls = 0;
    const ex = createExchange(async () => { calls++; return { status: 200, headers: {}, text: JSON.stringify(calls === 1 ? { code: -1003, msg: "synthetic" } : { bidPrice: "2.99", askPrice: "3.01", bidQty: "1", askQty: "1" }) }; }, { real: false, now: () => now });
    await expect(ex.quote()).rejects.toBeInstanceOf(Deferred);
    await expect(ex.balances()).rejects.toBeInstanceOf(Deferred);
    await expect(ex.withPriority("pre-order").rules()).rejects.toBeInstanceOf(Deferred);
    expect(calls).toBe(1);
    now += RATE_LIMIT_PAUSE_MS;
    expect(await ex.quote()).toMatchObject({ ok: true, value: { mid: "3.00" } });
    expect(calls).toBe(2);
  });
  it("下单请求遇到 -1003：按不明返回（按同一编号查单），同时停 5 分钟", async () => {
    let calls = 0;
    const ex = createExchange(async () => { calls++; return { status: 200, headers: {}, text: JSON.stringify({ code: -1003, msg: "synthetic" }) }; }, { real: false, now: () => Date.parse("2027-01-05T15:00:00Z") });
    expect(await ex.placeOrder(ORDER, testGate())).toEqual({ ok: false, failure: { kind: "unknown", reason: "rate-limited" } });
    await expect(ex.orderDetail(ORDER.clientOrderId)).rejects.toBeInstanceOf(Deferred);
    expect(calls).toBe(1);
  });
});

describe("币安只读额度的优先级（F11，plan 3.1）", () => {
  it("各方法带默认档；withPriority 改整组调用的档", async () => {
    const seen: Array<[string, number | undefined]> = [];
    const ex = createExchange(async (req) => { seen.push([req.key, req.priority]); return { status: 200, headers: {}, text: "[]" }; }, { real: false });
    await ex.permissions();
    await ex.quote();
    await ex.depositHistory(0, 1);
    await ex.withPriority("pre-order").quote();
    await ex.withPriority("sell").quote();
    expect(seen.map(([, p]) => p)).toEqual([PRIORITY_RANK["pre-order"], PRIORITY_RANK.market, PRIORITY_RANK.deposit, PRIORITY_RANK["pre-order"], PRIORITY_RANK.sell]);
    expect(PRIORITY_RANK["pre-order"] < PRIORITY_RANK.sell && PRIORITY_RANK.sell < PRIORITY_RANK.deposit && PRIORITY_RANK.deposit < PRIORITY_RANK.market).toBe(true);
  });
});
