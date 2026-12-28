import { createAdapters, type Adapters } from "@/lib/adapters";
import { withWorkerTransaction } from "@/lib/db/admin";
import type { Queryable } from "@/lib/db/types";
import { bindViewer } from "@/lib/auth/session";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";

// 生产 runner 的任务上下文：范围固定 live，后台身份（app.viewer = system），真实适配器由 ADAPTER_MODE 决定。
export const LIVE = "live";

export const system = <T,>(fn: (db: Queryable) => Promise<T>, options: { readOnly?: boolean } = {}) =>
  withWorkerTransaction(fn, { readOnly: options.readOnly, prepare: (db) => bindViewer(db, { kind: "system" }) });

export function liveContext(opts: { now: Date; adapters?: Adapters; ensureRunnerLock: () => Promise<boolean> }): JobContext {
  const clock = { now: () => new Date() };
  const minute = new Date(opts.now);
  minute.setUTCSeconds(0, 0);
  return {
    scope: LIVE,
    cycleId: `live:${minute.toISOString()}`,
    now: opts.now,
    clock,
    adapters: opts.adapters ?? createAdapters({ clock, env: process.env }),
    rules: loadRules(),
    db: (fn, options) => system(fn, options),
    fault() {},
    totpSecret: () => process.env.TOTP_SECRET ?? null,
    ensureRunnerLock: opts.ensureRunnerLock,
    scenario: null,
  };
}
