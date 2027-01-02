import { easternDate, easternInstant } from "@/lib/calendar";
import { IsoDate } from "@/lib/contracts/common";
import { factsForRules } from "@/lib/contracts/fact";
import type { Position } from "@/lib/contracts/position";
import type { TierId } from "@/lib/policy/rules";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { nextTrading, tradingOn } from "./calendar";
import { evaluateTier, type FlagRecord, plusDays } from "./conditions";
import { DECIDE_AT, decisionDay } from "./decide";
import { decideDay, type Round } from "./engine";
import { FactBook } from "./facts-book";
import { evaluateRedFlags, type RedFlag } from "./red-flags";
import { readingReader } from "./store";

// rules.replay（plan 4.4"历史回放"）：对一段历史逐个交易日用同一套判断重算，输出每个触发日。只读，不写决策、不停买。
// 每天只用那天 20:30 以前公布的事实。触发买入后模拟成交排到下一个交易日的下单时点（plan 2.6，美东 10:00），按那时已公布的事实
// 复核停买、买入条件和有效期，通过才记持仓（第 10 轮审查 F3），所以先锋仓第二笔、两档间隔也照规则往下走；
// 停买照 plan 1.5 模拟（第 6 轮审查 F3）：出现没知晓的红线就停买，红线之后消失也不自动恢复；只有输入里写明的恢复事件
// （场景 data.replay.resumes，发起人确认恢复的日期）才恢复，恢复时知晓当时已发现的红线，同一依据不再停买，有新依据再停。
// 只证明代码按规则执行，不证明规则赚钱。
export const JOB = "rules.replay";
/** 模拟成交的时刻：下单时段的开头（plan 2.6 第 7 项）。 */
const FILL_AT = "10:00";

/** 回放区间和恢复事件。恢复事件写错（不是日期数组）按区间缺失处理，不猜。 */
function rangeOf(ctx: JobContext): { from: string; to: string; resumes: string[] } | null {
  const raw = ctx.scenario?.data.replay;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const from = IsoDate.safeParse(raw.from);
  const to = IsoDate.safeParse(raw.to);
  const resumes = IsoDate.array().safeParse(raw.resumes ?? []);
  if (!from.success || !to.success || !resumes.success || from.data > to.data) return null;
  return { from: from.data, to: to.data, resumes: [...new Set(resumes.data)].sort() };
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
    /** 模拟的停买：没知晓的红线让它成立，只有恢复事件解除。 */
    let paused = false;
    const resumed: string[] = [];
    /** 昨晚触发、今天下单时点复核的模拟买入。 */
    let order: { decidedOn: string; tier: TierId; cost: string; round: Round } | null = null;
    const pending = [...range.resumes];
    let days = 0;
    let outside = 0;
    const notice = (flags: readonly RedFlag[], day: string) => {
      for (const f of flags) {
        const k = `${f.code}:${f.basis}`;
        if (!history.has(k)) history.set(k, { code: f.code, basis: f.basis, detectedOn: day, acknowledged: false });
        if (!history.get(k)?.acknowledged) paused = true;
      }
    };
    for (let day = range.from; day <= to; day = plusDays(day, 1)) {
      const open = tradingOn(day);
      // 交易日历覆盖不到的日子分不清是不是交易日：不重算，记个数。
      if (open === null) outside += 1;
      if (!open) continue;
      days += 1;
      // 恢复事件在这一天或之前（含非交易日）：先恢复，知晓到目前为止发现的红线。
      while ((pending[0] ?? "9999-12-31") <= day) {
        resumed.push(pending.shift() as string);
        paused = false;
        for (const [k, h] of history) history.set(k, { ...h, acknowledged: true });
      }
      if (order) {
        const { decidedOn, tier, cost, round } = order;
        order = null;
        const book = new FactBook(facts, easternInstant(day, FILL_AT));
        const { flags } = evaluateRedFlags(rules, book, day);
        notice(flags, day);
        const conditions = evaluateTier({ rules, day: decidedOn, book, reading: await readingOn(decidedOn), positions, flags, flagHistory: [...history.values()] }, tier);
        // 和 rules.decide 的盘前复核一样：明确不满足的作废这一轮；待核实、无法判断只是不成交。
        if (conditions.some((c) => c.state === "unmet")) {
          rounds.set(tier, { ...round, status: "void" });
          broken.add(tier);
        } else if (!paused && conditions.every((c) => c.state === "met")) {
          positions.push({ scope, tier, shares: "1", cost, boughtOn: day, lastBoughtOn: day, conditionsAtBuy: [] });
          rounds.set(tier, { ...round, status: "filled" });
        }
      }
      const cutoff = easternInstant(day, DECIDE_AT);
      const book = new FactBook(facts, cutoff);
      const { flags } = evaluateRedFlags(rules, book, day);
      notice(flags, day);
      const o = await decideDay({ rules, day, book, reading: await readingOn(day), positions, flags, flagHistory: [...history.values()], rounds, broken, closeOn });
      for (const c of o.results) if (c.state === "unmet" && rounds.has(c.tier)) broken.add(c.tier);
      for (const r of o.rounds) rounds.set(r.tier, r);
      for (const t of o.opened) broken.delete(t);
      const c = o.candidate;
      if (!c || paused) continue;
      triggers.push({ date: day, tier: c.tier, ratio: c.ratio, chaseCap: c.chaseCap });
      const filledOn = nextTrading(day);
      // 下一个交易日在日历外：成交日定不下来，只记触发日，不模拟成交。过了有效期的同样不成交（第 9 轮审查 F3，
      // 和 W-08 activeDecision 一致：到期日当天还能下单）：不记持仓、不把这一轮标成买完。
      if (filledOn !== null && filledOn <= c.validUntil) order = { decidedOn: day, tier: c.tier, cost: (await closeOn(day)) ?? "0", round: c.round };
    }
    return {
      status: "ok",
      details: {
        from: range.from, to, days, triggers, redFlags: [...history.values()].map((h) => ({ date: h.detectedOn, code: h.code, basis: h.basis })),
        ...(outside > 0 ? { outsideCalendarDays: outside } : {}),
        ...(paused ? { pausedAtEnd: true } : {}),
        ...(resumed.length > 0 ? { resumed } : {}),
      },
    };
  }, { readOnly: true });
}
