import { toCommand, type Command } from "@/lib/contracts/command";
import { latestConfirmQuote } from "@/lib/contracts/confirm-quote";
import { latestDecision, type Decision } from "@/lib/contracts/decision";
import { approvedFollowers, claimCandidates, followerFunding, openClaims, type Follower, type FollowClaim } from "@/lib/contracts/follow";
import { payoutHistory, type Payout } from "@/lib/contracts/payout";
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
import type { CommandRecord } from "./command-status";
import { consistentRead, type Watch } from "./snapshot";
import { inFlightCommands } from "./submit";
import { occupiedTx, type Occupied } from "./tx-use";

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

export async function recentCommands(db: Queryable, scope: string, kinds: ReadonlyArray<Kind>, limit = 20): Promise<CommandRecord[]> {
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
/** validUntil：显示的有效期，已确认的取建议和担保它的那条指令两者较早的。sellLapsed：最近一条卖出确认已核验，但有效期已过。 */
export type ProposalView = { proposal: SellProposal | null; validUntil: string | null; invalid: boolean; sellLapsed: boolean; candidateFloor: string | null; commands: CommandRecord[] };

/** 卖出确认的有效期（payload.expiresAt）；没写或读不出为 null，按已失效算（W-10 verifiedCommands 同样不返回）。 */
function confirmationExpiry(c: Command): Date | null {
  const v = c.payload.expiresAt;
  const at = typeof v === "string" ? new Date(v) : null;
  return at && Number.isFinite(at.getTime()) ? at : null;
}
const lapsed = (c: Command, now: Date): boolean => {
  const at = confirmationExpiry(c);
  return at === null || at < now;
};

const SELL_WATCH: ReadonlyArray<Watch> = [{ table: "sell_proposals" }, { table: "commands", kinds: ["sell", "later", "reject", "manual-sell"] }];

/** 卖出确认页：建议、这条建议上的指令、担保它的指令核对成同一份（审查 r3），"已确认"和"同意卖出"按钮不会各按一份显示。 */
export async function readProposal(db: Queryable, scope: string, id: string): Promise<ProposalView> {
  const now = await webNow(db, scope);
  return consistentRead(db, scope, SELL_WATCH, () => readProposalAt(db, scope, id, now));
}

async function readProposalAt(db: Queryable, scope: string, id: string, now: Date): Promise<ProposalView> {
  const opened = await openProposal(db, scope, id, now);
  const r = await db.query<Row>("select * from commands where scope = $1 and target = $2 and kind in ('sell', 'later', 'reject') order by submitted_at desc, id desc", [scope, id]);
  const commands = r.rows.map((x) => toRecord(scope, x));
  const latestSell = commands.find((c) => c.kind === "sell");
  const sellLapsed = latestSell?.verifyStatus === "verified" && lapsed(latestSell, now);
  if (opened.status === "invalid") return { proposal: opened.proposal, validUntil: opened.proposal?.validUntil ?? null, invalid: true, sellLapsed, candidateFloor: null, commands };
  if (opened.status === "confirmed") {
    // 已确认的建议只在担保它的那条指令也没过期时有效（W-10 到期后不再交给 trading）。规则建议是 sell，主动卖出是 manual-sell。
    const g = (await db.query<Row>("select c.* from sell_proposals p join commands c on c.scope = p.scope and c.id = p.command_id where p.scope = $1 and p.id = $2", [scope, id])).rows[0];
    const guarantor = g ? toCommand(scope, g) : null;
    const until = guarantor ? confirmationExpiry(guarantor) : null;
    const validUntil = until && until < new Date(opened.validUntil) ? until.toISOString() : opened.validUntil;
    return { proposal: opened, validUntil, invalid: guarantor !== null && lapsed(guarantor, now), sellLapsed, candidateFloor: null, commands };
  }
  // 建议没有价格下限（W-21 voidAndReask 重新询问的）：按现在的确认报价给出候选下限，提交时服务端复核（submit.ts）。
  const quote = opened.priceFloor === null ? await latestConfirmQuote(db, scope, now) : null;
  const candidateFloor = quote && !("status" in quote) ? quote.priceFloor : null;
  return { proposal: opened, validUntil: opened.validUntil, invalid: false, sellLapsed, candidateFloor, commands };
}

export type ProposalListItem = { id: string; tier: string; shares: string; reason: string; validUntil: string; status: string; source: string };

/** 卖出页：待回答的建议与提交过的主动卖出核对成同一份（审查 r3）；持仓与确认报价来源各自独立，提交时服务端按这一刻复核（submit.ts）。 */
export async function readSellPage(db: Queryable, scope: string) {
  const now = await webNow(db, scope);
  return consistentRead(db, scope, SELL_WATCH, () => readSellPageAt(db, scope, now));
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
  return { proposals, positions, positionsError, reference, referenceFloor, commands };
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
 * 付款单页（审查 r3 F1）：付款单只读一次（W-29 payoutHistory，全部版本），待付与历史由页面从这同一份记录划分（tx-use.ts#splitPayouts），
 * 不再另读 openPayouts；付款单、提交过的指令、在途指令核对成同一份，核销恰好在中间提交时整组重读。
 */
export async function readPayouts(db: Queryable, scope: string): Promise<PayoutsData> {
  return consistentRead(db, scope, [{ table: "payouts" }, { table: "commands", kinds: PAYOUT_KINDS }], async () => {
    const payouts = await payoutHistory(db, scope);
    const commands = await recentCommands(db, scope, PAYOUT_KINDS, 30);
    const inFlight = await inFlightCommands(db, scope, PAYOUT_KINDS);
    return { payouts, commands, inFlight, occupied: occupiedTx(payouts, inFlight) };
  });
}
