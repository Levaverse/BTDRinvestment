import { jobs as consoleJobs } from "@/features/console/jobs";
import { jobs as disclosuresJobs } from "@/features/disclosures/jobs";
import { jobs as factsJobs } from "@/features/facts/jobs";
import { jobs as followJobs } from "@/features/follow/jobs";
import { jobs as foundationJobs } from "@/features/foundation/jobs";
import { jobs as notifyJobs } from "@/features/notify/jobs";
import { jobs as pricesJobs } from "@/features/prices/jobs";
import { jobs as rulesJobs } from "@/features/rules/jobs";
import { jobs as tradingJobs } from "@/features/trading/jobs";
import type { JobDefinition } from "./types";

// 从各板块的 jobs.ts 收集任务。顺序就是每轮的运行顺序：取数在判断之前，判断在下单之前，通知最后。
export function allJobs(): JobDefinition[] {
  const all = [
    ...foundationJobs, ...consoleJobs, ...pricesJobs, ...disclosuresJobs, ...factsJobs, ...rulesJobs, ...followJobs, ...tradingJobs, ...notifyJobs,
  ];
  const names = new Set<string>();
  for (const j of all) {
    if (names.has(j.name)) throw new Error("任务名重复：" + j.name);
    if (!j.name.startsWith(j.module + ".")) throw new Error(`任务名要以板块 ID 开头：${j.name}`);
    names.add(j.name);
  }
  return all;
}
