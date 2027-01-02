import Decimal from "decimal.js";
import { CommandKind, toCommand, type Command } from "@/lib/contracts/command";
import { Address, PrivyUserId, TxHash, Uuid } from "@/lib/contracts/common";
import { confirmPriceFloor, latestConfirmQuote } from "@/lib/contracts/confirm-quote";
import { approvedFollowers, assignmentPath, claimCandidates, revocationCheck } from "@/lib/contracts/follow";
import { readPositions } from "@/lib/contracts/position";
import { openProposal } from "@/lib/contracts/sell-proposal";
import { payoutHistory, type Payout } from "@/lib/contracts/payout";
import { webSubmittedAt } from "@/lib/contracts/web-clock";
import type { Queryable } from "@/lib/db/types";
import { needsCode, type Kind } from "./kinds";
import { latestPauseAt, pauseSnapshot, readPauseSnapshot } from "./pause-snapshot";
import { consistentRead, SnapshotUnstable, type Watch } from "./snapshot";
import { nextSessionEnd } from "./time";
import { amountText } from "./ui/format";
import { acceptsProof, occupiedTx, txUse } from "./tx-use";

// 网页只写指令（plan 1.1 第 2 条、4.6，W-36）：同一个事务写 commands 一行（核验、执行都是 pending，produced_by 为 console.web）
// 和 command_secrets 一行（动态码）。核验由 console.commands 按数据库生成的提交时间做。
// 卖出类指令的内容（股数、价格下限、确认时价格、有效期）由服务端按数据库里的建议和持仓算，不信任请求里自报的数。
export const WEB_PRODUCER = "console.web";

// 入队前限速（docs/decisions/console.md C12 F7）：一个范围只有一个发起人账号，按范围数这一分钟里已写入的指令。
// "暂停全部交易"是紧急操作，不限、也不排队等限速用的锁。
export const RATE_WINDOW_SECONDS = 60;
export const RATE_MAX = 20;

export type SubmitInput = { kind: unknown; target?: unknown; payload?: unknown; code?: unknown };
export type Prepared = { kind: Kind; target: string | null; payload: Record<string, string>; code: string | null };
export type Rejection = { ok: false; status: 400 | 409 | 413 | 429; reason: string };
export type Accepted = { ok: true; commandId: string };

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const reject = (reason: string, status: Rejection["status"] = 400): Rejection => ({ ok: false, status, reason });

function objectOf(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** 正数股数（十进制字符串，最多 8 位小数）。是否整股由 trading 按交易规则在发单前查（docs/decisions/foundation.md）。 */
function positiveShares(v: unknown): string | null {
  const s = str(v);
  if (!s || !/^\d+(\.\d{1,8})?$/.test(s)) return null;
  return new Decimal(s).gt(0) ? new Decimal(s).toFixed() : null;
}

/** 还没处理完的指令（待核验，或已核验、等后台执行），不限条数。 */
export async function inFlightCommands(db: Queryable, scope: string, kinds: ReadonlyArray<Kind>): Promise<Command[]> {
  const r = await db.query<Record<string, unknown>>(
    "select * from commands where scope = $1 and kind = any($2::text[]) and exec_status = 'pending' and verify_status in ('pending', 'verified') order by submitted_at, id",
    [scope, [...kinds]],
  );
  return r.rows.map((x) => toCommand(scope, x));
}

// 付款单指令只对对应状态的付款单（plan 2.9"算账与付款"、4.6 console:payout-mark、console:payout-readdress；审查 r1 F1、r2 F1）：
// 提交付款凭证只对待付的，和凭证没核销的"金额不符"（tx-use.ts#acceptsProof，更正凭证；少付走补付单）；登记新收款地址只对冻结的；人工结清只对多付的。
// 付款单每个版本一个编号，已被新版本取代的旧版本什么都不收。
// 提交事务里按这一刻的付款单校验（不合就 409，指令和动态码都不写），runner 核验动态码时再复核一次（verify.ts）。
export const PAYOUT_OPEN_FOR = {
  "payout-proof": acceptsProof,
  "payout-readdress": (p) => p.status === "frozen",
  "settle-manually": (p) => p.status === "overpaid",
} as const satisfies Partial<Record<Kind, (p: Payout) => boolean>>;
export type PayoutKind = keyof typeof PAYOUT_OPEN_FOR;
export const isPayoutKind = (kind: string): kind is PayoutKind => kind in PAYOUT_OPEN_FOR;

export type PayoutCheck = { ok: true; payout: Payout } | { ok: false; reason: "payout-not-found" | "payout-changed" };

/** 这张付款单现在能不能接这种指令；seenVersion 是指令里记下的版本（提交时核对过的），给了就要一致。 */
export function payoutOpenFor(payouts: ReadonlyArray<Payout>, kind: PayoutKind, id: string, seenVersion?: string | null): PayoutCheck {
  const payout = payouts.find((p) => p.id === id);
  if (!payout) return { ok: false, reason: "payout-not-found" };
  if (payouts.some((p) => p.previousId === id) || !PAYOUT_OPEN_FOR[kind](payout)) return { ok: false, reason: "payout-changed" };
  if (seenVersion != null && seenVersion !== String(payout.version)) return { ok: false, reason: "payout-changed" };
  return { ok: true, payout };
}

const REVOKE_WATCH: ReadonlyArray<Watch> = [{ table: "followers" }, { table: "follow_claims" }, { table: "follow_deposits" }];

/** 付款凭证查重依据的两样（付款历史、在途的付款凭证指令）核对成同一份（审查 r3 F2）。 */
const PROOF_WATCH: ReadonlyArray<Watch> = [{ table: "payouts" }, { table: "commands", kinds: ["payout-proof"] }];

async function proofBasis(db: Queryable, scope: string): Promise<{ payouts: Payout[]; inFlight: Command[] }> {
  return consistentRead(db, scope, PROOF_WATCH, async () => ({ payouts: await payoutHistory(db, scope), inFlight: await inFlightCommands(db, scope, ["payout-proof"]) }));
}

/** 这条指令之前占着编号的在途凭证：已核验、等执行的，和比它先提交、还在待核验的（同时待核验时先提交的先放行）。 */
function aheadOf(self: { id: string; submittedAt: Date }) {
  const at = self.submittedAt.getTime();
  return (c: Command): boolean => {
    if (c.id === self.id) return false;
    if (c.verifyStatus === "verified") return true;
    const t = new Date(c.submittedAt).getTime();
    return t < at || (t === at && c.id < self.id);
  };
}

/**
 * runner 核验时的复核（审查 r1 F1、r3 F2）：付款单指令按这一刻的付款单再查一次；付款凭证还要按这一刻再查一次交易编号，
 * 提交之后被别的付款单核销了（付款历史里已占用）、或被另一条先到的凭证占着，都不放行。付款历史与在途凭证核对成同一份。
 * 不是付款单指令返回 null；两次重读都不稳定时抛 SnapshotUnstable（调用方留待下一轮）。
 */
export async function payoutCommandStale(db: Queryable, scope: string, self: { id: string; kind: string; target: string | null; payload: unknown; submittedAt: Date }): Promise<string | null> {
  const { kind } = self;
  if (!isPayoutKind(kind)) return null;
  const p = objectOf(self.payload);
  const id = self.target ?? str(p.payoutId);
  if (!id) return "payout-required";
  if (kind !== "payout-proof") {
    const check = payoutOpenFor(await payoutHistory(db, scope), kind, id, str(p.payoutVersion));
    return check.ok ? null : check.reason;
  }
  const { payouts, inFlight } = await proofBasis(db, scope);
  const check = payoutOpenFor(payouts, kind, id, str(p.payoutVersion));
  if (!check.ok) return check.reason;
  const tx = str(p.txHash);
  if (!tx || !TxHash.safeParse(tx).success) return "tx-required";
  const use = txUse(check.payout.chainId, tx, occupiedTx(payouts, inFlight.filter(aheadOf(self))));
  return use === "free" ? null : use === "used" ? "tx-already-used" : "tx-in-flight";
}

/** 这一分钟里提交的指令是不是已经到上限；按范围取事务级咨询锁，同时来的请求不会一起越过上限。 */
async function rateLimited(db: Queryable, scope: string, submittedAt: Date): Promise<boolean> {
  await db.query("select pg_advisory_xact_lock(hashtextextended('console-submit:' || $1, 0))", [scope]);
  const since = new Date(submittedAt.getTime() - RATE_WINDOW_SECONDS * 1000).toISOString();
  const r = await db.query<{ n: string }>("select count(*)::text as n from commands where scope = $1 and produced_by = $2 and kind <> 'pause' and submitted_at > $3", [scope, WEB_PRODUCER, since]);
  return Number(r.rows[0]?.n ?? 0) >= RATE_MAX;
}

/**
 * 校验并补全一条指令（在提交事务里调用，submittedAt 是这条指令将要写入的提交时刻）。
 * 返回要写入的种类、对象和内容；不合格式返回 400，对象状态不允许返回 409。
 */
export async function prepareCommand(db: Queryable, scope: string, input: SubmitInput, submittedAt: Date): Promise<Prepared | Rejection> {
  const parsedKind = CommandKind.safeParse(input.kind);
  if (!parsedKind.success) return reject("unknown-kind");
  const kind = parsedKind.data;
  const payload = objectOf(input.payload);
  const target = str(input.target);
  let code: string | null = null;
  if (needsCode(kind)) {
    code = typeof input.code === "string" ? input.code : null;
    if (!code || !/^\d{6}$/.test(code)) return reject("code-format");
  } else if (input.code !== undefined && input.code !== null) {
    // 免码的三种带了码也拒绝，不存（W-36 补充 CommandSubmission）。
    return reject("code-not-allowed");
  }
  const done = (t: string | null, p: Record<string, string>): Prepared => ({ kind, target: t, payload: p, code });

  switch (kind) {
    case "pause":
    case "end-follow":
      return done(null, {});
    case "later":
    case "reject": {
      const id = target ?? str(payload.proposalId);
      if (!id || !Uuid.safeParse(id).success) return reject("proposal-required");
      const found = await openProposal(db, scope, id, submittedAt);
      if (found.status === "invalid" || (found.status !== "open" && found.status !== "later")) return reject("proposal-invalid", 409);
      return done(id, { proposalId: id });
    }
    case "sell": {
      const id = target ?? str(payload.proposalId);
      if (!id || !Uuid.safeParse(id).success) return reject("proposal-required");
      const found = await openProposal(db, scope, id, submittedAt);
      if (found.status === "invalid" || (found.status !== "open" && found.status !== "later")) return reject("proposal-invalid", 409);
      // 确认绑定这条建议的股数、价格下限和有效期（plan 4.6 console:bound）：有效期到提交之后的下一个常规时段结束。
      // 建议本身先过期的，按建议的有效期失效（openProposal 判"已失效"），两者取先到的那个由使用方各自核对。
      const expiresAt = nextSessionEnd(submittedAt);
      // 确认时价格取 runner 保存的确认报价（W-02 latestConfirmQuote，docs/wiring.md"确认规则建议的报价"）；价格下限沿用建议原有的
      // （W-11 answerProposal 要两者一致）；建议没有价格下限的（W-21 voidAndReask 重新询问的），按这一刻的报价算（plan 2.7 第 8 项），
      // 而且要和页面上看到的一致：发起人没看过的价格下限不能算他确认过，报价变了就请他看过新的再确认。报价不可用（超过 2 分钟、读不出）就不能确认（plan 1.1 第 5 条：拿不准就不卖）。
      const quote = await latestConfirmQuote(db, scope, submittedAt);
      if ("status" in quote) return reject(quote.reason, 409);
      const priceFloor = found.priceFloor ?? quote.priceFloor;
      if (!new Decimal(priceFloor).gt(0)) return reject("proposal-no-floor", 409);
      if (found.priceFloor === null && str(payload.priceFloor) !== priceFloor) return reject("floor-changed", 409);
      return done(id, {
        proposalId: id,
        tier: found.tier,
        shares: new Decimal(found.shares).toFixed(),
        priceFloor: amountText(priceFloor),
        confirmedPrice: new Decimal(quote.price).toFixed(),
        expiresAt: expiresAt.toISOString(),
      });
    }
    case "manual-sell": {
      const tier = str(payload.tier);
      const shares = positiveShares(payload.shares);
      if (!tier || !["scout-1", "scout-2", "confirm", "upgrade"].includes(tier)) return reject("tier-required");
      if (!shares) return reject("shares-format");
      const held = (await readPositions(db, scope)).find((p) => p.tier === tier)?.shares ?? "0";
      if (new Decimal(shares).gt(held)) return reject("exceeds-position");
      // 确认时价格取 runner 保存的确认报价（G-g3-03，latestConfirmQuote：两分钟内、正数）；不可用就不能确认（plan 1.1 第 5 条：拿不准就不卖）。
      // 价格下限 = 确认时价格 × 0.98，向上取到分（plan 2.7 第 8 项，confirmPriceFloor）。
      // 发起人确认的是页面上展示的下限（payload.priceFloor，审查 r1 F2）：这一刻的下限低于它，或页面没带，就 409，页面刷新、请他看过新的再确认，
      // 不用更低的价格生成确认。报价上涨时下限只会更高，按这一刻的报价和下限写（不低于他看到的）。
      const seenFloor = str(payload.priceFloor);
      if (!seenFloor || !/^\d+(\.\d{1,8})?$/.test(seenFloor)) return reject("floor-changed", 409);
      const quote = await latestConfirmQuote(db, scope, submittedAt);
      if ("status" in quote) return reject(quote.reason, 409);
      const confirmedPrice = new Decimal(quote.price).toFixed();
      const priceFloor = confirmPriceFloor(confirmedPrice);
      if (new Decimal(priceFloor).lt(seenFloor)) return reject("floor-changed", 409);
      return done(null, { tier, shares, priceFloor, confirmedPrice, expiresAt: nextSessionEnd(submittedAt).toISOString() });
    }
    case "resume": {
      // 只恢复发起人看过的那些原因和红线：页面带来的指纹要和这一刻的状态一致，变了就拒绝、请他重新看过（plan 1.5、4.6）。
      // 指纹写进指令，后台执行时由 W-03 transition 再比一次（地基修订 5）；pauseSeenAt 照 W-10 写最新一条原因的时刻。
      // 系统状态与"有没有未处理的暂停指令"同一条语句读（readPauseSnapshot，审查 r3）：暂停指令已生效、后台还没落账时不收恢复，
      // 落账后原因会变，按旧原因提交的恢复本来也会被 W-03 transition 拒掉；页面此时也不给恢复表单。
      const now = await readPauseSnapshot(db, scope);
      if (now.state === null) return reject("no-state-row", 409);
      if (now.pendingPause) return reject("pause-pending", 409);
      const snapshot = pauseSnapshot(now.state);
      if (str(payload.pauseSnapshot) !== snapshot) return reject("pause-changed", 409);
      const seenAt = latestPauseAt(now.state);
      return done(null, { pauseSnapshot: snapshot, ...(seenAt ? { pauseSeenAt: seenAt } : {}) });
    }
    case "approve-follower": {
      const account = target ?? str(payload.privyUserId) ?? str(payload.account);
      if (!account || !PrivyUserId.safeParse(account).success) return reject("account-format");
      return done(account, { privyUserId: account });
    }
    case "revoke-follower": {
      const id = target ?? str(payload.followerId);
      if (!id || !Uuid.safeParse(id).success) return reject("follower-required");
      // plan 2.9"还没登记跟投的人，发起人可以撤销批准"：有过任何一条登记、充值或已计入本金的拒绝（W-31 revocationCheck，W-36 补充 409）。
      // W-31 revocationCheck 先读名单、再读登记与充值两条语句：核对成同一份（审查 r3），不会按半新半旧的数据放行。执行方 follow 执行前仍要复核。
      // 撤销对象只认跟投人编号（审查 r4 F4）：指令里的 Privy 账号编号从同一份读到的名单记录生成，不存请求里带来的；
      // 请求另带了 payload.followerId 或 payload.privyUserId（W-36 允许可选）却和这个人对不上，400 follower-mismatch，什么都不写。
      const { check, follower } = await consistentRead(db, scope, REVOKE_WATCH, async () => ({
        check: await revocationCheck(db, scope, id),
        follower: (await approvedFollowers(db, scope)).find((f) => f.id.toLowerCase() === id.toLowerCase()) ?? null,
      }));
      if (!check.revocable) return reject(check.reason === "not-approved" ? "follower-not-approved" : "follower-has-claims", 409);
      if (!follower) return reject("follower-not-approved", 409);
      const seenId = str(payload.followerId);
      const seenPrivy = str(payload.privyUserId);
      if ((seenId !== null && seenId.toLowerCase() !== follower.id.toLowerCase()) || (seenPrivy !== null && seenPrivy !== follower.privyUserId)) return reject("follower-mismatch");
      return done(follower.id, { followerId: follower.id, privyUserId: follower.privyUserId });
    }
    case "assign-transfer": {
      const id = target ?? str(payload.claimId);
      const tx = str(payload.txHash);
      if (!id || !Uuid.safeParse(id).success) return reject("claim-required");
      if (!tx || !TxHash.safeParse(tx).success) return reject("tx-required");
      // 有候选时所选交易编号必须是候选之一；候选为空时按交易编号指定（W-31 claimCandidates、assignmentPath，G2-g2-01）。
      const path = assignmentPath(await claimCandidates(db, scope, id), tx);
      if (path.path === "rejected") return reject(path.reason, path.reason === "bad-tx-hash" ? 400 : 409);
      return done(id, { claimId: id, txHash: tx });
    }
    case "moved-in": {
      // W-36："已转入子账户"的 target 与 payload.claimId 都是登记编号（审查 r2 F3）：两处都要显式给出、都是 UUID、而且是同一个；
      // 缺一处、格式不对就 400 claim-required，不一致 400 claim-mismatch，不从另一处补齐。
      const claimId = str(payload.claimId);
      const tx = str(payload.binanceTxId);
      if (!target || !claimId || !Uuid.safeParse(target).success || !Uuid.safeParse(claimId).success) return reject("claim-required");
      if (claimId.toLowerCase() !== target.toLowerCase()) return reject("claim-mismatch");
      const id = target;
      if (!tx || tx.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(tx)) return reject("binance-tx-required");
      return done(id, { claimId: id, binanceTxId: tx });
    }
    case "payout-proof": {
      const id = target ?? str(payload.payoutId);
      const tx = str(payload.txHash);
      if (!id || !Uuid.safeParse(id).success) return reject("payout-required");
      if (!tx || !TxHash.safeParse(tx).success) return reject("tx-required");
      // 已经出现在付款历史里的交易编号直接拒绝（plan 4.6 console:payout-mark）；页面先拦，这里再拦一次。还在核对的另给原因。
      // 按付款单的链编号查重，所以这张付款单必须存在。
      // 只收待付的，和凭证没核销、没换版的"金额不符"（更正凭证）；冻结的、等待链上核对的、已付的、少付的都不收，见 PAYOUT_OPEN_FOR。
      // 付款历史与在途凭证核对成同一份（审查 r3 F2）：核销恰好在两次查询之间提交时整组重读，不会两边都看漏。
      // 提交之后到核验之间再被核销的，由 runner 核验时的 payoutCommandStale 复核。
      const { payouts, inFlight } = await proofBasis(db, scope);
      const check = payoutOpenFor(payouts, kind, id);
      if (!check.ok) return reject(check.reason, 409);
      const use = txUse(check.payout.chainId, tx, occupiedTx(payouts, inFlight));
      if (use !== "free") return reject(use === "used" ? "tx-already-used" : "tx-in-flight", 409);
      return done(id, { payoutId: id, payoutVersion: String(check.payout.version), txHash: tx });
    }
    case "payout-readdress": {
      const id = target ?? str(payload.payoutId);
      const address = str(payload.newAddress);
      if (!id || !Uuid.safeParse(id).success) return reject("payout-required");
      if (!address || !Address.safeParse(address).success) return reject("address-format");
      // 只有冻结的付款单能登记新收款地址（plan 2.9）。
      const check = payoutOpenFor(await payoutHistory(db, scope), kind, id);
      if (!check.ok) return reject(check.reason, 409);
      return done(id, { payoutId: id, payoutVersion: String(check.payout.version), newAddress: address });
    }
    case "settle-manually": {
      const id = target ?? str(payload.payoutId);
      const reason = str(payload.reason);
      if (!id || !Uuid.safeParse(id).success) return reject("payout-required");
      if (!reason || reason.length > 200) return reject("reason-required");
      // 只有多付的付款单能人工结清（plan 2.9）。
      const check = payoutOpenFor(await payoutHistory(db, scope), kind, id);
      if (!check.ok) return reject(check.reason, 409);
      return done(id, { payoutId: id, payoutVersion: String(check.payout.version), reason });
    }
  }
}

/**
 * 在调用方的网页事务里写入一条指令（W-36）。提交时刻 = coalesce(webSubmittedAt, now())：live 和时钟为 "now" 的场景由数据库 now() 写。
 * commands.submitted_at 与 command_secrets.created_at 写同一个时刻：动态码的 2 小时期限按任务时钟算（verify.ts），两者不在一条时间线上会把刚提交的码删掉。
 * 先在同一个事务里读出这个时刻，用它算卖出确认的有效期，再以同一个表达式写入（now() 在事务里不变）。
 */
export async function insertCommand(db: Queryable, scope: string, input: SubmitInput): Promise<Accepted | Rejection> {
  const stepClock = await webSubmittedAt(db, scope);
  const at = (await db.query<{ t: Date | string }>("select coalesce($1::timestamptz, now()) as t", [stepClock])).rows[0]?.t;
  const submittedAt = new Date(at ?? Date.now());
  if (input.kind !== "pause" && (await rateLimited(db, scope, submittedAt))) return reject("too-many-requests", 429);
  let prepared: Prepared | Rejection;
  try {
    prepared = await prepareCommand(db, scope, input, submittedAt);
  } catch (error) {
    // 校验依据几次重读都没稳定下来（snapshot.ts）：不写，请稍后再试。
    if (error instanceof SnapshotUnstable) return reject("snapshot-unstable", 409);
    throw error;
  }
  if ("ok" in prepared) return prepared;
  const row = (
    await db.query<{ id: string }>(
      "insert into commands (scope, produced_by, kind, target, payload, submitted_at) values ($1, $2, $3, $4, $5::jsonb, coalesce($6::timestamptz, now())) returning id",
      [scope, WEB_PRODUCER, prepared.kind, prepared.target, JSON.stringify(prepared.payload), stepClock],
    )
  ).rows[0];
  if (!row) throw new Error("command-not-written");
  // live 的网页角色能写、不能读 command_secrets（plan 3.1），所以这里不用 returning。
  if (prepared.code !== null) {
    await db.query(
      "insert into command_secrets (scope, produced_by, command_id, code, created_at) values ($1, $2, $3, $4, coalesce($5::timestamptz, now()))",
      [scope, WEB_PRODUCER, row.id, prepared.code, stepClock],
    );
  }
  return { ok: true, commandId: row.id };
}
