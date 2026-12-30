import { describe, expect, it } from "vitest";
import { parseBalances, parseDepositConfig, withdrawReadiness } from "./parse";

// E1b 返修（l1）：G-g2-07。follow:payout-sheet 要区分"余额够但还不能提现"：原来只能从余额看，withdrawEnable 根本没读出来。
const config = (withdrawEnable?: unknown) =>
  parseDepositConfig([{ coin: "USDC", networkList: [{ network: "BASE", depositEnable: true, busy: false, contractAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", withdrawFee: "1.00", withdrawIntegerMultiple: "0.01", ...(withdrawEnable === undefined ? {} : { withdrawEnable }) }] }])[0];
const funding = (free: string) => parseBalances([{ asset: "USDC", free, locked: "0", freeze: "0" }]);

describe("付款单能不能生成：交割与能提现两个条件（W-15 补充）", () => {
  it("读出 withdrawEnable：只认布尔值，缺或别的写法为 null", () => {
    expect(config(true)?.withdrawEnable).toBe(true);
    expect(config(false)?.withdrawEnable).toBe(false);
    expect(config()?.withdrawEnable).toBeNull();
    expect(config("true")?.withdrawEnable).toBeNull();
  });
  it("还没交割（可用余额不够应付加提现费）：not-settled，不论能不能提现", () => {
    expect(withdrawReadiness({ balances: funding("0.00"), network: config(true), amount: "619.00" })).toEqual({ ready: false, reason: "not-settled", need: "620" });
    expect(withdrawReadiness({ balances: funding("619.99"), network: config(true), amount: "619.00" })).toMatchObject({ ready: false, reason: "not-settled" });
  });
  it("余额够、但这条链不能提现（false 或没写）：not-withdrawable——只看余额的实现会在这里生成付款单", () => {
    expect(withdrawReadiness({ balances: funding("5000.00"), network: config(false), amount: "619.00" })).toEqual({ ready: false, reason: "not-withdrawable", need: "620" });
    expect(withdrawReadiness({ balances: funding("5000.00"), network: config(), amount: "619.00" })).toMatchObject({ ready: false, reason: "not-withdrawable" });
  });
  it("两条都满足才 ready；恰好等于应付加提现费也算够；读不到余额或这条链的设置：unreadable", () => {
    expect(withdrawReadiness({ balances: funding("5000.00"), network: config(true), amount: "619.00" })).toEqual({ ready: true, need: "620" });
    expect(withdrawReadiness({ balances: funding("620.00"), network: config(true), amount: "619.00" })).toMatchObject({ ready: true });
    expect(withdrawReadiness({ balances: parseBalances([]), network: config(true), amount: "619.00" })).toMatchObject({ ready: false, reason: "unreadable" });
    expect(withdrawReadiness({ balances: funding("5000.00"), network: undefined, amount: "619.00" })).toEqual({ ready: false, reason: "unreadable", need: null });
    expect(withdrawReadiness({ balances: funding("5000.00"), network: parseDepositConfig([{ coin: "USDC", networkList: [{ network: "BASE", withdrawEnable: true }] }])[0], amount: "619.00" })).toMatchObject({ ready: false, reason: "unreadable" });
  });
});
