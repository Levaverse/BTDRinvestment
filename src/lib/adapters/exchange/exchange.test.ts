import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Transport } from "../transport";
import { createExchange } from "./index";
import { parseDepositConfig, parseDepositHistory } from "./parse";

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
  const ok = { id: "dep_1", amount: "499.5", coin: "USDC", network: "BASE", status: 1, txId: "0x" + "c1".repeat(32), travelRuleStatus: 0 };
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
