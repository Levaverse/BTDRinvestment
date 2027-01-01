import Decimal from "decimal.js";
import { DateTime } from "luxon";
import { isAddress } from "viem";
import { z } from "zod";
import type { FollowerRecord, Resolved } from "@/lib/auth/session";
import { RunClosedError, withSessionWrite, withViewer } from "@/lib/auth/session";
import { tradingDay } from "@/lib/calendar";
import { claimRegisteredAt } from "@/lib/contracts/follow";
import { latestReading } from "@/lib/contracts/price-reading";
import { webSubmittedAt } from "@/lib/contracts/web-clock";
import type { Queryable } from "@/lib/db/types";
import { enabledChainsFor, receiveConfigFor, type EnabledChain } from "@/lib/policy/receive";
import { loadRules } from "@/lib/policy/rules";
import { followOpenTo, readFollowSwitch } from "@/lib/state/system-state";
import { readChecks } from "./claims";
import { checkRedeemSignature, allowedChainIds } from "./redeem-sign";
import { currentLock, JOB, type Row } from "./store";

// 跟投页与 W-35、W-37 两个网页入口（plan 2.9、4.8；docs/wiring.md"契约补充·W-35 到 W-37"）。
// 网页只写"指令"性质的行（登记、赎回申请）；核对、执行都由 runner 的 follow.* 任务做。
// 身份只取会话绑定的跟投人（requireFollower 的结果），不认正文里自称的身份；写入以跟投人身份经行级权限。

type Follower = Resolved & { follower: FollowerRecord };

export class WebRejected extends Error {
  readonly status: 400 | 409;
  readonly reason: string;
  constructor(status: 400 | 409, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

const system = <T,>(fn: (db: Queryable) => Promise<T>) => withViewer({ kind: "system" }, fn, { readOnly: true });
/** 网页写入一律经 W-13/W-23 的运行门禁：已清理的 e2e- 范围回 409 run-not-active，什么都不写。 */
async function asFollower<T>(f: Follower, fn: (db: Queryable) => Promise<T>): Promise<T> {
  try {
    return await withSessionWrite(f, fn);
  } catch (error) {
    if (error instanceof RunClosedError) throw new WebRejected(409, "run-not-active");
    throw error;
  }
}

/** 收款地址这一块显示不显示（plan 1.3"跟投开关"、2.9"入金"）：开关为 on，或为 test 且是测试账号；锁定为开放（还没有锁定记录也算开放）。 */
async function receiveOpen(db: Queryable, f: Follower): Promise<{ open: boolean; reason: string; chains: EnabledChain[] }> {
  const { followSwitch } = await readFollowSwitch(db, f.viewer.scope);
  if (!followOpenTo(followSwitch, f.follower)) return { open: false, reason: "follow-switch-off", chains: [] };
  const lock = await currentLock(db, f.viewer.scope);
  if (lock && lock.state !== "open") return { open: false, reason: `lock-${lock.state}`, chains: [] };
  return { open: true, reason: "", chains: enabledChainsFor(f.viewer.scope, await readChecks(db, f.viewer.scope)) };
}

// ── W-35 POST /api/follow/claims ──
const ClaimBody = z.object({
  chainId: z.number().int().positive(),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/).refine((x) => new Decimal(x).gt(0)),
  payoutAddress: z.string().refine((x) => isAddress(x)),
});

export async function submitClaim(f: Follower, body: unknown) {
  await asFollower(f, async () => undefined);
  const parsed = ClaimBody.safeParse(body);
  if (!parsed.success) throw new WebRejected(400, "bad-body");
  const { chainId, amount, payoutAddress } = parsed.data;
  const rules = loadRules();
  const gate = await system(async (db) => ({ ...(await receiveOpen(db, f)), registeredAt: await claimRegisteredAt(db, f.viewer.scope) }));
  if (!gate.open) throw new WebRejected(409, gate.reason);
  if (!gate.chains.some((c) => c.chainId === chainId)) throw new WebRejected(409, "chain-not-open");
  const row = await asFollower(f, async (db) => (await db.query<{ id: string; registered_at: unknown; window_start: unknown; window_end: unknown }>(
    `insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, registered_at, window_start, window_end, status)
     select $1, $2, $3, $4, $5, $6, t, t - make_interval(mins => $8), t + make_interval(mins => $9), 'searching'
       from (select coalesce($7::timestamptz, now()) as t) as clock
     returning id, registered_at, window_start, window_end`,
    [f.viewer.scope, JOB.web, f.follower.id, chainId, amount, payoutAddress.toLowerCase(), gate.registeredAt, rules.follow.claimWindowBeforeMinutes, rules.follow.claimWindowAfterMinutes],
  )).rows[0]);
  if (!row) throw new Error("登记没写进去");
  const at = (v: unknown) => new Date(String(v instanceof Date ? v.toISOString() : v)).toISOString();
  return { claimId: row.id, status: "searching", registeredAt: at(row.registered_at), windowStart: at(row.window_start), windowEnd: at(row.window_end) };
}

// ── W-37 POST /api/follow/redemptions ──
const RedeemBody = z.object({
  chainId: z.number().int(),
  message: z.object({ appId: z.string(), signer: z.string(), nonce: z.string(), signedAt: z.string() }),
  signature: z.string(),
});

const OPEN_EXEC = ["pending", "selling", "payable"];

export async function submitRedemption(f: Follower, body: unknown) {
  await asFollower(f, async () => undefined);
  const parsed = RedeemBody.safeParse(body);
  if (!parsed.success) throw new WebRejected(400, "bad-body");
  const { chainId, message, signature } = parsed.data;
  const rules = loadRules();
  const stepClock = await system((db) => webSubmittedAt(db, f.viewer.scope));
  try {
    return await asFollower(f, async (db) => {
      // 提交时刻由数据库给（live 的写入策略要求 submitted_at = now()）；固定时钟的场景取最近一步的时钟（W-37）。
      const t = (await db.query<{ t: unknown }>("select coalesce($1::timestamptz, now()) as t", [stepClock])).rows[0]?.t;
      const submittedAt = new Date(String(t instanceof Date ? t.toISOString() : t));
      const verdict = await checkRedeemSignature({
        scope: f.viewer.scope, chainId, message, signature, submittedAt, signer: f.follower.signerAddress, maxAgeSeconds: rules.follow.signatureMaxAgeSeconds,
      });
      if (!verdict.ok) throw new WebRejected(400, verdict.reason);
      // 一次性编号用过的先判，返回它自己的原因（W-37：不被"已在处理"盖掉）。
      const used = (await db.query("select 1 from redeem_nonces where scope = $1 and nonce = $2", [f.viewer.scope, message.nonce])).rows.length > 0;
      if (used) throw new WebRejected(400, "nonce-used");
      const busy = (await db.query(
        "select 1 from redemptions where scope = $1 and follower_id = $2 and verify_status <> 'rejected' and exec_status = any($3::text[])",
        [f.viewer.scope, f.follower.id, OPEN_EXEC],
      )).rows.length > 0;
      if (busy) throw new WebRejected(409, "redemption-in-progress");
      await db.query(
        "insert into redeem_nonces (scope, produced_by, follower_id, nonce, used_at) values ($1, $2, $3, $4, $5)",
        [f.viewer.scope, JOB.web, f.follower.id, message.nonce, submittedAt.toISOString()],
      );
      const inserted = (await db.query<{ id: string }>(
        `insert into redemptions (scope, produced_by, follower_id, trigger_kind, signature, typed_message, app_id, chain_id, nonce, signed_at, submitted_at, verify_status, exec_status)
         values ($1, $2, $3, 'self', $4, $5::jsonb, $6, $7, $8, $9, $10, 'pending', 'pending') returning id`,
        [f.viewer.scope, JOB.web, f.follower.id, signature, JSON.stringify(message), message.appId, chainId, message.nonce, message.signedAt, submittedAt.toISOString()],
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
export type ClaimView = { id: string; status: string; chainName: string; amount: string; eta: string | null };
export type InvestView = {
  principal: string;
  share: string | null;
  shares: string;
  estimate: string | null;
  canRedeem: boolean;
  receive: { address: string; chains: Array<{ chainId: number; name: string; receiveAddress: string }> } | null;
  claims: ClaimView[];
};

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
  }), { readOnly: true });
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
      return { id: String(c.id), status, chainName: chainConf(scope, Number(c.chain_id))?.name ?? String(c.chain_id), amount: money(String(c.amount)), eta: waiting ? etaText(chainConf(scope, Number(c.chain_id))?.finalityMinutes ?? 30, at) : null };
    }),
  };
}

function chainConf(scope: string, chainId: number) {
  return receiveConfigFor(scope).chains.find((c) => c.chainId === chainId) ?? null;
}
