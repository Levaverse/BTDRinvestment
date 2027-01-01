import { easternInstant, isTradingDay, nextTradingDay } from "@/lib/calendar";
import { IsoDate } from "@/lib/contracts/common";
import { factsForRules } from "@/lib/contracts/fact";
import type { Position } from "@/lib/contracts/position";
import type { TierId } from "@/lib/policy/rules";
import type { JobContext, JobResult } from "@/lib/runner/types";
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
  const last = decisionDay(ctx.now);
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
    for (let day = range.from; day <= to; day = plusDays(day, 1)) {
      if (!isTradingDay(day)) continue;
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
      const filledOn = nextTradingDay(day);
      positions.push({ scope, tier: c.tier, shares: "1", cost: (await closeOn(day)) ?? "0", boughtOn: filledOn, lastBoughtOn: filledOn, conditionsAtBuy: [] });
      rounds.set(c.tier, { ...c.round, status: "filled" });
    }
    return {
      status: "ok",
      details: { from: range.from, to, days, triggers, redFlags: [...history.values()].map((h) => ({ date: h.detectedOn, code: h.code, basis: h.basis })) },
    };
  }, { readOnly: true });
}
