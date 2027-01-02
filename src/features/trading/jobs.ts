import type { JobDefinition } from "@/lib/runner/types";
import { runBuy } from "./buy";
import { runRecover, runReconcile } from "./reconcile";
import { runRedeemSell, runSell } from "./sell";
import { JOB } from "./store";
import { runTrial } from "./trial";

// trading 板块的任务（docs/wiring.md"任务名"）：任务名也是它写入的行的 produced_by。
// 每一轮都跑，顺序固定：先查清未了结的单，再试单、买入、卖出、赎回卖出，最后对账。时段、模式、暂停由各任务自己检查，没有待办就跳过。
const always = () => true;

export const jobs: JobDefinition[] = [
  { name: JOB.recover, module: "trading", due: always, run: runRecover },
  { name: JOB.trial, module: "trading", due: always, run: runTrial },
  { name: JOB.buy, module: "trading", due: always, run: runBuy },
  { name: JOB.sell, module: "trading", due: always, run: runSell },
  { name: JOB.redeem, module: "trading", due: always, run: runRedeemSell },
  { name: JOB.reconcile, module: "trading", due: always, run: runReconcile },
];
