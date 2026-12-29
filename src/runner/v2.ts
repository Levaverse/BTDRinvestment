import type { Balances, Parsed, Permissions, Quote, SymbolRules } from "@/lib/adapters/exchange/parse";

// V-2（plan 第 10 节）的判读：只读密钥的权限、BTDR 交易规则、报价、余额接口能否返回股数。纯函数，binance-readonly.ts 调它。
// 只有每一项都"读得到而且合格"才算通过（第四次审查 F5：旧实现只看接口调用是否成功，密钥没绑 IP、交易规则解析为 null 也打印 readable）：
//   权限：绑定了 IP，提现、内部划转、万向划转、杠杆、合约全部关闭，任一字段缺失也不过（plan 2.6 第 11 项、第 9 节）；
//   交易规则：解析得出 BTDR 的规则，并且允许买和卖（plan 2.6 第 9 项）；
//   报价：有买卖价；余额：USDC 可用余额读得到。股数接口返回不了不算不过，只决定 POSITION_SOURCE（plan 2.8）。
// 输出只有判断和非密钥字段，不含余额数值、密钥或签名。
export type V2Input = { permissions: Parsed<Permissions>; rules: Parsed<SymbolRules>; quote: Parsed<Quote | null>; balances: Parsed<Balances> };

export function judgeV2(i: V2Input): { readable: boolean; lines: string[] } {
  const lines: string[] = [];
  let ok = true;
  const fail = (line: string) => {
    ok = false;
    lines.push(line);
  };
  if (!i.permissions.ok) fail(`权限：读不到（${i.permissions.failure.kind}）`);
  else if (i.permissions.value.problems.length || !i.permissions.value.tradeable) fail(`权限：不合格（${i.permissions.value.problems.join("、") || "不可用"}）`);
  else lines.push("权限：已绑定 IP，提现、划转、杠杆、合约都关闭");

  if (!i.rules.ok) fail(`交易规则：读不到（${i.rules.failure.kind}）`);
  else if (!i.rules.value) fail("交易规则：解析不出 BTDR 的规则（形状不符或没有这个标的）");
  else if (!i.rules.value.canBuy || !i.rules.value.canSell) fail(`交易规则：BTDR 不允许${i.rules.value.canSell ? "买入" : "买卖"}`);
  else lines.push(`交易规则：可买卖；步长 ${i.rules.value.stepSize}，最小数量 ${i.rules.value.minQty}，最低金额 ${i.rules.value.minNotional}`);

  if (!i.quote.ok || !i.quote.value) fail("报价：读不到");
  else lines.push("报价：有买卖价");

  if (!i.balances.ok) fail(`余额：读不到（${i.balances.failure.kind}）`);
  else {
    const b = i.balances.value;
    const line = `余额：USDC ${b.usdcFree === null ? "缺" : "有"}；股数 ${b.shares === null ? "接口没有返回（POSITION_SOURCE=fills）" : "接口返回了（可设 POSITION_SOURCE=api）"}；其他资产 ${b.tokens.length} 种`;
    if (b.usdcFree === null) fail(line);
    else lines.push(line);
  }
  return { readable: ok, lines };
}
