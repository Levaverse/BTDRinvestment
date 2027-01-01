import { easternDate, easternInstant } from "@/lib/calendar";
import { IsoDate } from "@/lib/contracts/common";
import { factsForRules } from "@/lib/contracts/fact";
import type { Position } from "@/lib/contracts/position";
import type { TierId } from "@/lib/policy/rules";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { nextTrading, tradingOn } from "./calendar";
import { type FlagRecord, plusDays } from "./conditions";
import { DECIDE_AT, decisionDay } from "./decide";
import { decideDay, type Round } from "./engine";
import { FactBook } from "./facts-book";
import { evaluateRedFlags } from "./red-flags";
import { readingReader } from "./store";

// rules.replay（plan 4.4"历史回放"）：对一段历史逐个交易日用同一套判断重算，输出每个触发日。只读，不写决策、不停买。
// 每天只用那天 20:30 以前公布的事实。触发买入后假定下一个交易日成交，所以先锋仓第二笔、两档间隔也照规则往下走；
// 红线成立的那几天不买，不模拟发起人的恢复。只证明代码按规则执行，不证明规则赚钱。
export const JOB = "rules.replay";

function rangeOf(ctx: JobContext): { from: string; to: string } | null {
  const raw = ctx.scenario?.data.replay;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const from = IsoDate.safeParse(raw.from);
  const to = IsoDate.safeParse(raw.to);
  return from.success && to.success && from.data <= to.data ? { from: from.data, to: to.data } : null;
}

export async function runReplay(ctx: JobContext): Promise<JobResult> {
  const range = rangeOf(ctx);
  if (!range) return { status: "failed", reason: "replay-range-missing" };
  // 交易日历覆盖不到今天时决策日定不下来，回放到今天为止；日历外的日子下面逐日跳过（第 5 轮审查 F1）。
  const last = decisionDay(ctx.now) ?? easternDate(ctx.now);
  const to = range.to < last ? range.to : last;
  return ctx.db(async (db): Promise<JobResult> => {
    const { rules, scope } = ctx;
    const facts = await factsForRules(db, scope);
    const { readingOn, closeOn } = readingReader(db, scope);
    const rounds = new Map<TierId, Round>();
    const broken = new Set<TierId>();
    const positions: Position[] = [];
    const history = new Map<string, FlagRecord>();
    const triggers: Array<{ date: string; tier: string; ratio: string; chaseCap: string }> = [];
    let days = 0;
    let outside = 0;
    for (let day = range.from; day <= to; day = plusDays(day, 1)) {
      const open = tradingOn(day);
      // 交易日历覆盖不到的日子分不清是不是交易日：不重算，记个数。
      if (open === null) outside += 1;
      if (!open) continue;
      days += 1;
      const cutoff = easternInstant(day, DECIDE_AT);
      const book = new FactBook(facts, cutoff);
      const { flags } = evaluateRedFlags(rules, book, day);
      for (const f of flags) {
        const k = `${f.code}:${f.basis}`;
        if (!history.has(k)) history.set(k, { code: f.code, basis: f.basis, detectedOn: day, acknowledged: true });
      }
      const o = await decideDay({ rules, day, book, reading: await readingOn(day), positions, flags, flagHistory: [...history.values()], rounds, broken, closeOn });
      for (const c of o.results) if (c.state === "unmet" && rounds.has(c.tier)) broken.add(c.tier);
      for (const r of o.rounds) rounds.set(r.tier, r);
      for (const t of o.opened) broken.delete(t);
      const c = o.candidate;
      if (!c || flags.length > 0) continue;
      triggers.push({ date: day, tier: c.tier, ratio: c.ratio, chaseCap: c.chaseCap });
      const filledOn = nextTrading(day);
      // 下一个交易日在日历外：成交日定不下来，只记触发日，不模拟成交。
      if (filledOn === null) continue;
      positions.push({ scope, tier: c.tier, shares: "1", cost: (await closeOn(day)) ?? "0", boughtOn: filledOn, lastBoughtOn: filledOn, conditionsAtBuy: [] });
      rounds.set(c.tier, { ...c.round, status: "filled" });
    }
    return {
      status: "ok",
      details: {
        from: range.from, to, days, triggers, redFlags: [...history.values()].map((h) => ({ date: h.detectedOn, code: h.code, basis: h.basis })),
        ...(outside > 0 ? { outsideCalendarDays: outside } : {}),
      },
    };
  }, { readOnly: true });
}
