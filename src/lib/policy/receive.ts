import { getAddress, isAddress } from "viem";
import { z } from "zod";
import raw from "./receive-addresses.v1.json";
import e2eRaw from "./receive-addresses.e2e.json";

// 收款配置（受保护）：每条链的链编号、原生 USDC 合约、发起人的收款地址、是否开放、预计最终确认时间（分钟，只用来给跟投人显示）。
// 内置的 Circle 原生 USDC 地址表：配置里的合约必须等于这里的（CH-05）。
export const CIRCLE_NATIVE_USDC: Readonly<Record<number, string>> = Object.freeze({
  1: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  42161: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  10: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  137: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
});

const ZERO = "0x0000000000000000000000000000000000000000";
const address = z.string().refine((v) => isAddress(v, { strict: false }), "不是以太坊地址");

export const ChainConfigSchema = z.object({
  name: z.string().min(1),
  chainId: z.number().int().positive(),
  usdc: address,
  receiveAddress: address,
  open: z.boolean(),
  finalityMinutes: z.number().int().min(1).max(120),
});
// 每个链编号只能写一条：同一链编号写两条时说不清哪条算数，整份配置拒绝（地基返修 a3：F1）。
export const ReceiveConfigSchema = z.object({
  version: z.literal("receive-addresses.v1"),
  note: z.string().optional(),
  chains: z.array(ChainConfigSchema).min(1).refine((cs) => new Set(cs.map((c) => c.chainId)).size === cs.length, "同一个链编号只能写一条"),
});
export type ChainConfig = z.infer<typeof ChainConfigSchema>;
export type ReceiveConfig = z.infer<typeof ReceiveConfigSchema>;

/** chain_checks 里 runner 写下的结论：这条链的服务商是否可用、V-10 是否验过。没有记录按不可用。 */
export type ChainCheck = { chainId: number; available: boolean };

export type EnabledChain = { chainId: number; name: string; usdc: string; receiveAddress: string; finalityMinutes: number };
export type ChainVerdict = { chainId: number; enabled: boolean; reason: string | null };

/**
 * 一条链要同时满足才开放：配置写了 open；收款地址是普通地址且各链相同、不是全零；USDC 合约等于 Circle 原生地址；chain_checks 判为可用。
 * 预计最终确认时间要是 1 到 120 的整数（读取时校验，不合规整份配置拒绝）。
 */
export function judgeChains(config: unknown, checks: ChainCheck[], circle: Readonly<Record<number, string>> = CIRCLE_NATIVE_USDC): ChainVerdict[] {
  const parsed = ReceiveConfigSchema.safeParse(config);
  if (!parsed.success) return [];
  const chains = parsed.data.chains;
  const addresses = new Set(chains.map((c) => c.receiveAddress.toLowerCase()));
  const sameEverywhere = addresses.size === 1;
  return chains.map((c) => {
    const expected = circle[c.chainId];
    let reason: string | null = null;
    if (!c.open) reason = "not-open";
    else if (c.receiveAddress.toLowerCase() === ZERO) reason = "no-receive-address";
    else if (!sameEverywhere) reason = "receive-address-differs";
    else if (!expected || getAddress(c.usdc) !== getAddress(expected)) reason = "usdc-not-circle-native";
    else if (!checks.some((k) => k.chainId === c.chainId && k.available)) reason = "chain-check-unavailable";
    return { chainId: c.chainId, enabled: reason === null, reason };
  });
}

export function enabledChains(checks: ChainCheck[], config: unknown = raw, circle?: Readonly<Record<number, string>>): EnabledChain[] {
  const parsed = ReceiveConfigSchema.safeParse(config);
  if (!parsed.success) return [];
  const verdicts = judgeChains(parsed.data, checks, circle);
  // 按位置对应每一条的判定，不按链编号去找第一条（F1）。
  return parsed.data.chains
    .filter((_, i) => verdicts[i]?.enabled === true)
    .map((c) => ({ chainId: c.chainId, name: c.name, usdc: getAddress(c.usdc), receiveAddress: getAddress(c.receiveAddress), finalityMinutes: c.finalityMinutes }));
}

export function receiveConfig(): ReceiveConfig {
  return ReceiveConfigSchema.parse(raw);
}

/** 按范围取收款配置：live 读受保护的 receive-addresses.v1.json；e2e- 范围读合成的 receive-addresses.e2e.json（页面不接受参数）。 */
export function receiveConfigFor(scope: string): ReceiveConfig {
  return ReceiveConfigSchema.parse(scope === "live" ? raw : e2eRaw);
}

export function enabledChainsFor(scope: string, checks: ChainCheck[]): EnabledChain[] {
  return enabledChains(checks, receiveConfigFor(scope));
}
