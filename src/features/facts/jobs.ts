import type { JobDefinition } from "@/lib/runner/types";
import { JOB } from "./calls";
import { isDue, runExtract } from "./extract";

// facts 板块的任务：任务名写成 "facts.<任务>"，也是它写入的行的 produced_by。
export const jobs: JobDefinition[] = [{ name: JOB, module: "facts", due: (ctx) => isDue(ctx.now), run: runExtract }];
