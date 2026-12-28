import type { JobDefinition } from "@/lib/runner/types";

// 地基的样板任务（只在 e2e 场景里跑，due() 永远为假，生产排程不会选中它们）。在 ④ 段补全。
export const jobs: JobDefinition[] = [];
