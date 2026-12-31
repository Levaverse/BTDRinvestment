import { toCommand, type Command } from "@/lib/contracts/command";
import { latestConfirmQuote } from "@/lib/contracts/confirm-quote";
import { latestDecision, type Decision } from "@/lib/contracts/decision";
import { approvedFollowers, claimCandidates, followerFunding, openClaims, type Follower, type FollowClaim } from "@/lib/contracts/follow";
import { openPayouts, payoutHistory, type Payout } from "@/lib/contracts/payout";
import { latestReading } from "@/lib/contracts/price-reading";
import { readPositions, type Position } from "@/lib/contracts/position";
import { openProposal, reminderCandidates, type SellProposal } from "@/lib/contracts/sell-proposal";
import { toSystemState, type SystemState } from "@/lib/contracts/system-state";
import { webSubmittedAt } from "@/lib/contracts/web-clock";
import type { Queryable } from "@/lib/db/types";
import { statusIssues } from "@/lib/notify/outbox";
import { jobIssues } from "@/lib/runner/job-runs";
import { effectivePause } from "@/lib/state/pending-pause";
import { readSystemState } from "@/lib/state/system-state";
import type { Kind } from "./kinds";
import { inFlightCommands } from "./submit";
import { occupiedTx, type Occupied } from "./tx-use";

// 控制台页面读的数据，都经地基接线的读取函数：W-05 latestReading、W-08 latestDecision、W-04 statusIssues、W-19 jobIssues、
// W-11 openProposal 与 reminderCandidates、W-02 补充 latestConfirmQuote、W-22、W-29、W-31（含 followerFunding、claimCandidates）。
// 系统状态经 W-03 readSystemState；列出本板块提交过的指令及其状态直接读 commands（console 是这张表的提供者，W-10）。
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

export async function recentCommands(db: Queryable, scope: string, kinds: ReadonlyArray<Kind>, limit = 20): Promise<Command[]> {
  const r = await db.query<Row>("select * from commands where scope = $1 and kind = any($2::text[]) order by submitted_at desc, id desc limit $3", [scope, [...kinds], limit]);
  return r.rows.map((x) => toCommand(scope, x));
}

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

/**
 * 系统状态和"有没有还没处理的暂停指令"在同一条语句里读（同一个快照，审查 r1 F3；和 W-22 effectivePause 同样的写法）。
 * 分两次查时，runner 恰好在中间把暂停指令落实成全停并标为已处理，第一次读到旧的 none、第二次又看不到这条指令，首页就会显示"正常"。
 * 只用 select，不建行、不加锁（W-03 补充：网页只读系统状态）；缺状态行时 state 为 null。
 */
export async function readPauseSnapshot(db: Queryable, scope: string): Promise<{ state: SystemState | null; pendingPause: boolean; effective: StatusData["effective"] }> {
  const row = (await db.query<Row & { state_found: boolean; pending_pause_cmd: boolean }>(
    `select s.*, s.scope is not null as state_found,
            exists (select 1 from commands c where c.scope = k.scope and c.kind = 'pause' and c.exec_status = 'pending') as pending_pause_cmd
       from (select $1::text as scope) k left join system_state s on s.scope = k.scope`,
    [scope],
  )).rows[0];
  const state = row?.state_found === true ? toSystemState(scope, row) : null;
  const pendingPause = row?.pending_pause_cmd === true;
  return { state, pendingPause, effective: state === null ? null : pendingPause ? "all" : state.pauseLevel };
}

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
export type ProposalView = { proposal: SellProposal | null; validUntil: string | null; invalid: boolean; sellLapsed: boolean; candidateFloor: string | null; commands: Command[] };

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

export async function readProposal(db: Queryable, scope: string, id: string): Promise<ProposalView> {
  const now = await webNow(db, scope);
  const opened = await openProposal(db, scope, id, now);
  const r = await db.query<Row>("select * from commands where scope = $1 and target = $2 and kind in ('sell', 'later', 'reject') order by submitted_at desc, id desc", [scope, id]);
  const commands = r.rows.map((x) => toCommand(scope, x));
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

export async function readSellPage(db: Queryable, scope: string) {
  const now = await webNow(db, scope);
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
export async function readControls(db: Queryable, scope: string) {
  const state = await readState(db, scope);
  const effective = await effectivePause(db, scope);
  const commands = await recentCommands(db, scope, ["pause", "resume"], 10);
  return { state, effective, commands };
}

// ---------- 跟投人 ----------
export type Candidate = { txHash: string; amount: string; blockTime: string | null };
export type ClaimView = FollowClaim & { candidates: Candidate[]; followerEmail: string | null };
export type FollowerView = Follower & { principal: string; revocable: boolean };

export async function readFollowers(db: Queryable, scope: string) {
  const followers = await approvedFollowers(db, scope);
  // 本金与能不能撤销批准经 W-31 followerFunding（plan 2.9：有过任何一条跟投登记、或已计入本金，就不能撤销）。
  const funding = new Map((await followerFunding(db, scope)).map((f) => [f.followerId, f]));
  const claims = await openClaims(db, scope);
  const emails = new Map(followers.map((f) => [f.id, f.email]));
  const views: ClaimView[] = [];
  for (const c of claims) {
    let candidates: Candidate[] = [];
    if (c.status === "pending_review") {
      const found = await claimCandidates(db, scope, c.id);
      if ("candidates" in found) candidates = found.candidates;
    }
    views.push({ ...c, candidates, followerEmail: emails.get(c.followerId) ?? null });
  }
  const commands = await recentCommands(db, scope, ["approve-follower", "revoke-follower", "end-follow", "assign-transfer", "moved-in"], 20);
  return {
    followers: followers.map<FollowerView>((f) => ({ ...f, principal: funding.get(f.id)?.creditedPrincipal ?? "0", revocable: funding.get(f.id)?.revocable ?? false })),
    claims: views,
    commands,
  };
}

// ---------- 付款单 ----------
export async function readPayouts(db: Queryable, scope: string): Promise<{ open: Payout[]; history: Payout[]; commands: Command[]; inFlight: Command[]; occupied: Occupied }> {
  const open = await openPayouts(db, scope);
  const history = await payoutHistory(db, scope);
  const commands = await recentCommands(db, scope, ["payout-proof", "payout-readdress", "settle-manually"], 30);
  const inFlight = await inFlightCommands(db, scope, ["payout-proof", "payout-readdress", "settle-manually"]);
  return { open, history, commands, inFlight, occupied: occupiedTx(history, inFlight) };
}
