import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Transport } from "../transport";
import { createExchange } from "./index";
import { parseDepositConfig } from "./parse";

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
