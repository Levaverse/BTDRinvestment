import { describe, expect, it } from "vitest";
import { judgeV2, type V2Input } from "./v2";

// V-2 的判读（第四次审查 F5）：接口调用成功不等于通过，每一项都要合格。
const ok = <T,>(value: T) => ({ ok: true as const, value });
const good = (): V2Input => ({
  permissions: ok({ tradeable: true, problems: [] }),
  rules: ok({ canBuy: true, canSell: true, stepSize: "1", minQty: "1", minNotional: "5" }),
  quote: ok({ bid: "2.99", ask: "3.00", mid: "3.00", spreadPct: "0.33" }),
  balances: ok({ usdcFree: "100", usdcLocked: "0", shares: null, tokens: [] }),
});

describe("V-2 判读", () => {
  it("每一项都读得到而且合格：通过；股数接口没返回只提示 POSITION_SOURCE=fills", () => {
    const r = judgeV2(good());
    expect(r.readable).toBe(true);
    expect(r.lines.join("\n")).toContain("POSITION_SOURCE=fills");
  });
  it("密钥没绑 IP、交易规则解析为 null：不通过（旧实现两项都打印 readable）", () => {
    expect(judgeV2({ ...good(), permissions: ok({ tradeable: false, problems: ["ip-not-restricted"] }) }).readable).toBe(false);
    expect(judgeV2({ ...good(), rules: ok(null) }).readable).toBe(false);
    expect(judgeV2({ ...good(), permissions: ok({ tradeable: false, problems: ["ip-not-restricted"] }), rules: ok(null), quote: ok({ bid: "1", ask: "2", mid: "1.5", spreadPct: "1" }), balances: ok({ usdcFree: null, usdcLocked: null, shares: null, tokens: [] }) }).readable).toBe(false);
  });
  it("只许卖、报价为空、USDC 余额读不到、接口报错：都不通过", () => {
    expect(judgeV2({ ...good(), rules: ok({ canBuy: false, canSell: true, stepSize: "1", minQty: "1", minNotional: "5" }) }).readable).toBe(false);
    expect(judgeV2({ ...good(), quote: ok(null) }).readable).toBe(false);
    expect(judgeV2({ ...good(), balances: ok({ usdcFree: null, usdcLocked: null, shares: "3", tokens: [] }) }).readable).toBe(false);
    expect(judgeV2({ ...good(), permissions: { ok: false, failure: { kind: "signature-rejected" } } }).readable).toBe(false);
  });
  it("输出不含余额数值", () => {
    expect(judgeV2(good()).lines.join("\n")).not.toContain("100");
  });
});
