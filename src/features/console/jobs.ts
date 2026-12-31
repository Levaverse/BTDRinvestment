import type { JobDefinition } from "@/lib/runner/types";

// console 板块的任务（占位，地基交付）。之后归 console 板块：任务名写成 "console.<任务>"，也是它写入的行的 produced_by。
export const jobs: JobDefinition[] = [];
