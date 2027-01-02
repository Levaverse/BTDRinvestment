import { toCommand, type Command } from "@/lib/contracts/command";
import { latestConfirmQuote } from "@/lib/contracts/confirm-quote";
import { latestDecision, type Decision } from "@/lib/contracts/decision";
import { approvedFollowers, claimCandidates, followerFunding, openClaims, type Follower, type FollowClaim } from "@/lib/contracts/follow";
import { payoutHistory, type Payout } from "@/lib/contracts/payout";
import { OrderStatus } from "@/lib/contracts/order";
import { latestReading } from "@/lib/contracts/price-reading";
import { readPositions, type Position } from "@/lib/contracts/position";
import { openProposal, reminderCandidates, type SellProposal } from "@/lib/contracts/sell-proposal";
import type { SystemState } from "@/lib/contracts/system-state";
import { webSubmittedAt } from "@/lib/contracts/web-clock";
import type { Queryable } from "@/lib/db/types";
import { statusIssues } from "@/lib/notify/outbox";
import { jobIssues } from "@/lib/runner/job-runs";
import { readSystemState } from "@/lib/state/system-state";
import type { Kind } from "./kinds";
import { readPauseSnapshot, type PauseSnapshot } from "./pause-snapshot";
import type { CommandContext, CommandRecord, OrderOutcome, SellFacts } from "./status-guide";
import { consistentRead, type Watch } from "./snapshot";
import { inFlightCommands } from "./submit";
import { isInFlight, occupiedTx, type Occupied } from "./tx-use";

// 控制台页面读的数据，都经地基接线的读取函数：W-05 latestReading、W-08 latestDecision、W-04 statusIssues、W-19 jobIssues、
// W-11 openProposal 与 reminderCandidates、W-02 补充 latestConfirmQuote、W-29 payoutHistory、W-31（含 followerFunding、claimCandidates）；
// 实际生效的暂停级别按 W-22 effectivePause 的口径，由 pause-snapshot.ts#readPauseSnapshot 和系统状态同一条语句读出。
// 系统状态经 W-03 readSystemState；列出本板块提交过的指令及其状态直接读 commands（console 是这张表的提供者，W-10）。
// 每一页要一起看的对象和指令，经 snapshot.ts#consistentRead 读成同一份（审查 r3）：页面上的每一处显示都从这一份派生，
// 不会出现同一张付款单既待付又已付、暂停级别和"暂停已生效"对不上之类的拼接。各页核对哪些表，见 docs/decisions/console.md C19。
type Row = Record<string, unknown>;

/** 页面上的"现在"：和提交指令写 submitted_at 用同一个表达式（固定时钟的场景取步骤时钟，否则数据库 now()）。 */
export async function webNow(db: Queryable, scope: string): Promise<Date> {
  const stepClock = await webSubmittedAt(db, scope);
  const at = (await db.query<{ t: Date | string }>("select coalesce($1::timestamptz, now()) as t", [stepClock])).rows[0]?.t;
  return new Date(at ?? Date.now());
}

/** 网页只读系统状态（W-03 readSystemState）：缺行为 null，状态页显示"无法判断"。 */
export async function readState(db: Queryable, scope: string): Promise<SystemState | null> {
  const r = await readSystemState(db, scope);
  return r.found ? r.state : null;
}

/** 指令加上 commands.reason（核验或执行的简短原因代码），页面分别显示核验状态和执行结果（审查 r4 F3）。 */
export const toRecord = (scope: string, r: Row): CommandRecord => ({ ...toCommand(scope, r), reason: typeof r.reason === "string" && r.reason !== "" ? r.reason : null });

/** limit 传 null 是不限条数：要从记录里推断某个对象状态的读取不能截断，截断只用于历史列表（审查 r6 F1）。 */
export async function recentCommands(db: Queryable, scope: string, kinds: ReadonlyArray<Kind>, limit: number | null = 20): Promise<CommandRecord[]> {
  const r = await db.query<Row>("select * from commands where scope = $1 and kind = any($2::text[]) order by submitted_at desc, id desc limit $3", [scope, [...kinds], limit]);
  return r.rows.map((x) => toRecord(scope, x));
}

export { readPauseSnapshot };

// ---------- 状态页 ----------
export type Issue = { kind: "job" | "delivery" | "overdue" | "refused"; text: string; at: string | null };
export type StatusData = {
  state: SystemState | null;
  pendingPause: boolean;
  /** 实际生效的暂停级别（系统状态与未处理的暂停指令合在一起，同 W-22 effectivePause 的口径）；缺状态行为 null，页面显示"无法判断"。 */
  effective: "none" | "buy" | "all" | null;
  decision: Decision | null;
  decisionError: string | null;
  positions: Position[] | null;
  positionsError: string | null;
  close: { day: string; price: string } | null;
  issues: Issue[];
  deliveryFailed: boolean;
};

const JOB_KIND_TEXT = { failed: "失败", crashed: "中断", stuck: "开始后久未结束" } as const;

export async function readStatus(db: Queryable, scope: string): Promise<StatusData> {
  const now = await webNow(db, scope);
  const { state, pendingPause, effective } = await readPauseSnapshot(db, scope);
  let decision: Decision | null = null;
  let decisionError: string | null = null;
  try {
    decision = await latestDecision(db, scope);
  } catch {
    decisionError = "决策读不出";
  }
  let positions: Position[] | null = null;
  let positionsError: string | null = null;
  try {
    positions = await readPositions(db, scope);
  } catch {
    positionsError = "成交与订单对不上，持仓读不出";
  }
  const reading = await latestReading(db, scope);
  const close = "status" in reading || !reading.closePrimary ? null : { day: reading.tradingDay, price: reading.closePrimary };
  const issues: Issue[] = [];
  for (const j of await jobIssues(db, scope, now)) issues.push({ kind: "job", text: `${j.job}：${JOB_KIND_TEXT[j.kind]}${j.reason ? `（${j.reason}）` : ""}`, at: j.at });
  const notes = await statusIssues(db, scope);
  for (const n of notes) {
    const what = n.template === "heartbeat-failed" ? "心跳" : n.template;
    if (n.kind === "delivery-failed") issues.push({ kind: "delivery", text: what, at: n.createdAt });
    else if (n.kind === "overdue") issues.push({ kind: "overdue", text: `处理已超期：${what}`, at: n.createdAt });
    else issues.push({ kind: "refused", text: `收件人不合规，没有发出：${what}`, at: n.createdAt });
  }
  return { state, pendingPause, effective, decision, decisionError, positions, positionsError, close, issues, deliveryFailed: notes.some((n) => n.kind === "delivery-failed") };
}

// ---------- 卖出 ----------
/**
 * 卖出确认页：facts 是状态表（status-guide.ts#sellGuide）要的全部事实——建议、担保它的指令（没有时取最近一条卖出确认）、
 * 确认有效期、订单与成交、等后台处理的"稍后""拒绝"。页面显示的状态、有效期、按钮和提示都从它派生（审查 r5）。
 */
export type ProposalView = {
  proposal: SellProposal | null;
  facts: SellFacts | null;
  candidateFloor: string | null;
  now: Date;
  /** 显示的是还在途的确认时，比它晚提交、已经有结果的其他确认（只列在记录里，不改状态，审查 r6 F3）。 */
  others: CommandRecord[];
};

/** 卖出确认的有效期（payload.expiresAt）；没写或读不出为 null，按已失效算（W-10 verifiedCommands 同样不返回）。 */
export function confirmationExpiry(c: Pick<Command, "payload">): Date | null {
  const v = c.payload.expiresAt;
  const at = typeof v === "string" ? new Date(v) : null;
  return at && Number.isFinite(at.getTime()) ? at : null;
}

// 订单与成交由 trading 写（plan 第 5 节：OrderIntent、Fill 的使用方有 console）；卖出订单按 proposal_id 关联到建议（plan 2.7）。
const SELL_WATCH: ReadonlyArray<Watch> = [{ table: "sell_proposals" }, { table: "commands", kinds: ["sell", "later", "reject", "manual-sell"] }, { table: "order_intents" }, { table: "fills" }];

/** 一条建议的卖出订单：最近一个尝试号的状态，所有尝试的下单股数（取最近一次）与成交股数合计。没有订单为 null。 */
export async function orderOutcome(db: Queryable, scope: string, proposalId: string): Promise<OrderOutcome | null> {
  const r = await db.query<{ status: string; quantity: string; filled: string }>(
    `select o.status, o.quantity::text as quantity,
            (select coalesce(sum(f.quantity), 0)::text from fills f join order_intents x on x.scope = f.scope and x.id = f.order_intent_id
              where x.scope = $1 and x.proposal_id = $2 and x.side = 'SELL') as filled
       from order_intents o where o.scope = $1 and o.proposal_id = $2 and o.side = 'SELL' order by o.attempt desc, o.created_at desc limit 1`,
    [scope, proposalId],
  );
  const row = r.rows[0];
  const status = row ? OrderStatus.safeParse(row.status) : null;
  return row && status?.success ? { status: status.data, quantity: row.quantity, filled: row.filled } : null;
}

/** 卖出确认页：建议、这条建议上的指令、担保它的指令、订单与成交核对成同一份（审查 r3），状态与按钮不会各按一份显示。 */
export async function readProposal(db: Queryable, scope: string, id: string): Promise<ProposalView> {
  const now = await webNow(db, scope);
  return consistentRead(db, scope, SELL_WATCH, () => readProposalAt(db, scope, id, now));
}

async function readProposalAt(db: Queryable, scope: string, id: string, now: Date): Promise<ProposalView> {
  const opened = await openProposal(db, scope, id, now);
  const proposal = opened.status === "invalid" ? opened.proposal : opened;
  if (!proposal) return { proposal: null, facts: null, candidateFloor: null, now, others: [] };
  const r = await db.query<Row>("select * from commands where scope = $1 and target = $2 and kind in ('sell', 'later', 'reject') order by submitted_at desc, id desc", [scope, id]);
  const commands = r.rows.map((x) => toRecord(scope, x));
  // 担保这条建议的指令：规则建议是 sell，主动卖出是 manual-sell（建议上的 command_id）。
  // 还没担保时先取仍在途、没过有效期的确认（已核验的取最早那条，后台按提交时间先处理它；再是待核验的），
  // 都没有才取最近一条：较新的失败确认不能盖过还会卖出的那一条（审查 r6 F3）。
  const g = (await db.query<Row>("select c.* from sell_proposals p join commands c on c.scope = p.scope and c.id = p.command_id where p.scope = $1 and p.id = $2", [scope, id])).rows[0];
  const confirmations = commands.filter((c) => c.kind === "sell");
  const live = confirmations.filter((c) => isInFlight(c) && (confirmationExpiry(c)?.getTime() ?? 0) >= now.getTime()).reverse();
  const command = (g ? toRecord(scope, g) : null) ?? live.find((c) => c.verifyStatus === "verified") ?? live[0] ?? confirmations[0] ?? null;
  const others = command && isInFlight(command) ? confirmations.filter((c) => !isInFlight(c) && Date.parse(c.submittedAt) > Date.parse(command.submittedAt)) : [];
  const answer = commands.find((c) => (c.kind === "later" || c.kind === "reject") && c.execStatus === "pending" && c.verifyStatus !== "failed");
  const facts: SellFacts = {
    proposal,
    command,
    commandExpiry: command ? confirmationExpiry(command) : null,
    order: await orderOutcome(db, scope, id),
    pendingAnswer: answer ? (answer.kind as "later" | "reject") : null,
  };
  // 建议没有价格下限（W-21 voidAndReask 重新询问的）：按现在的确认报价给出候选下限，提交时服务端复核（submit.ts）。
  const quote = opened.status !== "invalid" && proposal.priceFloor === null ? await latestConfirmQuote(db, scope, now) : null;
  const candidateFloor = quote && !("status" in quote) ? quote.priceFloor : null;
  return { proposal, facts, candidateFloor, now, others };
}

export type ProposalListItem = { id: string; tier: string; shares: string; reason: string; validUntil: string; status: SellProposal["status"]; source: SellProposal["source"] };

/** 卖出页：待回答的建议与提交过的主动卖出核对成同一份（审查 r3）；持仓与确认报价来源各自独立，提交时服务端按这一刻复核（submit.ts）。 */
export async function readSellPage(db: Queryable, scope: string) {
  const now = await webNow(db, scope);
  return consistentRead(db, scope, SELL_WATCH, () => readSellPageAt(db, scope, now));
}

/** 主动卖出指令在历史里要的事实（status-guide.ts#commandGuide）：确认到没到期、它建的建议的订单结果。 */
async function manualSellContext(db: Queryable, scope: string, commands: ReadonlyArray<CommandRecord>, now: Date): Promise<Record<string, CommandContext>> {
  const out: Record<string, CommandContext> = {};
  for (const c of commands) {
    const p = (await db.query<{ id: string; shares: string; valid_until: Date | string; status: string }>("select id, shares::text as shares, valid_until, status from sell_proposals where scope = $1 and command_id = $2", [scope, c.id])).rows[0];
    const expiry = confirmationExpiry(c);
    const proposalEnd = p ? new Date(p.valid_until) : null;
    const expired = expiry === null || expiry < now || (proposalEnd !== null && proposalEnd < now);
    out[c.id] = { expired, voided: p?.status === "void", order: p ? await orderOutcome(db, scope, p.id) : null, shares: p?.shares ?? (typeof c.payload.shares === "string" ? c.payload.shares : null) };
  }
  return out;
}

async function readSellPageAt(db: Queryable, scope: string, now: Date) {
  // 待发起人回答的建议（open、later、没过有效期）经 W-11 reminderCandidates 列出，详情经 openProposal 读。
  const proposals: ProposalListItem[] = [];
  for (const c of await reminderCandidates(db, scope, now)) {
    const p = await openProposal(db, scope, c.id, now);
    if (p.status === "invalid") continue;
    proposals.push({ id: p.id, tier: p.tier, shares: p.shares, reason: p.reason, validUntil: p.validUntil, status: p.status, source: p.source });
  }
  let positions: Position[] = [];
  let positionsError = false;
  try {
    positions = await readPositions(db, scope);
  } catch {
    positionsError = true;
  }
  // 主动卖出的确认时价格取 runner 保存的确认报价（G-g3-03，latestConfirmQuote）：不可用时不能提交。
  // 页面同时展示按它算的价格下限（W-02 latestConfirmQuote 的 priceFloor，即 × 0.98 向上取到分）；提交时带回，服务端按它核对（审查 r1 F2）。
  const quote = await latestConfirmQuote(db, scope, now);
  const reference = "status" in quote ? null : quote.price;
  const referenceFloor = "status" in quote ? null : quote.priceFloor;
  const commands = await recentCommands(db, scope, ["manual-sell"], 10);
  const contexts = await manualSellContext(db, scope, commands, now);
  return { proposals, positions, positionsError, reference, referenceFloor, commands, contexts };
}

// ---------- 暂停与恢复 ----------
const CONTROL_KINDS = ["pause", "resume"] as const satisfies ReadonlyArray<Kind>;
export type ControlsData = PauseSnapshot & { commands: CommandRecord[]; resumeInFlight: boolean };

/**
 * 暂停恢复页（审查 r3 F4）：和首页用同一个 readPauseSnapshot（系统状态与未处理的暂停指令同一条语句），显示实际生效的级别；
 * 暂停指令已生效、后台还没落账时如实说明。列出的指令和"有没有在途的恢复"与状态核对成同一份（系统状态、暂停与恢复指令）。
 */
export async function readControls(db: Queryable, scope: string): Promise<ControlsData> {
  return consistentRead(db, scope, [{ table: "system_state" }, { table: "commands", kinds: CONTROL_KINDS }], async () => {
    const snapshot = await readPauseSnapshot(db, scope);
    const commands = await recentCommands(db, scope, CONTROL_KINDS, 10);
    const resumeInFlight = (await inFlightCommands(db, scope, ["resume"])).length > 0;
    return { ...snapshot, commands, resumeInFlight };
  });
}

// ---------- 跟投人 ----------
export type Candidate = { txHash: string; amount: string; blockTime: string | null };
// 名单和登记页不带登录邮箱（审查 r4 F2）：plan 第 5 节 Follower 的登录邮箱只用来发到账邮件（由 follow 写进通知），控制台用跟投人编号关联登记。
/** followerListed：这条登记的跟投人在不在批准名单里。 */
export type ClaimView = FollowClaim & { candidates: Candidate[]; followerListed: boolean };
export type FollowerView = Omit<Follower, "email"> & { principal: string; revocable: boolean };

/** 名单上给页面的字段：不含登录邮箱。 */
const withoutEmail = ({ scope, id, privyUserId, signerAddress, approvedAt, status, testAccount }: Follower): Omit<Follower, "email"> => ({ scope, id, privyUserId, signerAddress, approvedAt, status, testAccount });

const FOLLOWER_KINDS = ["approve-follower", "revoke-follower", "end-follow", "assign-transfer", "moved-in"] as const satisfies ReadonlyArray<Kind>;
const FOLLOWER_WATCH: ReadonlyArray<Watch> = [{ table: "followers" }, { table: "follow_claims" }, { table: "follow_deposits" }, { table: "commands", kinds: FOLLOWER_KINDS }];

/** 跟投人页：名单、本金与能否撤销、登记与候选、提交过的指令核对成同一份（审查 r3）。 */
export async function readFollowers(db: Queryable, scope: string) {
  return consistentRead(db, scope, FOLLOWER_WATCH, () => readFollowersOnce(db, scope));
}

async function readFollowersOnce(db: Queryable, scope: string) {
  const followers = await approvedFollowers(db, scope);
  // 本金与能不能撤销批准经 W-31 followerFunding（plan 2.9：有过任何一条跟投登记、或已计入本金，就不能撤销）。
  const funding = new Map((await followerFunding(db, scope)).map((f) => [f.followerId, f]));
  const claims = await openClaims(db, scope);
  const listed = new Set(followers.map((f) => f.id));
  const views: ClaimView[] = [];
  for (const c of claims) {
    let candidates: Candidate[] = [];
    if (c.status === "pending_review") {
      const found = await claimCandidates(db, scope, c.id);
      if ("candidates" in found) candidates = found.candidates;
    }
    views.push({ ...c, candidates, followerListed: listed.has(c.followerId) });
  }
  const commands = await recentCommands(db, scope, FOLLOWER_KINDS, 20);
  return {
    followers: followers.map<FollowerView>((f) => ({ ...withoutEmail(f), principal: funding.get(f.id)?.creditedPrincipal ?? "0", revocable: funding.get(f.id)?.revocable ?? false })),
    claims: views,
    commands,
  };
}

// ---------- 付款单 ----------
export const PAYOUT_KINDS = ["payout-proof", "payout-readdress", "settle-manually"] as const satisfies ReadonlyArray<Kind>;
export type PayoutsData = { payouts: Payout[]; commands: CommandRecord[]; inFlight: Command[]; occupied: Occupied };

/**
 * 付款单页（审查 r3 F1）：付款单只读一次（W-29 payoutHistory，全部版本），分栏由页面从这同一份记录按状态表划分（status-guide.ts#payoutBoard），
 * 不再另读 openPayouts；付款单、提交过的指令、在途指令核对成同一份，核销恰好在中间提交时整组重读。
 */
export async function readPayouts(db: Queryable, scope: string): Promise<PayoutsData> {
  return consistentRead(db, scope, [{ table: "payouts" }, { table: "commands", kinds: PAYOUT_KINDS }], async () => {
    const payouts = await payoutHistory(db, scope);
    // 每张单的状态要从它自己的全部凭证里推断：这里不限条数，页面的历史列表再截断（审查 r6 F1）。
    const commands = await recentCommands(db, scope, PAYOUT_KINDS, null);
    const inFlight = await inFlightCommands(db, scope, PAYOUT_KINDS);
    return { payouts, commands, inFlight, occupied: occupiedTx(payouts, inFlight) };
  });
}
