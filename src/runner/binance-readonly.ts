import { createAdapters } from "@/lib/adapters";
import { judgeV2 } from "./v2";

// V-2（plan 第 10 节）：只用只读密钥，核对密钥权限、BTDR 交易规则、报价、余额接口能否返回股数。不下单、不撤单、不划转。
// 只打印判断结果和非密钥字段（步长、最低金额、是否返回股数），不打印余额数值、密钥或签名。
async function main(): Promise<number> {
  if (process.env.ADAPTER_MODE !== "real") {
    console.error("V-2 要在 runner 上以 ADAPTER_MODE=real 运行");
    return 2;
  }
  if (process.env.BINANCE_TRADE_KEY || process.env.BINANCE_TRADE_SECRET) console.warn("注意：环境里有交易密钥；这个检查只用只读密钥");
  const ex = createAdapters({ env: { ...process.env, BINANCE_TRADE_KEY: "", BINANCE_TRADE_SECRET: "" } }).exchange;
  // 判读在 v2.ts#judgeV2：每一项都读得到而且合格才算通过（第四次审查 F5）。
  const { readable: ok, lines } = judgeV2({ permissions: await ex.permissions("read"), rules: await ex.rules(), quote: await ex.quote(), balances: await ex.balances() });
  for (const l of lines) console.log(l);
  console.log(ok ? "V-2 RESULT readable" : "V-2 RESULT not-readable");
  return ok ? 0 : 1;
}

main().then((c) => process.exit(c), (e: unknown) => {
  console.error(`失败：${e instanceof Error ? e.name : "Error"}`);
  process.exit(1);
});
