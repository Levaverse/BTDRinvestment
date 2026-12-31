import type { JobDefinition } from "@/lib/runner/types";
import { isDue, JOB, runDaily } from "./daily";

// prices 板块的任务：任务名写成 "prices.<任务>"，也是它写入的行的 produced_by。
export const jobs: JobDefinition[] = [{ name: JOB, module: "prices", due: (ctx) => isDue(ctx.now), run: runDaily }];
