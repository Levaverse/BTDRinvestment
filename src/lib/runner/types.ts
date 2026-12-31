import type { Adapters } from "@/lib/adapters";
import type { Queryable } from "@/lib/db/types";
import type { Rules } from "@/lib/policy/rules";

// 各板块 src/features/<板块>/jobs.ts 导出的任务形状。任务可重复运行：同一轮里重跑结果一样。
export const MODULE_IDS = ["foundation", "prices", "disclosures", "console", "notify", "facts", "rules", "follow", "trading"] as const;
export type ModuleId = (typeof MODULE_IDS)[number];

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type JobResult = {
  status: "ok" | "skipped" | "deferred" | "failed";
  /** 简短原因：不复制原文、完整入参、密钥或动态码。 */
  reason?: string;
  details?: Record<string, JsonValue>;
};

export type Clock = { now(): Date };

/** e2e 场景给任务的额外输入（生产为 null）。 */
export type ScenarioContext = {
  name: string;
  step: string;
  /** 场景里声明的、给本板块任务读的数据（例如 e2e 范围的合成动态码密钥、要演示的变体）。 */
  data: Record<string, JsonValue>;
};

export type JobContext = {
  scope: string;
  cycleId: string;
  now: Date;
  clock: Clock;
  adapters: Adapters;
  rules: Rules;
  /** 以后台身份开一个事务（行级权限里 app.viewer = system）。 */
  db<T>(fn: (db: Queryable) => Promise<T>, options?: { readOnly?: boolean }): Promise<T>;
  /** 场景要求在这个点模拟中断（崩溃、断电）时抛 SimulatedCrash；生产里什么都不做。 */
  fault(point: string): void;
  /** live 用 TOTP_SECRET；e2e 范围用场景里的合成密钥。 */
  totpSecret(): string | null;
  /** 生产 runner 发单前确认会话级咨询锁还在；测试里永远为真。 */
  ensureRunnerLock(): Promise<boolean>;
  scenario: ScenarioContext | null;
};

export type JobDefinition = {
  /** 写成 "<板块>.<任务>"，也是这个任务写入的行的 produced_by。 */
  name: string;
  module: ModuleId;
  /** 生产排程：这一轮该不该跑（美东时间由调用方给的 now 决定）。 */
  due(ctx: JobContext): boolean;
  run(ctx: JobContext): Promise<JobResult>;
};

export class SimulatedCrash extends Error {
  readonly point: string;
  constructor(point: string) {
    super(`simulated crash at ${point}`);
    this.point = point;
    this.name = "SimulatedCrash";
  }
}

/** 遇到 429 等限速时抛它：任务记"推迟"，不算失败。 */
export class Deferred extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "Deferred";
  }
}
