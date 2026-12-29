import type { JobDefinition } from "@/lib/runner/types";
import * as s from "./samples";

// 地基的样板任务：只在 e2e 场景里按名字跑（due() 永远为假，生产排程不会选中它们）。
const sample = (name: string, run: JobDefinition["run"]): JobDefinition => ({ name: `foundation.${name}`, module: "foundation", due: () => false, run });

export const jobs: JobDefinition[] = [
  sample("self-check", s.selfCheck),
  sample("edgar-sample", s.edgarSample),
  sample("edgar-failure", s.edgarFailure),
  sample("market-sample", s.marketSample),
  sample("exchange-sample", s.exchangeSample),
  sample("receive-sample", s.receiveSample),
  sample("chain-sample", s.chainSample),
  sample("signature-sample", s.signatureSample),
  sample("ledger-sample", s.ledgerSample),
  sample("state-sample", s.stateSample),
  sample("outbox-sample", s.outboxSample),
  sample("tables-roundtrip", s.tablesRoundtrip),
  sample("web-role-probe", s.webRoleProbe),
  sample("no-egress", s.noEgress),
  sample("jobs-sample", s.jobsSample),
];
