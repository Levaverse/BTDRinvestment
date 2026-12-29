import { createAdapters } from "@/lib/adapters";

// V-2（plan 第 10 节）：只用只读密钥，核对密钥权限、BTDR 交易规则、报价、余额接口能否返回股数。不下单、不撤单、不划转。
// 只打印判断结果和非密钥字段（步长、最低金额、是否返回股数），不打印余额数值、密钥或签名。
async function main(): Promise<number> {
  if (process.env.ADAPTER_MODE !== "real") {
    console.error("V-2 要在 runner 上以 ADAPTER_MODE=real 运行");
    return 2;
  }
  if (process.env.BINANCE_TRADE_KEY || process.env.BINANCE_TRADE_SECRET) console.warn("注意：环境里有交易密钥；这个检查只用只读密钥");
  const ex = createAdapters({ env: { ...process.env, BINANCE_TRADE_KEY: "", BINANCE_TRADE_SECRET: "" } }).exchange;
  const lines: string[] = [];
  let ok = true;
  const perms = await ex.permissions("read");
  if (!perms.ok) {
    ok = false;
    lines.push(`权限：读不到（${perms.failure.kind}）`);
  } else {
    lines.push(`权限：${JSON.stringify(perms.value)}`);
  }
  const rules = await ex.rules();
  lines.push(rules.ok ? `交易规则：${JSON.stringify(rules.value)}` : `交易规则：读不到（${rules.failure.kind}）`);
  if (!rules.ok) ok = false;
  const quote = await ex.quote();
  lines.push(quote.ok && quote.value ? "报价：有买卖价" : `报价：读不到`);
  if (!quote.ok || !quote.value) ok = false;
  const bal = await ex.balances();
  if (bal.ok) {
    lines.push(`余额：USDC ${bal.value.usdcFree === null ? "缺" : "有"}；股数 ${bal.value.shares === null ? "接口没有返回（POSITION_SOURCE=fills）" : "接口返回了（可设 POSITION_SOURCE=api）"}；其他资产 ${bal.value.tokens.length} 种`);
  } else {
    ok = false;
    lines.push(`余额：读不到（${bal.failure.kind}）`);
  }
  for (const l of lines) console.log(l);
  console.log(ok ? "V-2 RESULT readable" : "V-2 RESULT not-readable");
  return ok ? 0 : 1;
}

main().then((c) => process.exit(c), (e: unknown) => {
  console.error(`失败：${e instanceof Error ? e.name : "Error"}`);
  process.exit(1);
});
