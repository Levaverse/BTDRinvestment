import { getAddress, isAddress } from "viem";
import { z } from "zod";
import raw from "./deposit-destinations.v1.json";
import e2eRaw from "./deposit-destinations.e2e.json";

// E1b 返修（l1）：G-g2-04（发起人照推荐定：链上认领用发起人钱包地址；子账户入账核对用按链配置、经 V-10 确认的币安充值目的地）。
// W-25 补充：follow 核对"已转入子账户"时，把币安充值记录的 Deposit.address 和这里按链配置的子账户充值目的地比对——不是
// receive-addresses 里发起人的钱包地址（那是跟投人转入、链上认领用的；发起人再从钱包转进子账户时，到账地址是币安给子账户的充值地址）。
// 受保护配置：live 读 deposit-destinations.v1.json（发起人 V-10 核对后填入），e2e- 范围读合成的 deposit-destinations.e2e.json，页面和任务都不接受参数。
// 一条链要同时满足才核对入账：配置里有这条链、地址是普通地址且不是全零、v10Confirmed 为 true；否则 destination 返回 null，调用方记待核实。
// network 是币安充值记录里的网络名（BASE、ARBITRUM），Deposit.network 必须等于它。
const address = z.string().refine((v) => isAddress(v, { strict: false }), "不是以太坊地址");
export const DepositDestinationSchema = z.object({ chainId: z.number().int().positive(), network: z.string().min(1), address, v10Confirmed: z.boolean() });
export const DepositDestinationsSchema = z.object({
  version: z.literal("deposit-destinations.v1"),
  note: z.string().optional(),
  chains: z.array(DepositDestinationSchema).min(1).refine((cs) => new Set(cs.map((c) => c.chainId)).size === cs.length, "同一个链编号只能写一条"),
});
export type DepositDestination = { chainId: number; network: string; address: string };

const ZERO = "0x0000000000000000000000000000000000000000";

export function depositDestinationsFor(scope: string): z.infer<typeof DepositDestinationsSchema> {
  return DepositDestinationsSchema.parse(scope === "live" ? raw : e2eRaw);
}

/** 这条链的子账户充值目的地；没配置、全零、V-10 没确认都返回 null（不核对入账）。 */
export function depositDestination(chainId: number, config: unknown): DepositDestination | null {
  const parsed = DepositDestinationsSchema.safeParse(config);
  if (!parsed.success) return null;
  const c = parsed.data.chains.find((x) => x.chainId === chainId);
  if (!c || !c.v10Confirmed || c.address.toLowerCase() === ZERO) return null;
  return { chainId: c.chainId, network: c.network, address: getAddress(c.address) };
}

export function depositDestinationFor(scope: string, chainId: number): DepositDestination | null {
  return depositDestination(chainId, scope === "live" ? raw : e2eRaw);
}

/**
 * 一条币安充值记录是不是充到了这条链的子账户充值目的地：网络名相同、地址相同（不分大小写）。
 * 目的地不可用（null）、记录缺地址或地址读不出：都是 false，调用方记待核实，不入账。
 */
export function matchesDestination(deposit: { network: string; address: string | null }, destination: DepositDestination | null): boolean {
  if (!destination || !deposit.address || !isAddress(deposit.address, { strict: false })) return false;
  return deposit.network === destination.network && getAddress(deposit.address) === destination.address;
}
