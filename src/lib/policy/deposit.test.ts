import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { depositDestination, depositDestinationFor, matchesDestination } from "./deposit";
import { enabledChainsFor } from "./receive";

// E1b 返修（l1）：G-g2-04。follow:moved-in 的成功充值记录充到子账户的充值地址（场景里是 0x…b2），
// 原来的接线让 follow 拿它和发起人的钱包地址（receive-addresses 的 0x…B0）比，499.50 永远入不了账。
const ok = { network: "BASE", address: "0x00000000000000000000000000000000000000b2" };

describe("子账户充值目的地（W-25 补充）", () => {
  it("e2e- 范围：按链读合成目的地；场景的成功充值对得上，发起人钱包地址对不上", () => {
    const dest = depositDestinationFor("e2e-anything", 8453);
    expect(dest).toEqual({ chainId: 8453, network: "BASE", address: getAddress("0x00000000000000000000000000000000000000b2") });
    expect(matchesDestination(ok, dest)).toBe(true);
    const wallet = enabledChainsFor("e2e-anything", [{ chainId: 8453, available: true }])[0]?.receiveAddress as string;
    expect(matchesDestination({ network: "BASE", address: wallet }, dest)).toBe(false);
  });
  it("目的地错误、网络不对、缺地址：都对不上（调用方记待核实）", () => {
    const dest = depositDestinationFor("e2e-x", 8453);
    expect(matchesDestination({ network: "BASE", address: "0x00000000000000000000000000000000000000b9" }, dest)).toBe(false);
    expect(matchesDestination({ network: "ARBITRUM", address: ok.address }, dest)).toBe(false);
    expect(matchesDestination({ network: "BASE", address: null }, dest)).toBe(false);
    expect(matchesDestination({ network: "BASE", address: "0x12" }, dest)).toBe(false);
  });
  it("live：V-10 没确认、地址全零时不核对入账；配置里没有这条链也是 null", () => {
    expect(depositDestinationFor("live", 8453)).toBeNull();
    expect(depositDestinationFor("e2e-x", 10)).toBeNull();
    const cfg = (address: string, v10Confirmed: boolean) => ({ version: "deposit-destinations.v1", chains: [{ chainId: 8453, network: "BASE", address, v10Confirmed }] });
    expect(depositDestination(8453, cfg("0x00000000000000000000000000000000000000b2", false))).toBeNull();
    expect(depositDestination(8453, cfg("0x0000000000000000000000000000000000000000", true))).toBeNull();
    expect(depositDestination(8453, cfg("0x00000000000000000000000000000000000000b2", true))).not.toBeNull();
    expect(depositDestination(8453, { version: "deposit-destinations.v1", chains: [cfg("0x00000000000000000000000000000000000000b2", true).chains[0], cfg("0x00000000000000000000000000000000000000b3", true).chains[0]] })).toBeNull();
    expect(matchesDestination(ok, null)).toBe(false);
  });
});
