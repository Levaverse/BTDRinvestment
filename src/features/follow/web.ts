import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { isAddress } from "viem";
import { z } from "zod";
import type { FollowerRecord, Resolved } from "@/lib/auth/session";
import { RunClosedError, withFollowClaimGate, withSessionWrite, withViewer } from "@/lib/auth/session";
import { ActionAuthRejected, beginActionAuth, consumeActionAuth, verifyActionAuth, type ActionKind } from "@/lib/auth/step-up";
import { tradingDay } from "@/lib/calendar";
import { claimRegisteredAt } from "@/lib/contracts/follow";
import { FollowGateClosed } from "@/lib/contracts/follow-gate";
import { latestReading } from "@/lib/contracts/price-reading";
import { webSubmittedAt } from "@/lib/contracts/web-clock";
import type { Queryable } from "@/lib/db/types";
import { enabledChainsFor, receiveConfigFor, type EnabledChain } from "@/lib/policy/receive";
import { loadRules } from "@/lib/policy/rules";
import { followOpenTo, readFollowSwitch } from "@/lib/state/system-state";
import { readChecks } from "./claims";
import { checkRedeemSignature, allowedChainIds } from "./redeem-sign";
import { currentLock, freezeKey, isUuid, JOB, type Row } from "./store";

// 跟投页与 W-35、W-37 两个网页入口（plan 2.9、4.8；docs/wiring.md"契约补充·W-35 到 W-37"）。
// 网页只写"指令"性质的行（登记、赎回申请）；核对、执行都由 runner 的 follow.* 任务做。
// 身份只取会话绑定的跟投人（requireFollower 的结果），不认正文里自称的身份；写入以跟投人身份经行级权限。

type Follower = Resolved & { follower: FollowerRecord };

export class WebRejected extends Error {
  readonly status: 400 | 403 | 409 | 429 | 503;
  readonly reason: string;
  constructor(status: 400 | 403 | 409 | 429 | 503, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

const system = <T,>(fn: (db: Queryable) => Promise<T>) => withViewer({ kind: "system" }, fn, { readOnly: true });
/** 网页写入的共同拒绝：已清理的范围 409、跟投门禁关着 409、本次操作认证没通过 403（核验不了 503）。事务整个回滚，什么都不写。 */
async function rejecting<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof RunClosedError) throw new WebRejected(409, "run-not-active");
    if (error instanceof FollowGateClosed) throw new WebRejected(409, error.reason);
    if (error instanceof ActionAuthRejected) throw new WebRejected(error.status, error.reason);
    throw error;
  }
}

/** 网页写入一律经 W-13/W-23 的运行门禁。 */
const asFollower = <T,>(f: Follower, fn: (db: Queryable) => Promise<T>): Promise<T> => rejecting(() => withSessionWrite(f, fn));

/**
 * 收款地址这一块显示不显示（plan 1.3"跟投开关"、2.9"入金"）：开关为 on，或为 test 且是测试账号；锁定为开放。
 * 审查 F3：还没有锁定记录时不开放（由 runner 的 follow.lock 先幂等建首条开放锁），免得登记落在截止与冻结都管不到的范围里。
 */
async function receiveOpen(db: Queryable, f: Follower): Promise<{ open: boolean; reason: string; chains: EnabledChain[] }> {
  const { followSwitch } = await readFollowSwitch(db, f.viewer.scope);
  if (!followOpenTo(followSwitch, f.follower)) return { open: false, reason: "follow-switch-off", chains: [] };
  const lock = await currentLock(db, f.viewer.scope);
  if (!lock) return { open: false, reason: "lock-missing", chains: [] };
  if (lock.state !== "open") return { open: false, reason: `lock-${lock.state}`, chains: [] };
  return { open: true, reason: "", chains: enabledChainsFor(f.viewer.scope, await readChecks(db, f.viewer.scope)) };
}

// ── W-35 POST /api/follow/claims ──
const ClaimBody = z.object({
  chainId: z.number().int().positive(),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/).refine((x) => new Decimal(x).gt(0)),
  payoutAddress: z.string().refine((x) => isAddress(x)),
  actionAuth: z.unknown().optional(),
});

// 审查 F13：资金入口的服务端上限（板块内的可撤回小决定，见 docs/decisions/follow.md）。按会话绑定的跟投人计，在写入事务里
// 先取这位跟投人的事务级咨询锁再数，同一人并发提交也不会一起越过上限；数的是数据库 created_at（默认 now()），不看场景时钟。
export const WEB_LIMITS = {
  /** 还没有结果的登记（查找中、已看到、待核实）最多几条：每条都要 runner 按窗口去链上查。 */
  openClaims: 3,
  /** 10 分钟里最多写几条登记、用几个一次性编号（赎回）。 */
  writesPer10Min: 6,
} as const;

async function serializeFollower(db: Queryable, f: Follower): Promise<void> {
  await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`follow-web:${f.viewer.scope}:${f.follower.id}`]);
}

async function recentWrites(db: Queryable, table: "follow_claims" | "redeem_nonces" | "action_auth_challenges", f: Follower): Promise<number> {
  const r = (await db.query<{ n: string }>(
    `select count(*)::text as n from ${table} where scope = $1 and follower_id = $2 and created_at > now() - interval '10 minutes'`,
    [f.viewer.scope, f.follower.id],
  )).rows[0];
  return Number(r?.n ?? 0);
}

export async function submitClaim(f: Follower, body: unknown) {
  await asFollower(f, async () => undefined);
  const parsed = ClaimBody.safeParse(body);
  if (!parsed.success) throw new WebRejected(400, "bad-body");
  const { chainId, amount, payoutAddress, actionAuth } = parsed.data;
  const rules = loadRules();
  // 本次操作认证（plan 1.2）在写事务之外核验，在写登记的同一事务里消费。
  const verified = await rejecting(() => verifyActionAuth(f, "follow-claim", actionAuth));
  const before = await system(async (db) => ({
    chains: enabledChainsFor(f.viewer.scope, await readChecks(db, f.viewer.scope)),
    registeredAt: await claimRegisteredAt(db, f.viewer.scope),
  }));
  // 批准、开关、锁定的判断和写入在同一个事务里，和"关开关、截止、撤销批准、结束跟投"串行（docs/wiring.md"跟投登记门禁"）。
  const row = await rejecting(() => withFollowClaimGate(f, async (db) => {
    await consumeActionAuth(db, f, verified, "follow-claim");
    if (!before.chains.some((c) => c.chainId === chainId)) throw new WebRejected(409, "chain-not-open");
    await serializeFollower(db, f);
    const open = Number((await db.query<{ n: string }>(
      "select count(*)::text as n from follow_claims where scope = $1 and follower_id = $2 and status in ('searching', 'seen', 'pending_review')",
      [f.viewer.scope, f.follower.id],
    )).rows[0]?.n ?? 0);
    if (open >= WEB_LIMITS.openClaims) throw new WebRejected(409, "too-many-open-claims");
    if ((await recentWrites(db, "follow_claims", f)) >= WEB_LIMITS.writesPer10Min) throw new WebRejected(429, "rate-limited");
    return (await db.query<{ id: string; registered_at: unknown; window_start: unknown; window_end: unknown }>(
      `insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, registered_at, window_start, window_end, status)
       select $1, $2, $3, $4, $5, $6, t, t - make_interval(mins => $8), t + make_interval(mins => $9), 'searching'
         from (select coalesce($7::timestamptz, now()) as t) as clock
       returning id, registered_at, window_start, window_end`,
      [f.viewer.scope, JOB.web, f.follower.id, chainId, amount, payoutAddress.toLowerCase(), before.registeredAt, rules.follow.claimWindowBeforeMinutes, rules.follow.claimWindowAfterMinutes],
    )).rows[0];
  }));
  if (!row) throw new Error("登记没写进去");
  const at = (v: unknown) => new Date(String(v instanceof Date ? v.toISOString() : v)).toISOString();
  return { claimId: row.id, status: "searching", registeredAt: at(row.registered_at), windowStart: at(row.window_start), windowEnd: at(row.window_end) };
}

// ── 本次操作认证的发挑战入口（W-35、W-37 的 actionAuth）──
const AuthBody = z.object({ action: z.enum(["follow-claim", "follow-redeem"]), method: z.string(), relyingParty: z.string().max(200).optional() });

/** 发一条挑战：同一位跟投人 10 分钟里最多这么多条（每条都会落库、通行密钥还要请求 Privy）。 */
export const CHALLENGES_PER_10_MIN = 20;

export async function startActionAuth(f: Follower, body: unknown, deps: Parameters<typeof beginActionAuth>[3] = {}) {
  await asFollower(f, async () => undefined);
  const parsed = AuthBody.safeParse(body);
  if (!parsed.success) throw new WebRejected(400, "bad-body");
  const action: ActionKind = parsed.data.action;
  const count = await withViewer({ kind: "follower", followerId: f.follower.id }, (db) => recentWrites(db, "action_auth_challenges", f), { readOnly: true });
  if (count >= CHALLENGES_PER_10_MIN) throw new WebRejected(429, "rate-limited");
  return rejecting(() => beginActionAuth(f, action, parsed.data, deps));
}

// ── W-37 POST /api/follow/redemptions ──
const RedeemBody = z.object({
  chainId: z.number().int(),
  message: z.object({ appId: z.string(), signer: z.string(), nonce: z.string(), signedAt: z.string() }),
  signature: z.string(),
  actionAuth: z.unknown().optional(),
});

const OPEN_EXEC = ["pending", "selling", "payable"];
const dbDate = (t: unknown) => new Date(String(t instanceof Date ? t.toISOString() : t));

export async function submitRedemption(f: Follower, body: unknown) {
  await asFollower(f, async () => undefined);
  const parsed = RedeemBody.safeParse(body);
  if (!parsed.success) throw new WebRejected(400, "bad-body");
  const { chainId, message, signature, actionAuth } = parsed.data;
  const rules = loadRules();
  const stepClock = await system((db) => webSubmittedAt(db, f.viewer.scope));
  const check = (submittedAt: Date) => checkRedeemSignature({
    scope: f.viewer.scope, chainId, message, signature, submittedAt, signer: f.follower.signerAddress, maxAgeSeconds: rules.follow.signatureMaxAgeSeconds,
  });
  // 顺序（docs/wiring.md W-37）：签名专用钱包的签名先核对，再核验本次操作认证（都在写事务之外），写事务里先消费认证再写。
  const early = await check(await system(async (db) => dbDate((await db.query<{ t: unknown }>("select coalesce($1::timestamptz, now()) as t", [stepClock])).rows[0]?.t)));
  if (!early.ok) throw new WebRejected(400, early.reason);
  const verified = await rejecting(() => verifyActionAuth(f, "follow-redeem", actionAuth));
  try {
    return await asFollower(f, async (db) => {
      await consumeActionAuth(db, f, verified, "follow-redeem");
      await serializeFollower(db, f);
      // 提交时刻由数据库给（live 的写入策略要求 submitted_at = now()、used_at = now()）；固定时钟的场景取最近一步的时钟（W-37）。
      // 审查 F1：两行的时刻都在 INSERT 里写 coalesce($n::timestamptz, now())（同一事务的 now() 相同），不把数据库时间读进 Date
      // 再写回去——Date 只到毫秒，微秒被截掉后过不了 live 的两条写入策略。读进 Date 的这一份只用来判断签名时间新不新。
      const t = (await db.query<{ t: unknown }>("select coalesce($1::timestamptz, now()) as t", [stepClock])).rows[0]?.t;
      const verdict = await check(dbDate(t));
      if (!verdict.ok) throw new WebRejected(400, verdict.reason);
      // 一次性编号用过的先判，返回它自己的原因（W-37：不被"已在处理"盖掉）。
      const used = (await db.query("select 1 from redeem_nonces where scope = $1 and nonce = $2", [f.viewer.scope, message.nonce])).rows.length > 0;
      if (used) throw new WebRejected(400, "nonce-used");
      const busy = (await db.query(
        "select 1 from redemptions where scope = $1 and follower_id = $2 and verify_status <> 'rejected' and exec_status = any($3::text[])",
        [f.viewer.scope, f.follower.id, OPEN_EXEC],
      )).rows.length > 0;
      if (busy) throw new WebRejected(409, "redemption-in-progress");
      if ((await recentWrites(db, "redeem_nonces", f)) >= WEB_LIMITS.writesPer10Min) throw new WebRejected(429, "rate-limited");
      await db.query(
        "insert into redeem_nonces (scope, produced_by, follower_id, nonce, used_at) values ($1, $2, $3, $4, coalesce($5::timestamptz, now()))",
        [f.viewer.scope, JOB.web, f.follower.id, message.nonce, stepClock],
      );
      const inserted = (await db.query<{ id: string }>(
        `insert into redemptions (scope, produced_by, follower_id, trigger_kind, signature, typed_message, app_id, chain_id, nonce, signed_at, submitted_at, verify_status, exec_status)
         values ($1, $2, $3, 'self', $4, $5::jsonb, $6, $7, $8, $9, coalesce($10::timestamptz, now()), 'pending', 'pending') returning id`,
        [f.viewer.scope, JOB.web, f.follower.id, signature, JSON.stringify(message), message.appId, chainId, message.nonce, message.signedAt, stepClock],
      )).rows[0];
      if (!inserted) throw new Error("赎回没写进去");
      return { redemptionId: inserted.id, status: "pending" as const };
    });
  } catch (error) {
    // 并发时由唯一索引挡下：一次性编号（别人用过的编号本人读不到）或"同一人只有一条处理中的赎回"。
    const pg = error as { code?: string; constraint?: string; message?: string };
    if (pg && pg.code === "23505") {
      if (String(pg.constraint ?? pg.message ?? "").includes("nonce")) throw new WebRejected(400, "nonce-used");
      throw new WebRejected(409, "redemption-in-progress");
    }
    throw error;
  }
}

// ── 冻结付款单 POST /api/follow/payouts/<编号>/freeze（plan 2.9"例外"）──
const FreezeBody = z.object({ version: z.number().int().positive() });

/**
 * 跟投人要换收款地址：先停掉本人这张待付单的付款。只认会话绑定的跟投人、他看到的那个版本；这里只写请求，
 * follow.payouts 执行（冻结只停付款；换地址仍由发起人核实身份后在控制台带动态码登记）。重复提交不重复写。
 */
export async function requestPayoutFreeze(f: Follower, payoutId: string, body: unknown) {
  await asFollower(f, async () => undefined);
  const parsed = FreezeBody.safeParse(body);
  if (!parsed.success || !isUuid(payoutId)) throw new WebRejected(400, "bad-body");
  const { version } = parsed.data;
  const stepClock = await system((db) => webSubmittedAt(db, f.viewer.scope));
  return asFollower(f, async (db) => {
    await serializeFollower(db, f);
    const p = (await db.query<Row>(
      "select version, status, mismatch_reason, tx_hash from payouts where scope = $1 and id = $2 and follower_id = $3",
      [f.viewer.scope, payoutId, f.follower.id],
    )).rows[0];
    if (!p) throw new WebRejected(403, "forbidden");
    const stoppable = p.status === "pending" || (p.status === "mismatch" && p.mismatch_reason !== "short" && p.tx_hash === null);
    if (Number(p.version) !== version || !stoppable) throw new WebRejected(409, "payout-changed");
    const nonce = freezeKey(f.follower.id, payoutId.toLowerCase(), version);
    const used = (await db.query("select 1 from redeem_nonces where scope = $1 and nonce = $2", [f.viewer.scope, nonce])).rows.length > 0;
    if (!used) {
      if ((await recentWrites(db, "redeem_nonces", f)) >= WEB_LIMITS.writesPer10Min) throw new WebRejected(429, "rate-limited");
      await db.query(
        "insert into redeem_nonces (scope, produced_by, follower_id, nonce, used_at) values ($1, $2, $3, $4, coalesce($5::timestamptz, now())) on conflict do nothing",
        [f.viewer.scope, JOB.web, f.follower.id, nonce, stepClock],
      );
    }
    return { payoutId, version, status: "freeze-requested" as const };
  });
}

/** 赎回签名用哪条链的编号：跟投人登记的链；没有就取第一条开放的链。 */
export async function redeemChainFor(f: Follower): Promise<number | null> {
  const chain = await withViewer({ kind: "follower", followerId: f.follower.id }, async (db) => (await db.query<{ chain_id: number }>(
    "select chain_id from follow_claims where scope = $1 and follower_id = $2 order by (status = 'moved_in') desc, registered_at desc limit 1",
    [f.viewer.scope, f.follower.id],
  )).rows[0]?.chain_id ?? null, { readOnly: true });
  const allowed = allowedChainIds(f.viewer.scope);
  return chain !== null && allowed.includes(Number(chain)) ? Number(chain) : (allowed[0] ?? null);
}

/** 签名时间：固定时钟的场景取最近一步的时钟，否则取当前时刻（ISO，到秒）。 */
export async function signingTime(f: Follower): Promise<string> {
  const clock = await system((db) => webSubmittedAt(db, f.viewer.scope));
  return new Date(clock ?? Date.now()).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// ── 跟投页读数 ──
/** 付款单在跟投页上的样子（审查 F15）：状态按付款单原样（待付、等待链上核对、已付、金额不符、多付、冻结、人工结清），核销了的带交易编号。 */
export type PayoutView = { id: string; kind: string; amount: string; status: string; txHash: string | null };
/** 退款进度：done 只在退款单这条链（含补付）都核销、没有还欠着的单时为真（审查 F15：退款单刚生成不算已退款）。 */
export type RefundView = { done: boolean; payouts: PayoutView[] };
export type ClaimView = { id: string; status: string; chainName: string; amount: string; eta: string | null; refund: RefundView | null };
/** 本人最近一条赎回（会话绑定身份读，刷新后照样看得到）：open 为处理中（待执行、卖出中、待付款）。 */
export type RedemptionView = { id: string; trigger: string; execStatus: string; verifyStatus: string; open: boolean; paid: boolean; submittedAt: string; payouts: PayoutView[] };
export type InvestView = {
  principal: string;
  share: string | null;
  shares: string;
  estimate: string | null;
  canRedeem: boolean;
  receive: { address: string; chains: Array<{ chainId: number; name: string; receiveAddress: string }> } | null;
  claims: ClaimView[];
  redemption: RedemptionView | null;
};

const OWED = new Set(["pending", "awaiting_chain", "frozen"]);
const owed = (p: { status: string; mismatchReason: string | null }) => OWED.has(p.status) || (p.status === "mismatch" && p.mismatchReason !== "short");
const APPLIED_STATUS = new Set(["paid", "overpaid", "settled"]);
const isoOf = (v: unknown) => new Date(String(v instanceof Date ? v.toISOString() : v)).toISOString();

const money = (x: Decimal.Value) => new Decimal(x).toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2);

/** 预计时间（CR-005）：美股常规时段约 5 分钟看到转账，其他时间约 1 小时；再过这条链的最终确认时间确认到账。按登记时刻算。 */
export function etaText(finalityMinutes: number, at: Date): string {
  const ny = DateTime.fromJSDate(at).setZone("America/New_York");
  const day = tradingDay(ny.toISODate() ?? "");
  const minutes = ny.hour * 60 + ny.minute;
  const hm = (v: string | null) => (v ? Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5)) : NaN);
  const regular = day.isTradingDay && minutes >= hm(day.open) && minutes < hm(day.close);
  return `预计约 ${regular ? "5 分钟" : "1 小时"}内看到你的转账，再约 ${finalityMinutes} 分钟确认到账`;
}

export async function investView(f: Follower, projection: { principal: string | null; shareNumerator: string | null; shareDenominator: string | null; creditedPrincipal: string }): Promise<InvestView> {
  const scope = f.viewer.scope;
  const mine = await withViewer({ kind: "follower", followerId: f.follower.id }, async (db) => ({
    ledger: (await db.query<Row>("select available::text, reserved::text, payable::text, shares::text from holder_ledger where scope = $1 and holder = $2", [scope, f.follower.id])).rows[0],
    claims: (await db.query<Row>("select id, status, chain_id, amount::text, registered_at from follow_claims where scope = $1 and follower_id = $2 order by registered_at desc, id", [scope, f.follower.id])).rows,
    redemption: (await db.query<Row>(
      "select id, trigger_kind, verify_status, exec_status, submitted_at from redemptions where scope = $1 and follower_id = $2 order by submitted_at desc, created_at desc, id limit 1",
      [scope, f.follower.id],
    )).rows[0],
    payouts: (await db.query<Row>(
      `select id, kind, amount::text as amount, status, mismatch_reason, tx_hash, redemption_id, refund_claim_id from payouts
        where scope = $1 and follower_id = $2 and status <> 'void' order by created_at, version, id`,
      [scope, f.follower.id],
    )).rows,
  }), { readOnly: true });
  const payouts = mine.payouts.map((p) => ({
    view: { id: String(p.id), kind: String(p.kind), amount: money(String(p.amount)), status: String(p.status), txHash: APPLIED_STATUS.has(String(p.status)) || p.mismatch_reason === "short" ? ((p.tx_hash as string | null) ?? null) : null } satisfies PayoutView,
    status: String(p.status), mismatchReason: (p.mismatch_reason as string | null) ?? null, redemptionId: (p.redemption_id as string | null) ?? null, claimId: (p.refund_claim_id as string | null) ?? null,
  }));
  const refundOf = (claimId: string): RefundView | null => {
    const chain = payouts.filter((p) => p.redemptionId === null && p.claimId === claimId);
    if (chain.length === 0) return null;
    return { done: !chain.some(owed) && chain.some((p) => APPLIED_STATUS.has(p.status)), payouts: chain.map((p) => p.view) };
  };
  const red = mine.redemption;
  const redemption: RedemptionView | null = red ? (() => {
    const id = String(red.id);
    const chain = payouts.filter((p) => p.redemptionId === id);
    const exec = String(red.exec_status);
    return {
      id, trigger: String(red.trigger_kind), execStatus: exec, verifyStatus: String(red.verify_status), submittedAt: isoOf(red.submitted_at),
      open: String(red.verify_status) !== "rejected" && ["pending", "selling", "payable"].includes(exec), paid: exec === "paid",
      payouts: chain.map((p) => p.view),
    };
  })() : null;
  const shared = await system(async (db) => ({ gate: await receiveOpen(db, f), reading: await latestReading(db, scope) }));
  const shares = new Decimal(String(mine.ledger?.shares ?? "0"));
  const close = "closePrimary" in shared.reading && shared.reading.closePrimary !== null ? new Decimal(shared.reading.closePrimary) : null;
  const principal = projection.principal ?? projection.creditedPrincipal;
  // 份额按"分子 / 分母"写出（plan 2.9 分子分母都存、4.8 看份额；锁定用例 follow:approved-view 按这个写法断言），括号里另给百分比方便看。
  const share = projection.shareNumerator && projection.shareDenominator && new Decimal(projection.shareDenominator).gt(0)
    ? `${money(projection.shareNumerator)} / ${money(projection.shareDenominator)}（${new Decimal(projection.shareNumerator).div(projection.shareDenominator).times(100).toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2)}%）`
    : null;
  const equity = ["available", "reserved", "payable"].reduce((s, k) => s.plus(String(mine.ledger?.[k] ?? "0")), shares);
  const chains = shared.gate.open ? shared.gate.chains : [];
  return {
    principal: money(principal),
    share,
    shares: shares.toFixed(0) === shares.toFixed() ? shares.toFixed(0) : shares.toFixed(),
    estimate: close ? money(shares.times(close)) : null,
    canRedeem: equity.gt(0) || new Decimal(principal).gt(0),
    receive: chains.length > 0 ? { address: chains[0]?.receiveAddress ?? "", chains: chains.map((c) => ({ chainId: c.chainId, name: c.name, receiveAddress: c.receiveAddress })) } : null,
    claims: mine.claims.map((c) => {
      const status = String(c.status);
      const at = new Date(String(c.registered_at instanceof Date ? c.registered_at.toISOString() : c.registered_at));
      const waiting = status === "searching" || status === "seen";
      return {
        id: String(c.id), status, chainName: chainConf(scope, Number(c.chain_id))?.name ?? String(c.chain_id), amount: money(String(c.amount)),
        eta: waiting ? etaText(chainConf(scope, Number(c.chain_id))?.finalityMinutes ?? 30, at) : null, refund: status === "refunded" ? refundOf(String(c.id)) : null,
      };
    }),
    redemption,
  };
}

function chainConf(scope: string, chainId: number) {
  return receiveConfigFor(scope).chains.find((c) => c.chainId === chainId) ?? null;
}
