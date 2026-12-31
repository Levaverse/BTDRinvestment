import type { JobDefinition } from "@/lib/runner/types";
import { runDeliver } from "./deliver";
import { digestDue, runDigest } from "./digest";
import { runHeartbeat } from "./heartbeat";
import { monthlyDue, runMonthly } from "./monthly";
import { runReminders } from "./reminders";
import { JOBS } from "./shared";

// notify 板块的任务（plan 4.7）：任务名写成 "notify.<任务>"，也是它写入的行的 produced_by。
// 顺序就是每轮的运行顺序：先生成提醒、月报、汇总，再投递，心跳最后（要看本轮其他任务的结果）。
export const jobs: JobDefinition[] = [
  { name: JOBS.reminders, module: "notify", due: () => true, run: runReminders },
  { name: JOBS.monthly, module: "notify", due: (ctx) => monthlyDue(ctx.now), run: runMonthly },
  { name: JOBS.digest, module: "notify", due: (ctx) => digestDue(ctx.now), run: runDigest },
  { name: JOBS.deliver, module: "notify", due: () => true, run: runDeliver },
  { name: JOBS.heartbeat, module: "notify", due: () => true, run: runHeartbeat },
];
