import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { easternDate, easternInstant, ZONE } from "@/lib/calendar";
import { markCommandExecuted, verifiedCommands } from "@/lib/contracts/command";
import { checkCompletion, factsVersion, recordCompletion } from "@/lib/contracts/completion";
import { readComplete } from "@/lib/contracts/disclosure";
import { factsForRules } from "@/lib/contracts/fact";
import { beginFollowCutoff, closeLockOnFirstMet } from "@/lib/contracts/follow";
import { type Position, PositionMismatchError, readPositions } from "@/lib/contracts/position";
import { createProposal, voidProposal } from "@/lib/contracts/sell-proposal";
import type { SystemState } from "@/lib/contracts/system-state";
import type { Queryable } from "@/lib/db/types";
import { enqueueAt } from "@/lib/notify/outbox";
import { type TierId, tierRule } from "@/lib/policy/rules";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { effectivePause } from "@/lib/state/pending-pause";
import { acknowledged, loadState, transition } from "@/lib/state/system-state";
import { previousTrading, tradingOn } from "./calendar";
import { type ConditionInput, evaluateTier, todaysReading } from "./conditions";
import { type Candidate, type DayOutcome, decideDay } from "./engine";
import { FactBook } from "./facts-book";
import { noticeKey } from "./quarter";
import { evaluateRedFlags, type Notice, type RedFlag } from "./red-flags";
import { type SellInput, sellReasons } from "./sell";
import { brokenTiers, flagHistory, latestRounds, readingReader, saveRound } from "./store";

// rules.decide（plan 1.4、2.2 到 2.5、4.4）。一个事务里：
//   1. 执行已核验的恢复指令（W-10 → W-03）；
//   2. 判断红线，新依据停买并通知；
//   3. 决策日还没有决策就写一条（只给档和比例）；已经有了就只核对它的条件还成不成立；
//      盘前发现上一个交易日漏写了，不补写，只撤掉没核对过的旧买入，新的买入判断留到当晚 20:30；
//   4. 有持仓的档按理由提卖出建议；
//   5. 给看过的披露写判断凭据。
// 截止线（第 3 轮审查 F1）：一次任务只有一条截止时刻，就是任务时钟 ctx.now。红线判断只用在它以前（含）公布的事实，
// 判断凭据也只写给在它以前公布的披露（FactBook#sees）；晚于它公布的，这一轮既不参与判断，也不得凭据，等下一轮。
export const JOB = "rules.decide";
/** 当日决策的时刻（plan 1.4）。 */
export const DECIDE_AT = "20:30";
/** 查完新披露后判断红线的时刻（plan 1.4）。 */
export const RED_FLAG_TIMES = ["08:00", "12:00", "16:30", "20:00"] as const;
/** 当天的行情还没取到时等到几点；过了就按"无法判断"写决策。 */
export const WAIT_READING_UNTIL = "22:00";
/** 卖出建议多久没回复就过期；理由还在的话当晚重新提。 */
const PROPOSAL_DAYS = 60;

/** 决策日：交易日美东 20:30 之后是当天，否则是上一个交易日。交易日历覆盖不到、定不下来为 null（第 5 轮审查 F1）。 */
export function decisionDay(now: Date): string | null {
  const today = easternDate(now);
  const open = tradingOn(today);
  if (open === null) return null;
  return open && now >= easternInstant(today, DECIDE_AT) ? today : previousTrading(today);
}

/**
 * 排程（由 run-cycle 对每个任务调用，这里抛错会拖垮整轮，所以不抛）。
 * 交易日历覆盖不到今天时分不清是不是交易日：周一到周五仍在查新披露的四个时刻和 20:30 各跑一次，红线和卖出照常判断；决策日定不下来，不写决策（runDecide）。
 */
export function isDue(now: Date): boolean {
  const today = easternDate(now);
  const open = tradingOn(today);
  if (open === false) return false;
  if (open === true && now >= easternInstant(today, DECIDE_AT)) return true;
  if (open === null && DateTime.fromISO(today, { zone: ZONE }).weekday >= 6) return false;
  const times: readonly string[] = open === null ? [...RED_FLAG_TIMES, DECIDE_AT] : RED_FLAG_TIMES;
  return times.some((t) => {
    const at = easternInstant(today, t).getTime();
    return now.getTime() >= at && now.getTime() < at + 5 * 60_000;
  });
}

async function resume(db: Queryable, ctx: JobContext): Promise<void> {
  for (const c of await verifiedCommands(db, ctx.scope, ctx.now, ["resume"])) {
    const r = await transition(db, { kind: "resume", scope: ctx.scope, commandId: c.id, actor: "owner", producedBy: JOB, now: ctx.now });
    // 发起人确认之后暂停原因又变了：这条指令作废，要重新确认，不每天重试。
    if (!r.ok) await markCommandExecuted(db, { scope: ctx.scope, commandId: c.id, status: "failed", reason: r.reason, at: ctx.now });
    else await markAcknowledged(db, ctx.scope, r.state, c.id);
  }
}

/** 恢复时记下的已知晓（W-03 写在系统状态里）同步到红线记录。 */
async function markAcknowledged(db: Queryable, scope: string, state: SystemState, commandId: string | null): Promise<void> {
  const known = state.acknowledgedFlags;
  if (known.length === 0) return;
  await db.query(
    `update red_flags f set acknowledged_at = k.at, ack_command_id = coalesce(f.ack_command_id, $5::uuid)
       from unnest($2::text[], $3::text[], $4::timestamptz[]) as k (code, basis, at)
      where f.scope = $1 and f.code = k.code and f.basis = k.basis and f.acknowledged_at is null`,
    [scope, known.map((k) => k.flag), known.map((k) => k.basis), known.map((k) => k.at), commandId],
  );
}

async function raise(db: Queryable, ctx: JobContext, flags: RedFlag[], notices: Notice[]): Promise<void> {
  let state = await loadState(db, ctx.scope, JOB, true);
  await markAcknowledged(db, ctx.scope, state, null);
  for (const f of flags) {
    if (acknowledged(state, f.code, f.basis)) continue;
    await db.query("insert into red_flags (scope, produced_by, code, basis, detected_on, created_at) values ($1, $2, $3, $4, $5::date, $6) on conflict (scope, code, basis) do nothing", [ctx.scope, JOB, f.code, f.basis, easternDate(ctx.now), ctx.now.toISOString()]);
    if (state.pauseReasons.some((r) => r.flag === f.code && r.basis === f.basis)) continue;
    const r = await transition(db, { kind: "pause", scope: ctx.scope, level: "buy", reason: `${f.code} ${f.reason}`, actor: "auto", flag: f.code, basis: f.basis, producedBy: JOB, now: ctx.now });
    if (!r.ok) throw new Error("pause-refused");
    state = r.state;
    await enqueueAt(db, { scope: ctx.scope, eventKey: noticeKey("rules.red-flag", f.code, f.basis), level: "immediate", template: "auto-pause", params: { summary: `${f.code}：${f.reason}，已停买`.slice(0, 2000), flag: f.code, basis: f.basis }, producedBy: JOB }, ctx.now);
  }
  for (const n of notices) await enqueueAt(db, { scope: ctx.scope, eventKey: n.eventKey, level: "digest", template: "data-unavailable", params: { summary: n.summary.slice(0, 2000) }, producedBy: JOB }, ctx.now);
}

/** 持仓；成交与订单对不上时为 null（不买、不提卖出，任务记失败，对账由 trading 管）。 */
async function positionsOf(db: Queryable, scope: string): Promise<Position[] | null> {
  try {
    return await readPositions(db, scope);
  } catch (error) {
    if (error instanceof PositionMismatchError) return null;
    throw error;
  }
}

type ToJudge = { accession: string; filedAt: string | null; sourceHash: string; factsHash: string };

/**
 * 已取完数、还没按现在的事实判断过的披露，连同公布时刻和事实版本。要在读事实之前取：之后事实再变，凭据就写不进去（completion.ts）。
 * 这里不按公布时刻筛；写凭据前由调用方用红线那本账的截止线（FactBook#sees）筛，和判断输入是同一条线。
 */
async function toJudge(db: Queryable, ctx: JobContext, cutoff: Date): Promise<ToJudge[]> {
  const discs = await readComplete(db, ctx.scope);
  const filedAt = new Map(discs.map((d) => [d.accession, d.filedAt]));
  const out: ToJudge[] = [];
  for (const c of await checkCompletion(db, ctx.scope, discs.map((d) => d.accession), cutoff)) {
    if (c.extract === "done" && c.judge !== "done" && c.sourceHash) out.push({ accession: c.accession, filedAt: filedAt.get(c.accession) ?? null, sourceHash: c.sourceHash, factsHash: await factsVersion(db, ctx.scope, c.accession) });
  }
  return out;
}

type Written = { id: string; conclusion: "buy" | "no-buy" | "sell-proposal" | "paused" };

async function writeDecision(db: Queryable, ctx: JobContext, day: string, o: DayOutcome, flags: RedFlag[], sells: number): Promise<Written> {
  const pause = await effectivePause(db, ctx.scope);
  const buy: Candidate | null = pause === "none" ? o.candidate : null;
  const conclusion = buy ? "buy" : o.candidate ? "paused" : sells > 0 ? "sell-proposal" : "no-buy";
  const ruleRevision = ctx.rules.revision;
  const results = [
    ...o.results.map((c) => ({ tier: c.tier, key: c.key, state: c.state, basis: c.basis, ruleRevision })),
    ...o.gates.map((g) => ({ tier: g.tier, key: g.key, state: "unmet", basis: g.basis, ruleRevision })),
  ];
  const cutoff = buy?.tier === "scout-1" ? await beginFollowCutoff(db, ctx.scope, () => ctx.clock.now()) : null;
  // 先锋仓第一笔买入：写决策之前先取跟投门禁锁，created_at 用锁内取的时刻，它就是跟投截止时间（docs/wiring.md"跟投截止"）；其余决策用任务时钟。
  const id = (await db.query<{ id: string }>(
    `insert into decisions (scope, produced_by, created_at, decision_date, rule_version, results, condition_states, red_flags, conclusion, tier, tranche, ratio, valid_until, chase_cap)
     values ($1, $2, $3, $4::date, $5, $6::jsonb, $7::jsonb, $8::text[], $9, $10, $11, $12, $13::date, $14) returning id`,
    [
      ctx.scope, JOB, (cutoff?.at ?? ctx.now).toISOString(), day, ctx.rules.version, JSON.stringify(results), JSON.stringify(results.map(({ tier, key, state }) => ({ tier, key, state }))),
      [...new Set(flags.map((f) => f.code))], conclusion, buy?.tier ?? null, buy?.tranche ?? null, buy?.ratio ?? null, buy?.validUntil ?? null, buy?.chaseCap ?? null,
    ],
  )).rows[0]?.id as string;
  // 新决策取代旧决策：之前还没过期的买入决策到今天为止。不然今天说"不买"，明天仍会按前几天的"买"下单。
  await db.query("update decisions set valid_until = $3::date where scope = $1 and id <> $2 and conclusion = 'buy' and decision_date < $3::date and valid_until > $3::date", [ctx.scope, id, day]);
  for (const r of o.rounds) await saveRound(db, ctx.scope, JOB, r, buy && r === buy.round ? id : null);
  for (const tier of o.opened) {
    const round = o.rounds.find((r) => r.tier === tier && r.status === "open");
    const label = tierRule(ctx.rules, tier).label;
    await enqueueAt(db, { scope: ctx.scope, eventKey: `rules.tier-ready:${tier}:${day}`, level: "immediate", template: "tier-ready", params: { summary: `${label}条件齐备，${round?.expiresOn ?? ""} 前有效`, tier, conclusion, validUntil: round?.expiresOn ?? null }, producedBy: JOB }, ctx.now);
  }
  if (buy?.tier === "scout-1") await closeLockOnFirstMet(db, ctx.scope, id, JOB);
  return { id, conclusion };
}

/** 复核作废的一轮：哪一档、哪一轮、作废前是开着还是已过期、为什么（条件键，写进任务记录）。 */
type VoidedRound = { tier: TierId; roundId: string; was: "open" | "expired"; reason: string };

/**
 * 各档最近一轮逐档复核（第 5 轮审查 F3、第 6 轮 F2、第 7 轮 F3）：这一档的条件有明确不满足（unmet）的，同一事务里把它最近的一轮——
 * 开着的，或已过期的——记成作废，条件键写进任务记录。这就是这一档的中断依据：条件之后恢复，engine.ts 见 void 就在下一次齐备的日终决策
 * 开新的一轮，不再以"已过期、要等条件不满足后重新满足"挡住。待核实、无法判断不动轮次（和 engine.ts 当晚的口径一样）。买完的一轮不动。
 * 不看当天有没有还有效的买入决策：决策先因待核实撤回、之后才确认不满足的，轮次照样作废，不会带着旧有效期恢复。
 * 当晚写决策的那一支由 decideDay 自己记，其余各支（已有决策、盘前补跑、等行情、日历覆盖不到）都走这里。
 */
async function reviewRounds(db: Queryable, ctx: JobContext, input: ConditionInput): Promise<VoidedRound[]> {
  // 持仓对不上时分不清哪一档买过，和 decideDay 一样不动轮次（买入决策已由 withdrawExecutable 撤掉）。
  if (!input.positions) return [];
  const latest = (await db.query<{ id: string; tier: string; status: "open" | "expired" }>(
    `select id, tier, status from buy_rounds b
      where scope = $1 and status in ('open', 'expired')
        and opened_on = (select max(opened_on) from buy_rounds x where x.scope = b.scope and x.tier = b.tier)
      order by tier for update`,
    [ctx.scope],
  )).rows;
  const voided: VoidedRound[] = [];
  for (const r of latest) {
    const tier = r.tier as TierId;
    const unmet = evaluateTier(input, tier).filter((c) => c.state === "unmet").map((c) => c.key);
    if (unmet.length === 0) continue;
    await db.query("update buy_rounds set status = 'void' where scope = $1 and id = $2 and status = $3", [ctx.scope, r.id, r.status]);
    voided.push({ tier, roundId: r.id, was: r.status, reason: `condition-unmet:${unmet.join(",")}` });
  }
  return voided;
}

/**
 * 决策之后又有新披露：它的条件不再全部满足就让它失效，不等到晚上（plan 2.6 第 5 项）。待核实、无法判断也撤回决策。
 * 轮次不在这里判断，由调用方接着 reviewRounds：不论这里撤没撤回、有没有还有效的决策。
 */
async function recheck(db: Queryable, ctx: JobContext, input: ConditionInput): Promise<boolean> {
  const d = (await db.query<{ id: string; tier: string }>(
    "select id, tier from decisions where scope = $1 and conclusion = 'buy' and decision_date = $2::date and valid_until > decision_date",
    [ctx.scope, input.day],
  )).rows[0];
  if (!d) return false;
  if (evaluateTier(input, d.tier as TierId).every((c) => c.state === "met")) return false;
  await db.query("update decisions set valid_until = decision_date where scope = $1 and id = $2", [ctx.scope, d.id]);
  return true;
}

/**
 * 上一个交易日的决策没写（20:30 那一轮漏了），现在是盘前：不拿今天才公布的事实补写昨天的买入（plan 1.4、2.5 的时点），
 * 新的买入判断留到今晚 20:30。之前还有效的买入决策没按昨天的行情和事实核对过，有效期截到漏写的那天，不进今天的下单。
 * 轮次只在条件明确不满足时作废（调用方接着 reviewRounds）；今晚条件仍齐备，就在原有效期里接着写买入。
 */
async function withdrawUnchecked(db: Queryable, ctx: JobContext, day: string, today: string): Promise<number> {
  const r = await db.query(
    "update decisions set valid_until = $2::date where scope = $1 and conclusion = 'buy' and decision_date < $2::date and valid_until >= $3::date",
    [ctx.scope, day, today],
  );
  return r.rowCount ?? 0;
}

/**
 * 成交与订单对不上（第 2 轮审查 F1）：分不清哪一档买过，现在还能执行的买入决策在这个事务里一律撤掉，有效期截到各自的决策日
 * （下单在决策日之后的交易日做，plan 1.4，所以 W-08 之后都不再返回它）。任务仍记 failed、原因 position-mismatch，由任务记录保留。
 */
async function withdrawExecutable(db: Queryable, scope: string, today: string): Promise<number> {
  const r = await db.query(
    "update decisions set valid_until = decision_date where scope = $1 and conclusion = 'buy' and valid_until > decision_date and valid_until >= $2::date",
    [scope, today],
  );
  return r.rowCount ?? 0;
}

/**
 * 作废一条还没回复的卖出建议（经 W-11 voidProposal）。先锁住这一行、复核仍是 open 或 later：发起人刚同意或拒绝的不改写。
 * 到期的也走这里，所以到期的建议记成 void（页面显示"已作废"）；地基补上"到期"入口后改回 expired（docs/decisions/rules.md"需要地基变更"）。
 */
export async function voidPending(db: Queryable, scope: string, id: string): Promise<boolean> {
  const row = (await db.query<{ status: string }>("select status from sell_proposals where scope = $1 and id = $2 for update", [scope, id])).rows[0];
  if (!row || !["open", "later"].includes(row.status)) return false;
  return (await voidProposal(db, { scope, proposalId: id })).applied;
}

async function proposeSells(db: Queryable, ctx: JobContext, input: SellInput): Promise<number> {
  const { scope, now } = ctx;
  const due = (await db.query<{ id: string }>(
    "select id from sell_proposals where scope = $1 and source = 'rules' and status in ('open', 'later') and valid_until <= $2 order by id",
    [scope, now.toISOString()],
  )).rows;
  for (const p of due) await voidPending(db, scope, p.id);
  const past = (await db.query<{ id: string; tier: string; status: string; shares: string; reason_key: string; live: boolean }>(
    "select id, tier, status, shares::text as shares, reason_key, valid_until > $2 as live from sell_proposals where scope = $1",
    [scope, now.toISOString()],
  )).rows;
  let created = 0;
  for (const p of input.positions) {
    if (p.tier === "trial") continue;
    const mine = past.filter((x) => x.tier === p.tier);
    const pending = mine.filter((x) => x.live && ["open", "later", "confirmed"].includes(x.status));
    // 持仓变了（例如有人赎回），没回复的建议股数不对，作废后按现在的股数重提。
    const stale = pending.filter((x) => x.status !== "confirmed" && !new Decimal(x.shares).eq(p.shares));
    let voided = 0;
    for (const x of stale) if (await voidPending(db, scope, x.id)) voided += 1;
    // 作废不成的（刚被回复了）还算未处理，这一档这一轮不重提。
    if (new Decimal(p.shares).lte(0) || pending.length > voided) continue;
    const refused = new Set(mine.filter((x) => x.status === "rejected").flatMap((x) => x.reason_key.split("|")));
    const reasons = (await sellReasons(input, p)).map((r) => ({ ...r, id: `${p.tier}/${r.id}` })).filter((r) => !refused.has(r.id));
    if (reasons.length === 0) continue;
    const made = await createProposal(db, {
      scope, producedBy: JOB, source: "rules", tier: p.tier, shares: p.shares, reason: reasons.map((r) => r.text).join("；"), reasonKey: reasons.map((r) => r.id).sort().join("|"),
      priceFloor: null, validUntil: new Date(now.getTime() + PROPOSAL_DAYS * 86_400_000).toISOString(),
    }, now);
    await enqueueAt(db, { scope, eventKey: `rules.sell-proposal:${made.id}`, level: "immediate", template: "sell-proposal", params: { summary: `建议卖出${tierRule(ctx.rules, p.tier).label} ${p.shares} 股：${made.reason}`.slice(0, 2000), proposalId: made.id, tier: p.tier, shares: p.shares }, producedBy: JOB }, now);
    created += 1;
  }
  return created;
}

export async function runDecide(ctx: JobContext): Promise<JobResult> {
  const day = decisionDay(ctx.now);
  const today = easternDate(ctx.now);
  // 交易日历覆盖不到今天（第 5 轮审查 F1）：决策日定不下来，不写决策；红线停买、卖出建议（红线与基本面理由）照常判断并提交，按今天算。
  const judgeDay = day ?? today;
  return ctx.db(async (db): Promise<JobResult> => {
    // 先锁住状态行：同一范围的两次判断排队，当天只会有一条决策。
    await loadState(db, ctx.scope, JOB, true);
    await resume(db, ctx);

    // 这次任务唯一的截止线（第 3 轮审查 F1）。
    const cutoff = ctx.now;
    const candidates = await toJudge(db, ctx, cutoff);
    const facts = await factsForRules(db, ctx.scope);
    const book = new FactBook(facts, cutoff);
    const flagBook = new FactBook(facts, cutoff, "newest");
    const { flags, notices } = evaluateRedFlags(ctx.rules, flagBook, today);
    // 判断凭据只给这次红线判断看得到的披露：和判断输入同一条截止线。
    const judging = candidates.filter((j) => flagBook.sees(j.filedAt));
    await raise(db, ctx, flags, notices);

    const { readingOn, closeOn } = readingReader(db, ctx.scope);
    const reading = await readingOn(judgeDay);
    const positions = await positionsOf(db, ctx.scope);
    const mismatchWithdrawn = positions ? 0 : await withdrawExecutable(db, ctx.scope, today);
    const input: ConditionInput = { rules: ctx.rules, day: judgeDay, book, reading, positions, flags, flagHistory: await flagHistory(db, ctx.scope) };
    const sells = positions ? await proposeSells(db, ctx, { rules: ctx.rules, day: judgeDay, book, reading, readingOn, positions, flags }) : 0;

    const details = { decisionDate: day, redFlags: flags.map((f) => `${f.code}:${f.basis}`), sellProposals: sells };
    // 不写当日决策的各支都复核开着的轮次（第 6 轮审查 F2）；写决策的那一支由 decideDay 作废。
    const voidedIn = async (): Promise<Record<string, VoidedRound[]>> => {
      const voided = await reviewRounds(db, ctx, input);
      return voided.length ? { roundsVoided: voided } : {};
    };
    if (day === null) {
      // 任务记失败、原因写明，事务照常提交（红线停买、卖出建议、作废的轮次留在库里）；不写判断凭据，等日历补上后再判断。
      const failed: JobResult = { status: "failed", reason: "calendar-unavailable", details: { ...details, today, ...(await voidedIn()) } };
      return positions ? failed : { ...failed, details: { ...failed.details, mismatchWithdrawn } };
    }
    const existing = (await db.query<{ id: string }>("select id from decisions where scope = $1 and decision_date = $2::date", [ctx.scope, day])).rows[0];
    let result: JobResult;
    if (existing) {
      const withdrawn = await recheck(db, ctx, input);
      result = { status: "ok", reason: `decision-exists:${day}`, details: { ...details, decisionId: existing.id, withdrawn, ...(await voidedIn()) } };
    } else if (day !== today) {
      // 盘前（交易日 20:30 之前）补不了上一个交易日的决策：只判红线、提卖出、撤掉没核对过的旧买入。
      const withdrawn = (await withdrawUnchecked(db, ctx, day, today)) > 0;
      result = { status: "ok", reason: `decision-missed:${day}`, details: { ...details, withdrawn, ...(await voidedIn()) } };
    } else if (!todaysReading(reading, day) && ctx.now < easternInstant(day, WAIT_READING_UNTIL)) {
      // prices.daily 每 5 分钟重试；当天只写一条决策，先等行情，红线和卖出照常提交。
      result = { status: "deferred", reason: "waiting-for-reading", details: { ...details, ...(await voidedIn()) } };
    } else {
      const rounds = await latestRounds(db, ctx.scope);
      const outcome = await decideDay({ ...input, rounds, broken: await brokenTiers(db, ctx.scope, ctx.rules, rounds, day), closeOn });
      const d = await writeDecision(db, ctx, day, outcome, flags, sells);
      // decideDay 记下的中断（开着的或已过期的一轮作废），和 reviewRounds 一样写进任务记录。
      const voided: VoidedRound[] = outcome.rounds.flatMap((r) => {
        const was = rounds.get(r.tier)?.status;
        if (r.status !== "void" || !r.id || (was !== "open" && was !== "expired")) return [];
        const unmet = outcome.results.filter((c) => c.tier === r.tier && c.state === "unmet").map((c) => c.key);
        return [{ tier: r.tier, roundId: r.id, was, reason: `condition-unmet:${unmet.join(",")}` }];
      });
      result = {
        status: "ok",
        details: { ...details, decisionId: d.id, conclusion: d.conclusion, tier: outcome.candidate?.tier ?? null, blocked: outcome.gates.map((g) => `${g.tier}:${g.key}`), ...(voided.length ? { roundsVoided: voided } : {}) },
      };
    }
    // 还没写当日决策时不算判断过：旧决策还有效，不能让它带着没核对过的新披露去下单。
    if (result.status === "ok") for (const j of judging) await recordCompletion(db, { scope: ctx.scope, stage: "judge", accession: j.accession, sourceHash: j.sourceHash, factsHash: j.factsHash, done: true, at: cutoff, producedBy: JOB });
    return positions ? result : { ...result, status: "failed", reason: "position-mismatch", details: { ...result.details, mismatchWithdrawn } };
  });
}
