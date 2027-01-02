import type { JobDefinition } from "@/lib/runner/types";
import { isDue, JOB as DECIDE, runDecide } from "./decide";
import { JOB as REPLAY, runReplay } from "./replay";

// rules 板块的任务：任务名写成 "rules.<任务>"，也是它写入的行的 produced_by。回放不进生产排程，由场景给区间时跑。
export const jobs: JobDefinition[] = [
  { name: DECIDE, module: "rules", due: (ctx) => isDue(ctx.now), run: runDecide },
  { name: REPLAY, module: "rules", due: () => false, run: runReplay },
];
