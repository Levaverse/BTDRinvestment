import Decimal from "decimal.js";
import { getAddress, isAddress } from "viem";
import { PrivyUserId } from "@/lib/contracts/common";
import { assignmentPath, claimCandidates, judgeAssignedTransfer, revocationCheck, transferClaimedBy } from "@/lib/contracts/follow";
import { markCommandExecuted, verifiedCommands, type Command } from "@/lib/contracts/command";
import type { Deposit } from "@/lib/adapters/exchange/parse";
import type { Queryable } from "@/lib/db/types";
import { credit, LedgerRejected } from "@/lib/ledger/holder-ledger";
import { enabledChainsFor } from "@/lib/policy/receive";
import { depositDestinationFor, matchesDestination } from "@/lib/policy/deposit";
import type { JobContext, JobResult } from "@/lib/runner/types";
import { confirmClaim, readChecks } from "./claims";
import { freezeDueAt, refundOne } from "./lock";
import { chainConfig, currentLock, isUuid, JOB, key, lockTransfer, notifyOwner, RetryLater, type Row } from "./store";

// follow.commands（docs/wiring.md"任务名"）：执行已核验的跟投类指令（W-10 verifiedCommands 读，W-10 markCommandExecuted 回写）。
// 批准跟投、撤销批准、指定归属、已转入子账户、登记新收款地址、人工结清在这里；结束跟投由 follow.redemptions 执行（它要在同一事务里生成被动赎回，
// 赎回行的 produced_by 必须是 follow.redemptions，见 docs/decisions/follow.md），付款凭证由 follow.payouts 核对。
const KINDS = ["approve-follower", "revoke-follower", "assign-transfer", "moved-in", "payout-readdress", "settle-manually"] as const;

type Outcome = { status: "done" } | { status: "failed"; reason: string } | { status: "wait"; reason: string };

/**
 * 跟投开关为 test 时唯一放行的测试账号（plan 1.3、V-11；审查 F10）。live 取 runner 配置 FOLLOW_TEST_PRIVY_USER_ID（格式不对或没配按"没有"）；
 * e2e- 范围只在场景数据给了 followTestPrivyUserId 时才同步，否则返回 undefined、不动夹具预置的标记。
 */
export function configuredTestUser(ctx: Pick<JobContext, "scope" | "scenario">, env: Record<string, string | undefined> = process.env): string | null | undefined {
  if (ctx.scope === "live") {
    const parsed = PrivyUserId.safeParse(env.FOLLOW_TEST_PRIVY_USER_ID ?? "");
    return parsed.success ? parsed.data : null;
  }
  const given = ctx.scenario?.data.followTestPrivyUserId;
  if (given === undefined) return undefined;
  const parsed = PrivyUserId.safeParse(typeof given === "string" ? given : "");
  return parsed.success ? parsed.data : null;
}

/** 按配置同步 test_account：只有配置的那一位为真，其余（包括配置换人后残留的旧标记）一律改回假。返回改了几行。 */
export async function syncTestAccounts(db: Queryable, scope: string, testUser: string | null): Promise<number> {
  const r = await db.query(
    "update followers set test_account = coalesce(privy_user_id = $2, false) where scope = $1 and test_account is distinct from coalesce(privy_user_id = $2, false)",
    [scope, testUser],
  );
  return r.rowCount ?? 0;
}

export async function runCommands(ctx: JobContext): Promise<JobResult> {
  const testUser = configuredTestUser(ctx);
  const synced = testUser === undefined ? 0 : await ctx.db((db) => syncTestAccounts(db, ctx.scope, testUser));
  const list = await ctx.db((db) => verifiedCommands(db, ctx.scope, ctx.now, [...KINDS]), { readOnly: true });
  const results: Record<string, string> = {};
  for (const cmd of list) {
    let outcome: Outcome;
    switch (cmd.kind) {
      case "approve-follower":
        outcome = await approve(ctx, cmd);
        break;
      case "revoke-follower":
        outcome = await ctx.db((db) => revoke(db, ctx, cmd));
        break;
      case "assign-transfer":
        outcome = await assignTransfer(ctx, cmd);
        break;
      case "moved-in":
        outcome = await movedIn(ctx, cmd);
        break;
      case "payout-readdress":
        outcome = await ctx.db((db) => readdress(db, ctx, cmd));
        break;
      case "settle-manually":
        outcome = await ctx.db((db) => settleManually(db, ctx, cmd));
        break;
      default:
        outcome = { status: "wait", reason: "not-mine" };
    }
    results[cmd.id] = outcome.status === "done" ? "done" : `${outcome.status}:${outcome.reason}`;
  }
  return { status: "ok", details: { commands: results, ...(synced > 0 ? { testAccountsSynced: synced } : {}) } };
}

/** 回写指令的执行结果；没有在别的事务里写过的才算数（重跑时第二次返回 not-pending，什么都不改）。 */
async function finish(db: Queryable, ctx: JobContext, cmd: Command, outcome: Outcome): Promise<Outcome> {
  if (outcome.status === "wait") return outcome;
  await markCommandExecuted(db, { scope: ctx.scope, commandId: cmd.id, status: outcome.status, reason: outcome.status === "failed" ? outcome.reason : undefined, at: ctx.now });
  return outcome;
}

// ── 批准跟投（plan 2.9"谁能做什么"，follow:approve）──
// runner 用 Privy 应用密钥查这个账号（W-34 lookupUser）：签名专用钱包已建好、开通了通行密钥或验证器（不接受短信）、查得到登录邮箱，
// 才把账号编号、签名钱包地址和登录邮箱写进批准名单，并给发起人写一封核对信息（开放的链和收款地址）；否则不进名单，写一条原因通知。
async function approve(ctx: JobContext, cmd: Command): Promise<Outcome> {
  const raw = typeof cmd.payload.privyUserId === "string" ? cmd.payload.privyUserId : cmd.target;
  const userId = PrivyUserId.safeParse(raw);
  if (!userId.success) return ctx.db((db) => notApproved(db, ctx, cmd, "bad-privy-user-id"));
  const looked = await ctx.adapters.privy.lookupUser(userId.data);
  // 查询本身失败（网络、限速）不是"不批准"：留到下一轮再查。
  if (!looked.ok && looked.reason === "lookup-failed") return { status: "wait", reason: "lookup-failed" };
  if (!looked.ok) return ctx.db((db) => notApproved(db, ctx, cmd, looked.reason));
  const user = looked.user;
  if (!user.signerAddress || !user.email) return ctx.db((db) => notApproved(db, ctx, cmd, "incomplete-user"));
  // 跟投人自己的地址（签名钱包、赎回收款地址）按小写存，比对一律经 getAddress（docs/decisions/follow.md）。
  const signer = getAddress(user.signerAddress).toLowerCase();
  const email = user.email;
  const testUser = configuredTestUser(ctx);
  return ctx.db(async (db) => {
    const existing = (await db.query<{ id: string; status: string; signer_address: string }>(
      "select id, status, signer_address from followers where scope = $1 and privy_user_id = $2 for update",
      [ctx.scope, userId.data],
    )).rows[0];
    if (existing && getAddress(existing.signer_address) !== getAddress(signer)) {
      // 签名钱包变了不跟着改，转人工（plan 2.9）。
      await notifyOwner(db, ctx, JOB.commands, key("follower-not-approved", cmd.id), "follower-not-approved", { reason: "signer-changed", commandId: cmd.id });
      return finish(db, ctx, cmd, { status: "failed", reason: "signer-changed" });
    }
    if (existing) {
      await db.query("update followers set status = 'approved', revoked_at = null, email = $3, command_id = $4 where scope = $1 and id = $2", [ctx.scope, existing.id, email, cmd.id]);
    } else {
      await db.query(
        `insert into followers (scope, produced_by, privy_user_id, signer_address, email, approved_at, status, command_id)
         values ($1, $2, $3, $4, $5, $6, 'approved', $7)`,
        [ctx.scope, JOB.commands, userId.data, signer, email, ctx.now.toISOString(), cmd.id],
      );
    }
    // 审查 F10：批准时就按配置写测试标记（新建的行默认 false），与每轮开头的同步同一口径。
    if (testUser !== undefined) await syncTestAccounts(db, ctx.scope, testUser);
    const chains = enabledChainsFor(ctx.scope, await readChecks(db, ctx.scope));
    await notifyOwner(db, ctx, JOB.commands, key("follower-approved", cmd.id), "follower-approved-info", {
      chains: chains.map((c) => `${c.name} (${c.chainId})`),
      receiveAddress: chains[0]?.receiveAddress ?? null,
      commandId: cmd.id,
    });
    return finish(db, ctx, cmd, { status: "done" });
  });
}

async function notApproved(db: Queryable, ctx: JobContext, cmd: Command, reason: string): Promise<Outcome> {
  await notifyOwner(db, ctx, JOB.commands, key("follower-not-approved", cmd.id), "follower-not-approved", { reason, commandId: cmd.id });
  return finish(db, ctx, cmd, { status: "failed", reason: `not-approved:${reason}` });
}

// ── 撤销批准：只有从没登记过跟投、也没计入本金的人（plan 2.9，docs/wiring.md"W-36 撤销批准被拒"）──
async function revoke(db: Queryable, ctx: JobContext, cmd: Command): Promise<Outcome> {
  const id = typeof cmd.payload.followerId === "string" ? cmd.payload.followerId : cmd.target;
  if (!isUuid(id)) return finish(db, ctx, cmd, { status: "failed", reason: "bad-follower-id" });
  const check = await revocationCheck(db, ctx.scope, id, { forUpdate: true });
  if (!check.revocable) return finish(db, ctx, cmd, { status: "failed", reason: check.reason });
  await db.query("update followers set status = 'revoked', revoked_at = $3 where scope = $1 and id = $2 and status = 'approved'", [ctx.scope, id, ctx.now.toISOString()]);
  return finish(db, ctx, cmd, { status: "done" });
}

// ── 指定这笔转账归谁（plan 2.9"待核实"之后，follow:claim 的 assigned 步；docs/wiring.md W-31）──
// 有候选只认候选，候选为空才按交易编号指定（assignmentPath）；执行前由 runner 在链上独立核对（W-24 transferByHash → judgeAssignedTransfer）。
// 没最终确认的留到下一轮。通过后登记变为"已到账"，同样给跟投人发到账邮件。
async function assignTransfer(ctx: JobContext, cmd: Command): Promise<Outcome> {
  const claimId = typeof cmd.payload.claimId === "string" ? cmd.payload.claimId : cmd.target;
  const txHash = typeof cmd.payload.txHash === "string" ? cmd.payload.txHash : "";
  const fail = (reason: string) => ctx.db((db) => finish(db, ctx, cmd, { status: "failed", reason }));
  if (!isUuid(claimId)) return fail("bad-payload");
  const found = await ctx.db((db) => claimCandidates(db, ctx.scope, claimId), { readOnly: true });
  const path = assignmentPath(found, txHash);
  if (path.path === "rejected") return fail(path.detail ?? path.reason);
  if (!("candidates" in found)) return fail("claim-unavailable");
  const { chainId, amount, followerId } = found;
  const conf = chainConfig(ctx.scope, chainId);
  if (!conf) return fail("chain-not-open");
  const lookup = await ctx.adapters.chain.transferByHash({ chainId, txHash, usdc: conf.usdc });
  if (!lookup.ok) return { status: "wait", reason: `chain-${lookup.reason}` };
  return ctx.db(async (db) => {
    const open = enabledChainsFor(ctx.scope, await readChecks(db, ctx.scope)).find((c) => c.chainId === chainId) ?? null;
    await lockTransfer(db, ctx.scope, chainId, txHash);
    const claimedBy = await transferClaimedBy(db, ctx.scope, chainId, txHash, claimId);
    const verdict = judgeAssignedTransfer({ claim: { chainId, amount }, lookup: lookup.value, chain: open, claimedBy });
    if (!verdict.ok) return verdict.retryable ? { status: "wait", reason: verdict.reason } : finish(db, ctx, cmd, { status: "failed", reason: verdict.reason });
    const done = await confirmClaim(db, ctx, JOB.commands, { id: claimId, followerId, chainId, amount: verdict.amount, fromStatus: "pending_review" }, { txHash, blockTime: verdict.blockTime });
    return finish(db, ctx, cmd, done ? { status: "done" } : { status: "failed", reason: "claim-changed" });
  });
}

// ── 已转入子账户（plan 2.9"入金"最后两条，follow:moved-in）──
// runner 在币安充值记录里核对（W-25 depositHistory）：记录存在、status 1、travelRuleStatus 0、币种 USDC、充到这条链配置的子账户充值目的地
// （deposit.ts#matchesDestination）、没被别的登记用过、金额不超过登记的到账金额。通过就按币安记录的到账金额计入本金（W-33 credit）；
// 对不上记"待核实"并通知发起人。转账费由跟投人承担（按到账金额计入，不补）。
// 审查 F7：只给已认领到链上转账的登记入账（有交易编号和区块时间；"待核实"只在它先前已认领、是入账核对没通过时才可重提）；
// 入账事务里先锁住登记重新核对状态，并核对这条登记累计入账（已计入的充值记录加上这一笔）不超过登记的到账金额。
// 审查 F2 同类：账本拒绝时整笔回滚（充值记录、登记状态、指令都不写），指令留着下一轮重试，原因写进任务记录。
async function movedIn(ctx: JobContext, cmd: Command): Promise<Outcome> {
  const claimId = typeof cmd.payload.claimId === "string" ? cmd.payload.claimId : cmd.target;
  const binanceTxId = typeof cmd.payload.binanceTxId === "string" ? cmd.payload.binanceTxId.trim() : "";
  if (!isUuid(claimId) || binanceTxId === "") return ctx.db((db) => finish(db, ctx, cmd, { status: "failed", reason: "bad-payload" }));
  const claim = await ctx.db(async (db) => (await db.query<Row>("select * from follow_claims where scope = $1 and id = $2", [ctx.scope, claimId])).rows[0], { readOnly: true });
  if (!claim) return ctx.db((db) => finish(db, ctx, cmd, { status: "failed", reason: "no-claim" }));
  const unclaimed = movedInBlocker(claim);
  if (unclaimed) return ctx.db((db) => finish(db, ctx, cmd, { status: "failed", reason: unclaimed }));
  const since = new Date(String(claim.registered_at)).getTime() - 24 * 3600_000;
  const history = await ctx.adapters.exchange.withPriority("deposit").depositHistory(since, ctx.now.getTime());
  if (!history.ok) return { status: "wait", reason: "deposit-history-unavailable" };
  const dep = history.value.find((d) => d.txId.toLowerCase() === binanceTxId.toLowerCase()) ?? null;
  const chainId = Number(claim.chain_id);
  const claimAmount = new Decimal(String(claim.amount));
  // 审查第四轮 F4：款是不是在固定的等待期限内到达子账户。过了期限才核对时，按币安的到账时间（充值记录查询窗口到期限为止）判断，
  // 和任务什么时候跑没有关系；到账时间查不到就先不入账。
  let late = false;
  if (dep) {
    const lock = await ctx.db((db) => currentLock(db, ctx.scope), { readOnly: true });
    const due = lock?.state === "closed" && lock.closedAt ? freezeDueAt(new Date(lock.closedAt)) : null;
    if (due && ctx.now.getTime() > due.getTime()) {
      const inTime = await ctx.adapters.exchange.withPriority("deposit").depositHistory(since, due.getTime());
      if (!inTime.ok) return { status: "wait", reason: "arrival-time-unknown" };
      late = !inTime.value.some((d) => d.id === dep.id);
    }
  }
  try {
    return await ctx.db(async (db) => {
      // 入账事务里锁住登记再核一遍（别的指令、退款可能在查充值记录期间改了它）。
      const now = (await db.query<Row>("select * from follow_claims where scope = $1 and id = $2 for update", [ctx.scope, claimId])).rows[0];
      const changed = now ? movedInBlocker(now) : "no-claim";
      if (changed) return finish(db, ctx, cmd, { status: "failed", reason: changed });
      const problem = await depositProblem(db, ctx.scope, claimId, chainId, claimAmount, dep);
      const followerId = String(claim.follower_id);
      if (problem === "used-by-other-claim" || !dep) {
        // 这条充值记录已经由别的登记入账（或根本找不到）：follow_deposits 按充值编号唯一，不再写一行，"待核实"落在这条登记上。
        await db.query("update follow_claims set status = 'pending_review', reason = $3 where scope = $1 and id = $2", [ctx.scope, claimId, problem ?? "deposit-not-found"]);
        await notifyOwner(db, ctx, JOB.commands, key("moved-in-review", cmd.id), "deposit-pending-review", { claimId, reason: problem ?? "deposit-not-found" });
        return finish(db, ctx, cmd, { status: "failed", reason: problem ?? "deposit-not-found" });
      }
      if (problem) {
        await db.query(
          `insert into follow_deposits (scope, produced_by, claim_id, follower_id, binance_deposit_id, credited_amount, status, reason)
           values ($1, $2, $3, $4, $5, null, 'pending_review', $6)
           on conflict (scope, binance_deposit_id) do update set status = 'pending_review', reason = excluded.reason where follow_deposits.claim_id = excluded.claim_id and follow_deposits.status = 'pending_review'`,
          [ctx.scope, JOB.commands, claimId, followerId, dep.id, problem],
        );
        await notifyOwner(db, ctx, JOB.commands, key("moved-in-review", cmd.id), "deposit-pending-review", { claimId, depositId: dep.id, reason: problem });
        return finish(db, ctx, cmd, { status: "failed", reason: problem });
      }
      const amount = new Decimal(dep.amount as string).toFixed(6);
      const credited = (await db.query<{ total: string }>(
        "select coalesce(sum(credited_amount), 0)::text as total from follow_deposits where scope = $1 and claim_id = $2 and status in ('credited', 'refunded') and binance_deposit_id <> $3",
        [ctx.scope, claimId, dep.id],
      )).rows[0]?.total ?? "0";
      if (new Decimal(credited).plus(amount).gt(claimAmount)) return finish(db, ctx, cmd, { status: "failed", reason: "exceeds-claim-amount" });
      const written = await db.query(
        `insert into follow_deposits (scope, produced_by, claim_id, follower_id, binance_deposit_id, credited_amount, credited_at, status, reason)
         values ($1, $2, $3, $4, $5, $6, $7, 'credited', $8)
         on conflict (scope, binance_deposit_id) do update set status = 'credited', credited_amount = excluded.credited_amount, credited_at = excluded.credited_at, reason = excluded.reason
           where follow_deposits.claim_id = excluded.claim_id and follow_deposits.status = 'pending_review'`,
        [ctx.scope, JOB.commands, claimId, followerId, dep.id, amount, ctx.now.toISOString(), late ? "late-arrival" : null],
      );
      if ((written.rowCount ?? 0) !== 1) return finish(db, ctx, cmd, { status: "failed", reason: "deposit-already-recorded" });
      try {
        await credit(db, { scope: ctx.scope, holder: followerId, ref: `deposit:${dep.id}`, reason: "跟投本金转入子账户", lockVersion: null, producedBy: JOB.commands, amount });
      } catch (error) {
        if (error instanceof LedgerRejected) throw new RetryLater(`ledger-${error.code}`);
        throw error;
      }
      await db.query("update follow_claims set status = 'moved_in', reason = null where scope = $1 and id = $2", [ctx.scope, claimId]);
      // 审查第四轮 F2：这条登记之前没通过的充值记录被这次成功的核对更正，结清（这条登记不再接别的转入），免得挡住退款。
      await db.query("update follow_deposits set reason = $4 where scope = $1 and claim_id = $2 and status = 'pending_review' and binance_deposit_id <> $3", [ctx.scope, claimId, dep.id, `superseded:${dep.id}`]);
      // 结束跟投（没冻结）后才核对到的转入（审查 r3 F4）：照样入账，同一事务里按到账金额开退款单——这时已没有赎回会带走它。
      // 开不出来就整笔回滚、指令留着重试，不能记完成却没有退款单。
      if ((await currentLock(db, ctx.scope))?.state === "ended" && !(await refundOne(db, ctx, claimId, true))) throw new RetryLater("refund-not-opened");
      return finish(db, ctx, cmd, { status: "done" });
    });
  } catch (error) {
    if (error instanceof RetryLater) return { status: "wait", reason: error.reason };
    throw error;
  }
}

/** 这条登记现在能不能接"已转入子账户"：要已认领到链上转账（交易编号、区块时间都有），状态是"已确认到账"或入账核对没通过的"待核实"。 */
function movedInBlocker(claim: Row): string | null {
  const status = String(claim.status);
  if (status !== "confirmed" && status !== "pending_review") return `claim-${status}`;
  if (typeof claim.tx_hash !== "string" || claim.tx_hash === "" || claim.block_time === null || claim.block_time === undefined) return "claim-not-claimed";
  return null;
}

/** 一条充值记录能不能计入这条登记；能就返回 null，否则返回原因（简短，写进 reason 与通知）。 */
async function depositProblem(db: Queryable, scope: string, claimId: string, chainId: number, claimAmount: Decimal, dep: Deposit | null): Promise<string | null> {
  if (!dep) return "deposit-not-found";
  const used = (await db.query<{ claim_id: string; status: string }>("select claim_id, status from follow_deposits where scope = $1 and binance_deposit_id = $2", [scope, dep.id])).rows[0];
  if (used && (used.claim_id !== claimId || used.status === "credited")) return "used-by-other-claim";
  if (dep.verdict !== "credit") return `deposit-${dep.reason ?? dep.verdict}`;
  if (dep.coin !== "USDC" || dep.amount === null) return "deposit-not-usdc";
  if (!matchesDestination(dep, depositDestinationFor(scope, chainId))) return "deposit-wrong-destination";
  if (new Decimal(dep.amount).lte(0)) return "deposit-amount-not-positive";
  if (new Decimal(dep.amount).gt(claimAmount)) return "deposit-larger-than-claim";
  return null;
}

// ── 登记新收款地址（plan 2.9"例外"，follow:payout-verify 的 readdress）──
// 付款单生成后不能改：旧版本作废并留痕，生成一个新版本（version + 1，previous_id 指向旧的）用新地址。只对已冻结（或还没付）的付款单。
async function readdress(db: Queryable, ctx: JobContext, cmd: Command): Promise<Outcome> {
  const payoutId = typeof cmd.payload.payoutId === "string" ? cmd.payload.payoutId : cmd.target;
  const next = typeof cmd.payload.newAddress === "string" ? cmd.payload.newAddress : null;
  if (!isUuid(payoutId) || !next || !isAddress(next)) return finish(db, ctx, cmd, { status: "failed", reason: "bad-payload" });
  const old = (await db.query<Row>("select * from payouts where scope = $1 and id = $2 for update", [ctx.scope, payoutId])).rows[0];
  if (!old) return finish(db, ctx, cmd, { status: "failed", reason: "no-payout" });
  if (!["frozen", "pending"].includes(String(old.status))) return finish(db, ctx, cmd, { status: "failed", reason: `payout-${String(old.status)}` });
  await db.query("update payouts set status = 'void', void_reason = $3 where scope = $1 and id = $2", [ctx.scope, payoutId, `readdress:${cmd.id}`]);
  await db.query(
    `insert into payouts (scope, produced_by, created_at, version, previous_id, follower_id, redemption_id, refund_deposit_id, refund_claim_id, payout_address, chain_id, usdc_contract, amount, status, kind)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending', $14)`,
    [
      ctx.scope, JOB.commands, ctx.now.toISOString(), Number(old.version) + 1, payoutId, old.follower_id ?? null, old.redemption_id ?? null, old.refund_deposit_id ?? null, old.refund_claim_id ?? null,
      getAddress(next).toLowerCase(), Number(old.chain_id), String(old.usdc_contract), String(old.amount), String(old.kind),
    ],
  );
  return finish(db, ctx, cmd, { status: "done" });
}

// ── 人工结清（plan 2.9"多付"：发起人线下找跟投人退回后，写明原因）──
async function settleManually(db: Queryable, ctx: JobContext, cmd: Command): Promise<Outcome> {
  const payoutId = typeof cmd.payload.payoutId === "string" ? cmd.payload.payoutId : cmd.target;
  const note = typeof cmd.payload.reason === "string" ? cmd.payload.reason.trim() : "";
  if (!isUuid(payoutId) || note === "") return finish(db, ctx, cmd, { status: "failed", reason: "bad-payload" });
  const updated = await db.query("update payouts set status = 'settled', void_reason = $3 where scope = $1 and id = $2 and status = 'overpaid'", [ctx.scope, payoutId, `settled:${note.slice(0, 120)}`]);
  if ((updated.rowCount ?? 0) !== 1) return finish(db, ctx, cmd, { status: "failed", reason: "payout-not-overpaid" });
  return finish(db, ctx, cmd, { status: "done" });
}
