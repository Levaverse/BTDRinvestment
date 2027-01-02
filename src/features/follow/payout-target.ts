import type { JobContext } from "@/lib/runner/types";
import type { Balances, NetworkConfig } from "@/lib/adapters/exchange/parse";
import type { Queryable } from "@/lib/db/types";
import { depositDestinationsFor } from "@/lib/policy/deposit";
import { chainConfig } from "./store";

// 付款去哪里（plan 2.9"算账与付款"）：收款地址是跟投人登记的赎回收款地址，链是他登记跟投的那条链；USDC 合约取收款配置。
// 多条登记时取最近一条已转入子账户的（没有就取最近一条）。
export type PayoutTarget = { chainId: number; payoutAddress: string; usdc: string };

export async function payoutTarget(db: Queryable, scope: string, followerId: string): Promise<PayoutTarget | null> {
  const r = (await db.query<{ chain_id: number; payout_address: string }>(
    `select chain_id, payout_address from follow_claims where scope = $1 and follower_id = $2
      order by (status = 'moved_in') desc, registered_at desc, id limit 1`,
    [scope, followerId],
  )).rows[0];
  if (!r) return null;
  const conf = chainConfig(scope, Number(r.chain_id));
  if (!conf) return null;
  return { chainId: Number(r.chain_id), payoutAddress: r.payout_address, usdc: conf.usdc };
}

// 赎回结算时定下的付款目标（审查 F7）：费用和精度按这条链算的，出单必须用同一条链、同一个地址。结算记录（W-33）不存链和地址，
// 所以和结算同一事务记在赎回行的 reason 上（处于 payable 的赎回别处不写这一列）。
const PINNED = /^pay-to:(\d+):(0x[0-9a-fA-F]{40})$/;
export const pinTarget = (t: PayoutTarget): string => `pay-to:${t.chainId}:${t.payoutAddress}`;

/** 结算时记下的目标；没记（结算记录不是本任务写的）返回 undefined；记了但那条链已不在收款配置里返回 null。 */
export function pinnedTarget(scope: string, reason: unknown): PayoutTarget | null | undefined {
  const m = typeof reason === "string" ? PINNED.exec(reason) : null;
  if (!m) return undefined;
  const conf = chainConfig(scope, Number(m[1]));
  return conf ? { chainId: Number(m[1]), payoutAddress: m[2] as string, usdc: conf.usdc } : null;
}

/** 币安这条链的网络名（BASE、ARBITRUM），取自受保护的充值目的地配置。 */
export function networkName(scope: string, chainId: number): string | null {
  return depositDestinationsFor(scope).chains.find((c) => c.chainId === chainId)?.network ?? null;
}

export function networkFor(scope: string, chainId: number, config: NetworkConfig[]): NetworkConfig | null {
  const name = networkName(scope, chainId);
  return name ? (config.find((n) => n.network === name) ?? null) : null;
}

/** 读币安的提现设置（W-15 depositConfig）；读不到返回 null，调用方这一轮不算账、不生成付款单（限速由适配器抛"推迟"）。 */
export async function readWithdrawConfig(ctx: JobContext): Promise<NetworkConfig[] | null> {
  const r = await ctx.adapters.exchange.withPriority("deposit").depositConfig();
  return r.ok ? r.value : null;
}

export async function readBalances(ctx: JobContext): Promise<Balances | null> {
  const r = await ctx.adapters.exchange.withPriority("deposit").balances();
  return r.ok ? r.value : null;
}
