import type { JobDefinition } from "@/lib/runner/types";
import { runClaims } from "./claims";
import { runCommands } from "./commands";
import { runLock } from "./lock";
import { runPayouts } from "./payouts";
import { runRedemptions } from "./redemptions";
import { JOB } from "./store";

// follow 板块的任务（docs/wiring.md"任务名"）：任务名也是它写入的行的 produced_by。
// 每一轮都跑：各任务只处理已有的待办（已核验的指令、正在查找的登记、待执行的赎回、待生成或待核对的付款单），没有待办就什么都不做。
// 截止由 rules.decide 在写决策的事务里做（W-08、closeLockOnFirstMet）；follow.lock 只做截止后的冻结、快照与退款单。
const always = () => true;

export const jobs: JobDefinition[] = [
  { name: JOB.commands, module: "follow", due: always, run: runCommands },
  { name: JOB.claims, module: "follow", due: always, run: runClaims },
  { name: JOB.lock, module: "follow", due: always, run: runLock },
  { name: JOB.redemptions, module: "follow", due: always, run: runRedemptions },
  { name: JOB.payouts, module: "follow", due: always, run: runPayouts },
];
