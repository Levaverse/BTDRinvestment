import type { JobDefinition } from "@/lib/runner/types";
import { isDue as inboxDue, JOB as INBOX_JOB, runInbox } from "./inbox";
import { isDue as scanDue, JOB as SCAN_JOB, runScan } from "./scan";

// disclosures 板块的任务：任务名写成 "disclosures.<任务>"，也是它写入的行的 produced_by。扫描排在收信前面，收信核对时库里已有本轮的新披露。
export const jobs: JobDefinition[] = [
  { name: SCAN_JOB, module: "disclosures", due: (ctx) => scanDue(ctx.now), run: runScan },
  { name: INBOX_JOB, module: "disclosures", due: (ctx) => inboxDue(ctx.now), run: runInbox },
];
