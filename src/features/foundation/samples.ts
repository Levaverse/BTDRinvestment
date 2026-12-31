import Decimal from "decimal.js";
import { privateKeyToAccount } from "viem/accounts";
import { addTradingDays, easternDate, tradingDay } from "@/lib/calendar";
import { egressAttemptsSince, egressSnapshot } from "@/lib/adapters/http";
import { withWebTransaction } from "@/lib/db/server";
import type { Queryable } from "@/lib/db/types";
import { redeemTypedData, verifyRedeem } from "@/lib/follow/eip712";
import { credit, LedgerRejected, moveToPayable, readLedger, reserve } from "@/lib/ledger/holder-ledger";
import { enqueue } from "@/lib/notify/outbox";
import { enabledChains, judgeChains, receiveConfig } from "@/lib/policy/receive";
import type { JobContext, JobResult, JsonValue } from "@/lib/runner/types";
import { effectivePause, hasPendingPause } from "@/lib/state/pending-pause";
import { transition } from "@/lib/state/system-state";
import { day } from "@/lib/contracts/common";
import { createProposal, ProposalRejected } from "@/lib/contracts/sell-proposal";
import { showcase } from "@/lib/contracts/showcase";
import { insertRow } from "@/lib/debug/seed";
import { cycleHealthy, expectedVersusActual } from "@/lib/runner/job-runs";

// 地基样板任务的实现（只在 e2e 场景里跑）。每个任务把检查结果写进 job_runs.details，锁定用例按运行编号读回断言。
type Sample = (ctx: JobContext) => Promise<JobResult>;
const data = (ctx: JobContext): Record<string, JsonValue> => ctx.scenario?.data ?? {};
const str = (v: JsonValue | undefined, fallback = ""): string => (typeof v === "string" ? v : fallback);

export const selfCheck: Sample = async (ctx) => {
  const db = await ctx.db(async (q) => (await q.query<{ ok: number }>("select 1 as ok")).rows[0]?.ok === 1);
  return { status: db ? "ok" : "failed", details: { database: db, clock: ctx.now.toISOString(), adapters: ctx.adapters.exchange.real ? "real" : "mock" } };
};

/**
 * EDGAR 样板（最小真实链路 external）：读最新提交清单，最多 2 个请求、15 秒超时、不重试，写进 real_chain_records。
 * 这次运行只写一条记录（最新那一份），record_count 是这一条，不是上游清单的长度（附录 B.2 的 count 按运行编号数记录）；
 * details.edgar 写明 EDGAR 走的是真实还是 Mock，real-chain 适配器只认真实的（审查返修 R1-F8/R2-F6、R2-F9）。
 */
export const edgarSample: Sample = async (ctx) => {
  const runId = str(data(ctx).runId, ctx.scope);
  const sub = await ctx.adapters.edgar.submissions();
  const latest = sub.ok ? sub.value.filings[0] ?? null : null;
  const status = sub.ok && latest ? "ok" : "failed";
  const reason = sub.ok ? (latest ? null : "no-filings") : sub.reason;
  await ctx.db(async (db) => {
    await db.query("delete from real_chain_records where scope = $1 and run_id = $2 and kind = 'external'", [ctx.scope, runId]);
    await db.query(
      "insert into real_chain_records (scope, produced_by, run_id, kind, external_ref, status, reason, record_count) values ($1, 'foundation.edgar-sample', $2, 'external', $3, $4, $5, 1)",
      [ctx.scope, runId, latest?.accession ?? null, status, reason],
    );
  });
  const checks = await edgarReadChecks(ctx, latest);
  return {
    status: status === "ok" ? "ok" : "failed",
    reason: reason ?? undefined,
    details: { latestAccession: latest?.accession ?? null, form: latest?.form ?? null, filingsSeen: sub.ok ? sub.value.filings.length : 0, edgar: ctx.adapters.edgar.real ? "real" : "mock", ...checks },
  };
};

/**
 * W-16 的其余入口（地基返修收尾，a5 F7）：读一份正文；被拦截时返回的网页、长度和响应头不符、要 JSON 却来了网页，都算读取失败；收信适配器也走一次。
 * 场景 data.edgarChecks 点名要核对的文件。真实 EDGAR（最小真实链路）只许 2 个请求，所以真实模式下不做这几次读取，只记 skipped-real。
 */
async function edgarReadChecks(ctx: JobContext, latest: { accession: string; primaryDocument: string | null } | null): Promise<Record<string, JsonValue>> {
  const spec = data(ctx).edgarChecks as Record<string, Record<string, JsonValue>> | undefined;
  const since = new Date(ctx.now.getTime() - 24 * 3_600_000);
  const mail = await ctx.adapters.inbox.fetchSince(since);
  const inbox: JsonValue = mail.ok ? mail.messages.length : mail.reason;
  if (!spec) return { inbox };
  if (ctx.adapters.edgar.real) return { inbox, documents: "skipped-real" };
  const outcome = (r: { ok: true; value: { bytes: number } } | { ok: false; reason: string }) => (r.ok ? (r.value.bytes > 0 ? "read" : "empty") : r.reason);
  const documents: Record<string, JsonValue> = {};
  documents.main = latest?.primaryDocument ? outcome(await ctx.adapters.edgar.document(latest.accession, latest.primaryDocument)) : "no-primary-document";
  const blocked = spec.blockedPage;
  if (blocked) documents.blockedPage = outcome(await ctx.adapters.edgar.document(str(blocked.accession), str(blocked.name)));
  const lengthMismatch = spec.lengthMismatch;
  if (lengthMismatch) documents.lengthMismatch = outcome(await ctx.adapters.edgar.document(str(lengthMismatch.accession), str(lengthMismatch.name)));
  const htmlIndex = spec.htmlIndex;
  if (htmlIndex) {
    const r = await ctx.adapters.edgar.filingIndex(str(htmlIndex.accession));
    documents.htmlIndex = r.ok ? "read" : r.reason;
  }
  return { inbox, documents };
}

/**
 * 故意失败（最小真实链路 failure）：请求一个不存在的文件编号，记"失败"和简短原因，只影响测试数据。
 * 合格的失败证据只有一种：上游答复"没有这个文件"（HTTP 404，适配器记 http-404）。
 * 请求竟然成功（审查返修 R2-F8），或者没拿到上游对这个编号的答复——超时、被拦截（403、拦截页）、限速（429）、服务端错误（5xx）、
 * 空正文、长度不符（第 10 轮审查 F2）——都不是"请求了不存在的文件"的证据：不写记录，任务本身记失败，details.observed 记适配器给的简短原因。
 * 这个编号以前的记录在请求之前就删掉，请求抛错（网络错误、没配 SEC_CONTACT_EMAIL）时也不会留下旧的证据。
 */
export const EDGAR_MISSING_FILE_REASON = "http-404";
export const edgarFailure: Sample = async (ctx) => {
  const runId = str(data(ctx).runId, ctx.scope);
  const edgar = ctx.adapters.edgar.real ? "real" : "mock";
  await ctx.db((db) => db.query("delete from real_chain_records where scope = $1 and run_id = $2 and kind = 'failure'", [ctx.scope, runId]));
  const doc = await ctx.adapters.edgar.document("0000000000-00-000000", "does-not-exist.htm");
  if (doc.ok) {
    const result: JobResult = { status: "failed", reason: "unexpected-success", details: { recorded: "none", edgar } };
    return result;
  }
  if (doc.reason !== EDGAR_MISSING_FILE_REASON) {
    const result: JobResult = { status: "failed", reason: "not-a-missing-file-response", details: { recorded: "none", observed: doc.reason.slice(0, 120), edgar } };
    return result;
  }
  const reason = doc.reason;
  await ctx.db((db) =>
    db.query(
      "insert into real_chain_records (scope, produced_by, run_id, kind, status, reason, record_count) values ($1, 'foundation.edgar-failure', $2, 'failure', 'failed', $3, 1) on conflict (scope, run_id, kind) do update set reason = excluded.reason, status = excluded.status",
      [ctx.scope, runId, reason.slice(0, 120)],
    ),
  );
  return { status: "ok", details: { recorded: "failed", reason, edgar } };
};

/** 行情样板（W-02、W-14）：两源日线与一次参考价；一源形状不对标"无法判断"。 */
export const marketSample: Sample = async (ctx) => {
  const day = ctx.now.toISOString().slice(0, 10);
  const bars = await ctx.adapters.market.readDailyBars("BTDR", str(data(ctx).start, day), day);
  const ref = await ctx.adapters.market.readReference("BTDR");
  const verdict = (r: { ok: boolean }) => (r.ok ? "ok" : "unknown");
  const today = easternDate(ctx.now);
  let calendar: JsonValue;
  try {
    calendar = { today, isTradingDay: tradingDay(today).isTradingDay, next: addTradingDays(today, 1), tenth: addTradingDays(today, 9) };
  } catch {
    calendar = "unavailable";
  }
  return {
    status: "ok",
    details: {
      calendar,
      primary: verdict(bars.primary), primaryBars: bars.primary.ok ? bars.primary.value.length : 0,
      secondary: verdict(bars.secondary), secondaryBars: bars.secondary.ok ? bars.secondary.value.length : 0,
      reference: ref.ok ? ref.value.mid : "unknown",
    },
  };
};

/** 交易所样板（W-15）：密钥权限、交易规则、报价、余额、公司行动；权限缺一个字段就判为不可交易。 */
export const exchangeSample: Sample = async (ctx) => {
  const ex = ctx.adapters.exchange;
  const [perm, rules, quote, bal, ca] = [await ex.permissions(), await ex.rules(), await ex.quote(), await ex.balances(), await ex.corpActions()];
  return {
    status: "ok",
    details: {
      tradeable: perm.ok ? perm.value.tradeable : false,
      permissionProblems: perm.ok ? perm.value.problems : [perm.failure.kind],
      canBuy: rules.ok ? rules.value?.canBuy ?? false : false,
      quoteMid: quote.ok ? quote.value?.mid ?? "none" : "error",
      usdcFree: bal.ok ? bal.value.usdcFree : null,
      corpActions: ca.ok ? ca.value.length : -1,
    },
  };
};

/** 收款配置样板（W-25）：用场景给的配置变体与 chain_checks 判断哪些链开放。 */
export const receiveSample: Sample = async (ctx) => {
  const checks = await ctx.db(async (db) => (await db.query<{ chain_id: number; available: boolean }>("select chain_id, available from chain_checks where scope = $1", [ctx.scope])).rows);
  const list = checks.map((c) => ({ chainId: Number(c.chain_id), available: c.available }));
  const variants = (data(ctx).configs as Record<string, JsonValue> | undefined) ?? { repository: receiveConfig() as unknown as JsonValue };
  const out: Record<string, JsonValue> = {};
  for (const [name, config] of Object.entries(variants)) {
    out[name] = { enabled: enabledChains(list, config).map((c) => c.chainId), verdicts: judgeChains(config, list).map((v) => ({ chainId: v.chainId, reason: v.reason })) };
  }
  // W-25 的另一个入口（地基返修收尾，a5 F7）：读最近 7 天的币安充值记录，缺字段的一条按"待核实"（review），不计入。
  const history = await ctx.adapters.exchange.depositHistory(ctx.now.getTime() - 7 * 86_400_000, ctx.now.getTime());
  out.deposits = history.ok ? history.value.map((d) => ({ id: d.id, verdict: d.verdict, reason: d.reason })) : history.failure.kind;
  return { status: "ok", details: out };
};

/** 链上样板（W-24）：在时间窗里找转入收款地址、金额正好相等的原生 USDC 转账。 */
export const chainSample: Sample = async (ctx) => {
  const queries = (data(ctx).queries as Array<Record<string, JsonValue>> | undefined) ?? [];
  const out: JsonValue[] = [];
  const windows: Record<string, JsonValue> = {};
  for (const q of queries) {
    const r = await ctx.adapters.chain.usdcTransfersTo({
      chainId: Number(q.chainId), to: str(q.to), usdc: str(q.usdc), windowStart: str(q.windowStart), windowEnd: str(q.windowEnd), amount: typeof q.amount === "string" ? q.amount : undefined,
    });
    out.push({ name: str(q.name), ok: r.ok, reason: r.ok ? null : r.reason, transfers: r.ok ? r.value.transfers.map((t) => ({ txHash: t.txHash, blockTime: t.blockTime, value: t.value, finalized: t.finalized })) : [] });
    // 整个窗口是否已结束并全部最终确认（W-24，第二次审查 F7）；不可用的记 null。
    windows[str(q.name)] = r.ok ? r.value.windowFinalized : null;
  }
  return { status: "ok", details: { results: out, windows } };
};

// 公开的测试私钥（常见开发链的第 2 个默认账户），只用来签合成的赎回消息，不放任何资金。
const TEST_SIGNER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

/** 签名样板（W-30）：正确的赎回签名通过；改了任一项或不是登记地址都被拒。 */
export const signatureSample: Sample = async () => {
  const signer = privateKeyToAccount(TEST_SIGNER_KEY);
  const other = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  const appId = "app_test_0001";
  const message = { appId, signer: signer.address, nonce: "nonce-e2e-0001", signedAt: "2027-03-01T15:00:00Z" };
  const signature = await signer.signTypedData(redeemTypedData(8453, message));
  const expected = { appId, chainIds: [8453], signer: signer.address };
  const submittedAt = new Date("2027-03-01T15:01:00Z");
  const check = async (name: string, chainId: number, m: typeof message, sig = signature, exp = expected) => [name, (await verifyRedeem({ chainId, message: m, signature: sig, submittedAt, expected: exp })).ok ? "accepted" : "rejected"] as const;
  const results = await Promise.all([
    check("valid", 8453, message),
    check("app", 8453, { ...message, appId: "app_other_0002" }),
    check("chain", 1, message, signature, { ...expected, chainIds: [8453, 1] }),
    check("address", 8453, { ...message, signer: other.address }, signature, { ...expected, signer: other.address }),
    check("nonce", 8453, { ...message, nonce: "nonce-e2e-0002" }),
    check("signedAt", 8453, { ...message, signedAt: "2027-03-01T15:00:30Z" }),
    check("unregistered", 8453, message, await other.signTypedData(redeemTypedData(8453, message))),
  ]);
  return { status: "ok", details: Object.fromEntries(results) };
};

/** 账本样板（W-33）：两笔预留同时抢同一笔现金只有一笔成功；扣到负数被拒；预留后中断再跑不会预留两次；记下快照版本。 */
export const ledgerSample: Sample = async (ctx) => {
  const m = (holder: string, ref: string) => ({ scope: ctx.scope, holder, ref, reason: "ledger-sample", lockVersion: 1, producedBy: "foundation.ledger-sample" });
  await ctx.db((db) => credit(db, { ...m("owner", "deposit-1"), amount: "100" }));
  const race = await Promise.allSettled([ctx.db((db) => reserve(db, { ...m("owner", "order-a"), amount: "80" })), ctx.db((db) => reserve(db, { ...m("owner", "order-b"), amount: "80" }))]);
  const winners = race.filter((r) => r.status === "fulfilled").length;
  let negative = "accepted";
  try {
    await ctx.db((db) => moveToPayable(db, { ...m("owner", "redeem-1"), amount: "50" }));
  } catch (error) {
    negative = error instanceof LedgerRejected ? "rejected" : "error";
  }
  ctx.fault("foundation.ledger-sample.after-reserve");
  const again = await ctx.db((db) => reserve(db, { ...m("owner", race[0]?.status === "fulfilled" ? "order-a" : "order-b"), amount: "80" }));
  const [row] = await ctx.db((db) => readLedger(db, ctx.scope));
  const versions = await ctx.db(async (db) => (await db.query<{ v: number | null }>("select distinct lock_version as v from holder_ledger_moves where scope = $1", [ctx.scope])).rows.map((r) => r.v));
  return {
    status: "ok",
    details: { raceWinners: winners, negative, rerunApplied: again.applied, available: row?.available ?? null, reserved: row?.reserved ?? null, lockVersions: versions },
  };
};

/**
 * 漏跑样板（W-19）：读某一轮的应跑与实跑对照（expectedVersusActual），应跑却停在 pending 的、连一行记录都没有的都算"漏跑"，
 * 这一轮就不健康（cycleHealthy 为假，心跳不该发成功）。场景 data 给要看的轮次和应跑的任务；结果去掉本任务自己那一行。
 */
export const jobsSample: Sample = async (ctx) => {
  const d = data(ctx);
  const cycleId = str(d.cycleId, ctx.cycleId);
  const expected = Array.isArray(d.expected) ? d.expected.filter((x): x is string => typeof x === "string") : [];
  const runs = (await ctx.db((db) => expectedVersusActual(db, ctx.scope, cycleId, expected))).filter((r) => r.job !== "foundation.jobs-sample");
  return { status: "ok", details: { cycleId, runs: runs.map((r) => ({ job: r.job, status: r.status, reason: r.reason })), healthy: cycleHealthy(runs) } };
};

/**
 * 状态样板（W-03、W-22）：停买可以升级为全停；自动任务不能解除；带核验过的恢复指令才能解除。
 * 两次暂停记在恢复指令提交之前（场景里指令在时钟前 10 分钟提交，暂停在前 15 分钟）：恢复要晚于最新的暂停（第四次审查 F20）。
 * 场景预置的恢复指令带两次暂停之后状态的暂停快照（payload.pauseSnapshot，地基修订 5），W-03 核对一致才恢复。
 * 同一个事务里还做两段自检，结果不进 details（锁定用例按 details 整体比对），不过就抛错，任务记失败、details 对不上：
 *   W-03：早于最新暂停就核验好的恢复指令被拒（resume-older-than-pause），状态不变；
 *   W-22（第四次审查 F29）：一条未处理的暂停指令让 hasPendingPause 为真、effectivePause 为全停；读不到数据库两者都按有暂停。
 *   两段自检写的数据都在保存点里回滚，不留残留。
 */
const NO_COMMAND = "00000000-0000-4000-8000-000000000000";
export const stateSample: Sample = async (ctx) => {
  const P = "foundation.state-sample";
  const now = ctx.now;
  const pausedAt = new Date(now.getTime() - 15 * 60_000);
  const commandId = (v: JsonValue | undefined) => str(v) || NO_COMMAND;
  return ctx.db(async (db) => {
    const a = await transition(db, { kind: "pause", scope: ctx.scope, level: "buy", reason: "sample", actor: "auto", producedBy: P, now: pausedAt });
    const b = await transition(db, { kind: "pause", scope: ctx.scope, level: "all", reason: "sample", actor: "auto", producedBy: P, now: pausedAt });
    await db.query("savepoint stale_resume");
    const stale = (await db.query<{ id: string }>(
      "insert into commands (scope, produced_by, kind, submitted_at, verify_status, verified_at) values ($1, $2, 'resume', $3, 'verified', $3) returning id",
      [ctx.scope, P, new Date(pausedAt.getTime() - 60_000).toISOString()],
    )).rows[0]?.id ?? NO_COMMAND;
    const staleResult = await transition(db, { kind: "resume", scope: ctx.scope, commandId: stale, actor: "owner", producedBy: P, now });
    await db.query("rollback to savepoint stale_resume");
    if (staleResult.ok || staleResult.reason !== "resume-older-than-pause" || staleResult.state.pauseLevel !== "all") throw new Error("w03-stale-resume-accepted");
    const c = await transition(db, { kind: "resume", scope: ctx.scope, commandId: commandId(data(ctx).pendingResume), actor: "auto", producedBy: P, now });
    const d = await transition(db, { kind: "resume", scope: ctx.scope, commandId: commandId(data(ctx).pendingResume), actor: "owner", producedBy: P, now });
    const e = await transition(db, { kind: "resume", scope: ctx.scope, commandId: commandId(data(ctx).verifiedResume), actor: "owner", producedBy: P, now });
    const pendingPause = await pendingPauseSelfCheck(db, ctx.scope, P, e.state.pauseLevel);
    return {
      status: "ok",
      details: { afterBuy: a.state.pauseLevel, afterAll: b.state.pauseLevel, autoResume: c.ok ? "resumed" : c.reason, unverifiedResume: d.ok ? "resumed" : d.reason, verifiedResume: e.ok ? e.state.pauseLevel : e.reason, pendingPause },
    };
  });
};

async function pendingPauseSelfCheck(db: Queryable, scope: string, producedBy: string, level: "none" | "buy" | "all"): Promise<Record<string, JsonValue>> {
  const already = await hasPendingPause(db, scope);
  const before = await effectivePause(db, scope);
  await db.query("savepoint pending_pause");
  await db.query("insert into commands (scope, produced_by, kind) values ($1, $2, 'pause')", [scope, producedBy]);
  const pending = await hasPendingPause(db, scope);
  const withPending = await effectivePause(db, scope);
  await db.query("rollback to savepoint pending_pause");
  const unreadable: Queryable = { query: async () => { throw new Error("database-unreachable"); } };
  const offline = [await hasPendingPause(unreadable, scope), await effectivePause(unreadable, scope)] as const;
  const ok = before === (already ? "all" : level) && pending && withPending === "all" && offline[0] && offline[1] === "all";
  if (!ok) throw new Error("w22-pending-pause-check-failed");
  // 读到的值也写进 details（地基返修收尾，a5 F7）：锁定用例 foundation:state-transitions 照样按 details 整体比对。
  return {
    pendingCommand: { hasPendingPause: pending, effectivePause: withPending },
    databaseUnreadable: { hasPendingPause: offline[0], effectivePause: offline[1] },
  };
}

/** 发件箱样板（W-04）：同一事件键写入两次只有一条；参数不合契约时抛错，不写入。 */
export const outboxSample: Sample = async (ctx) => {
  const n = { scope: ctx.scope, eventKey: "sample:fill:1", level: "immediate" as const, template: "trade-fill" as const, params: { shares: "32" }, producedBy: "foundation.outbox-sample" };
  return ctx.db(async (db) => {
    const first = await enqueue(db, n);
    const second = await enqueue(db, n);
    let bad = "accepted";
    try {
      await enqueue(db, { ...n, eventKey: "sample:bad", params: { totpCode: "123456" } });
    } catch {
      bad = "rejected";
    }
    return { status: "ok", details: { first: first.created, second: second.created, invalid: bad } };
  });
};

/** tablesRoundtrip 里一张表的往返没通过：带着结果抛出，事务回滚后由外层记下（E1b G-g7-04）。 */
class RoundtripFailed extends Error {
  readonly outcome: string;
  constructor(outcome: string) {
    super("roundtrip-failed");
    this.outcome = outcome;
  }
}

/** 表读写样板（S-05 起）：对地基的每张表写入、读回、删除一条合成数据（合成行由场景给出），与写入时一致、删后为空。 */
export const tablesRoundtrip: Sample = async (ctx) => {
  const rows = (data(ctx).rows as Record<string, Record<string, JsonValue>> | undefined) ?? {};
  const results: Record<string, JsonValue> = {};
  for (const [table, row] of Object.entries(rows)) {
    // e2e_runs 每个范围只有一行（就是这次运行的登记），它的读写放在一个派生的 e2e- 范围里做。
    const scope = table === "e2e_runs" ? `${ctx.scope}-rt` : ctx.scope;
    try {
      // 不合格的结果抛 RoundtripFailed，让这张表的写入随事务回滚，回滚之后再记失败结果（E1b G-g7-04）：
      // e2e_runs 的往返在派生范围里做，常规清理收不回那里的登记；别的表也不该留下读回不符的行。
      const check = async (db: Queryable): Promise<string> => {
        await insertRow(db, table, scope, row, "foundation.tables-roundtrip");
        const back = (await db.query<Record<string, unknown>>(`select * from ${table} where scope = $1 and id = $2`, [scope, row.id])).rows[0];
        if (!back) return "missing";
        for (const [k, v] of Object.entries(row)) {
          const got = back[k];
          if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
            if (day(got) !== v) return `mismatch:${k}`;
            continue;
          }
          const norm = (x: unknown) => (x instanceof Date ? x.toISOString() : typeof x === "object" && x !== null ? canonical(x) : x === null ? null : String(x));
          const want = typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) ? new Date(v).toISOString() : norm(v);
          const have = got instanceof Date || (typeof got === "string" && /^\d{4}-\d{2}-\d{2}T/.test(got)) ? new Date(String(got instanceof Date ? got.toISOString() : got)).toISOString() : norm(got);
          if (want !== have && !(typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) && Number(v) === Number(got))) return `mismatch:${k}`;
        }
        if (back.produced_by !== "foundation.tables-roundtrip") return "produced-by";
        await db.query(`delete from ${table} where scope = $1 and id = $2`, [scope, row.id]);
        const left = await db.query(`select 1 from ${table} where scope = $1 and id = $2`, [scope, row.id]);
        return left.rows.length === 0 ? "ok" : "not-deleted";
      };
      const outcome = await ctx.db(async (db: Queryable) => {
        const result = await check(db);
        if (result !== "ok") throw new RoundtripFailed(result);
        return result;
      });
      results[table] = outcome;
    } catch (error) {
      results[table] = error instanceof RoundtripFailed ? error.outcome : `error:${error instanceof Error ? error.message.slice(0, 80) : "unknown"}`;
    }
  }
  const allOk = Object.values(results).every((v) => v === "ok");
  return { status: allOk ? "ok" : "failed", reason: allOk ? undefined : "roundtrip-mismatch", details: results };
};

/** jsonb 会重排对象的键：比较前按键名排序再序列化。 */
function canonical(x: unknown): string {
  if (Array.isArray(x)) return "[" + x.map(canonical).join(",") + "]";
  if (x && typeof x === "object") return "{" + Object.keys(x).sort().map((k) => JSON.stringify(k) + ":" + canonical((x as Record<string, unknown>)[k])).join(",") + "}";
  return JSON.stringify(x);
}

/**
 * 表写入的拒绝路径（S-05 起"契约不符时拒绝"，地基返修收尾，a5 F8 的另一半）：对每张地基表各试两次不合契约的写入——
 * 范围不是 live 也不是 e2e-（约束不满足），以及写一个不存在的列——数据库都要拒绝，而且这次运行里没有写进任何一行。
 * 每次尝试都在保存点里，失败不会把整个事务带坏。合成行取 tables-roundtrip 场景同一份 data.rows。
 */
export const tablesReject: Sample = async (ctx) => {
  const P = "foundation.tables-reject";
  const rows = (data(ctx).rows as Record<string, Record<string, JsonValue>> | undefined) ?? {};
  const results: Record<string, JsonValue> = {};
  await ctx.db(async (db) => {
    const attempt = async (sql: () => Promise<unknown>) => {
      await db.query("savepoint reject_probe");
      try {
        await sql();
        await db.query("release savepoint reject_probe");
        return "accepted";
      } catch {
        await db.query("rollback to savepoint reject_probe");
        return "rejected";
      }
    };
    for (const [table, row] of Object.entries(rows)) {
      const badScope = await attempt(() => insertRow(db, table, "prod", row, P));
      const unknownColumn = await attempt(() => db.query(`insert into ${table} (scope, produced_by, no_such_column) values ($1, $2, 1)`, [ctx.scope, P]));
      const written = (await db.query(`select 1 from ${table} where produced_by = $1 and (scope = $2 or scope = 'prod')`, [P, ctx.scope])).rows.length;
      results[table] = badScope === "rejected" && unknownColumn === "rejected" && written === 0 ? "rejected" : `accepted:${badScope}/${unknownColumn}/${written}`;
    }
  });
  const allRejected = Object.values(results).every((v) => v === "rejected");
  return { status: allRejected ? "ok" : "failed", reason: allRejected ? undefined : "contract-violation-accepted", details: { rejections: results } };
};

/**
 * 卖出建议样板（W-21，地基返修收尾，a5 F7）：经 createProposal 新建——股数超过这一档的持仓被拒、不写入；
 * 按持仓的股数能建；同一理由再建一次被拒，未处理的仍只有一条。持仓由场景 sell-create 预置（先锋仓 32 股）。
 */
export const proposalSample: Sample = async (ctx) => {
  const P = "foundation.proposal-sample";
  const d = (data(ctx).proposal as Record<string, JsonValue> | undefined) ?? {};
  const tier = str(d.tier, "scout-1") as "scout-1";
  const held = new Decimal(str(d.shares, "32"));
  const reasonKey = str(d.reasonKey, "R4:sample");
  const base = { scope: ctx.scope, producedBy: P, source: "rules" as const, tier, reason: "R4", reasonKey, priceFloor: "2.94", validUntil: new Date(ctx.now.getTime() + 86_400_000).toISOString() };
  // 被拒记拒绝码，建成记建议的状态；没有持仓的范围（例如在 no-egress 里跑）三次都记 exceeds-position，不抛错。
  const rejected = async (fn: () => Promise<{ status: string }>) => {
    try {
      return (await fn()).status;
    } catch (error) {
      if (error instanceof ProposalRejected) return error.code;
      throw error;
    }
  };
  return ctx.db(async (db) => {
    const count = async () => (await db.query("select 1 from sell_proposals where scope = $1 and reason_key = $2", [ctx.scope, reasonKey])).rows.length;
    const overHoldings = await rejected(() => createProposal(db, { ...base, shares: held.plus(1).toString() }, ctx.now));
    const writtenAfterReject = await count();
    const created = await rejected(() => createProposal(db, { ...base, shares: held.toString() }, ctx.now));
    const duplicate = await rejected(() => createProposal(db, { ...base, shares: "1" }, ctx.now));
    const open = (await db.query("select 1 from sell_proposals where scope = $1 and reason_key = $2 and status in ('open', 'later')", [ctx.scope, reasonKey])).rows.length;
    return { status: "ok", details: { overHoldings, writtenAfterReject, created, duplicate, openForReason: open } };
  });
};

const MONEYISH = /amount|share|address|price|usdc|principal|cost|fee|balance|quantity/i;
function keyPaths(x: unknown, prefix = ""): string[] {
  if (Array.isArray(x)) return x.flatMap((v) => keyPaths(v, `${prefix}[].`));
  if (x && typeof x === "object") return Object.entries(x).flatMap(([k, v]) => [`${prefix}${k}`, ...keyPaths(v, `${prefix}${k}.`)]);
  return [];
}
/** 返回值里所有字段的路径，以及其中像金额、股数、地址的那些（W-32 的判定口径）。 */
export function moneyFields(x: unknown): { fields: string[]; forbidden: string[] } {
  const fields = [...new Set(keyPaths(x))].sort();
  return { fields, forbidden: fields.filter((f) => MONEYISH.test(f)) };
}

/**
 * 展示投影样板（W-32，地基返修收尾，a5 F7）：经 showcase 读场景 showcase 预置的决策；返回的字段里没有金额、股数、地址之类，
 * 视图 showcase_view 本身也没有这些列。条件里预置的依据文字（带数字）不带出去。
 */
export const showcaseSample: Sample = async (ctx) => {
  return ctx.db(async (db) => {
    const shown = await showcase(db, ctx.scope);
    const { fields, forbidden } = moneyFields(shown);
    const columns = (await db.query<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'showcase_view' order by column_name")).rows.map((r) => r.column_name);
    return {
      status: "ok",
      details: {
        latest: shown.latest,
        conditions: shown.conditions.length,
        fields,
        forbiddenFields: forbidden,
        forbiddenColumns: [...new Set(columns)].filter((c) => MONEYISH.test(c)),
      },
    };
  });
};

/**
 * Privy 样板（W-34，地基返修收尾，a5 F7）：verifyAccessToken 认得出过期的令牌；lookupUser 对签名钱包没建好、只开了短信验证的账号
 * 返回拒绝和原因，合格的账号可以批准。Mock 令牌的受众和适配器取的一样（NEXT_PUBLIC_PRIVY_APP_ID，没设时 app_test_0001）。
 * 场景 data.privyUsers 按顺序给要查的账号，Mock 按同样的顺序回应。
 */
export const privySample: Sample = async (ctx) => {
  const privy = ctx.adapters.privy;
  if (privy.real) {
    const skipped: JobResult = { status: "ok", details: { privy: "skipped-real" } };
    return skipped;
  }
  const nowSeconds = Math.floor(ctx.now.getTime() / 1000);
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "app_test_0001";
  const sub = "did:privy:sampleuser000000000000000";
  const token = (exp: number) => Buffer.from(JSON.stringify({ iss: "privy.io", aud: appId, sub, sid: "sample-session", iat: nowSeconds - 60, exp }), "utf8").toString("base64url");
  const verdict = (r: { ok: boolean; reason?: string }) => (r.ok ? "ok" : (r.reason ?? "rejected"));
  const tokens = { valid: verdict(privy.verifyAccessToken(token(nowSeconds + 3600), nowSeconds)), expired: verdict(privy.verifyAccessToken(token(nowSeconds - 60), nowSeconds)) };
  const users = (data(ctx).privyUsers as Array<Record<string, JsonValue>> | undefined) ?? [];
  const lookups: Record<string, JsonValue> = {};
  for (const u of users) {
    const r = await privy.lookupUser(str(u.userId));
    lookups[str(u.name)] = r.ok ? "approvable" : r.reason;
  }
  return { status: "ok", details: { tokens, lookups } };
};

class ProbeRollback extends Error {}

/** 网页角色的边界（S-04、foundation:web-role-limits）：以网页角色写、改、删 live 的账本和暂停状态、读 live 的动态码、写不认识的范围、提交自填时间的 live 指令，都应被数据库拒绝；整个探测事务最后回滚，不留残留。 */
export const webRoleProbe: Sample = async () => {
  const attempts: Record<string, JsonValue> = {};
  let role = "";
  try {
    await withWebTransaction(async (db) => {
      role = (await db.query<{ r: string }>("select current_user::text as r")).rows[0]?.r ?? "";
      const probe = async (name: string, sql: string, params: unknown[] = [], zeroRowsIsRejection = false) => {
        await db.query("savepoint probe");
        try {
          const r = await db.query(sql, params);
          attempts[name] = zeroRowsIsRejection && (r.rowCount ?? 0) === 0 ? "rejected" : "allowed";
        } catch {
          attempts[name] = "rejected";
        }
        await db.query("rollback to savepoint probe");
      };
      await probe("insert-live-ledger", "insert into holder_ledger (scope, produced_by, holder, available) values ('live', 'probe', 'e2e-probe', 1)");
      await probe("update-live-ledger", "update holder_ledger set available = available + 1 where scope = 'live'", [], true);
      await probe("delete-live-ledger", "delete from holder_ledger where scope = 'live'", [], true);
      await probe("insert-live-state", "insert into system_state (scope, produced_by, updated_by) values ('live', 'probe', 'probe')");
      await probe("update-live-state", "update system_state set pause_level = 'none' where scope = 'live'", [], true);
      await probe("delete-live-state", "delete from system_state where scope = 'live'", [], true);
      await probe("unknown-scope", "insert into commands (scope, produced_by, kind) values ('staging', 'probe', 'pause')");
      await probe("live-command-own-time", "insert into commands (scope, produced_by, kind, submitted_at) values ('live', 'probe', 'pause', now() - interval '1 hour')");
      await db.query("savepoint read_codes");
      await db.query("insert into command_secrets (scope, produced_by, command_id, code) values ('live', 'probe', gen_random_uuid(), '000000')");
      const codes = await db.query("select 1 from command_secrets where scope = 'live'");
      attempts["read-live-codes"] = codes.rows.length === 0 ? "rejected" : "allowed";
      await db.query("rollback to savepoint read_codes");
      throw new ProbeRollback();
    });
  } catch (error) {
    if (!(error instanceof ProbeRollback)) throw error;
  }
  const residue = await withWebTransaction(async (db) => {
    const r = await db.query<{ n: string }>("select (select count(*) from holder_ledger where scope = 'live' and holder = 'e2e-probe') + (select count(*) from commands where scope = 'live' and produced_by = 'probe') as n");
    return Number(r.rows[0]?.n ?? "0");
  }, { readOnly: true });
  const allRejected = Object.values(attempts).every((v) => v === "rejected");
  return { status: allRejected && residue === 0 ? "ok" : "failed", details: { role, attempts, residue } };
};

/**
 * 无外呼（foundation:no-egress，也是 W-18 的证明）：跑完全部样板，真实外呼次数为 0，也没有启动过 Codex 子进程。
 * 邮件和心跳两个渠道也走一遍（第三次审查 F13）：发三封，Mock 依次给出"已发出""明确失败""结果不明"；心跳发一次 ok、一次 fail，
 * 正文 "OK" 算送到、"OK (not found)" 不算。样板抛错不再吞掉：记进 details.errors，不算 ran，任务记失败。
 */
export const noEgress: Sample = async (ctx) => {
  const before = egressSnapshot();
  const ran: string[] = [];
  const errors: Record<string, JsonValue> = {};
  const attempt = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      ran.push(name);
    } catch (error) {
      errors[name] = (error instanceof Error ? error.message : String(error)).slice(0, 120);
    }
  };
  // 全部样板都跑一遍（plan 3.3"跑完全部样板场景"，第四次审查 F30：账本、状态、EDGAR 失败、漏跑、表读写、网页角色也算）。
  const samples: Record<string, Sample> = {
    selfCheck, edgarSample, edgarFailure, marketSample, exchangeSample, receiveSample, chainSample, signatureSample, ledgerSample, stateSample, outboxSample, jobsSample, tablesRoundtrip, webRoleProbe,
    // 地基返修收尾（a5 F7、F8）新增的样板也算全部样板。
    tablesReject, proposalSample, showcaseSample, privySample,
  };
  for (const [name, fn] of Object.entries(samples)) await attempt(name, () => fn(ctx));
  const mail: JsonValue[] = [];
  await attempt("mailer", async () => {
    for (const n of [1, 2, 3]) mail.push((await ctx.adapters.mailer.send({ to: "owner@example.com", subject: `no-egress ${n}`, text: "synthetic" })).outcome);
  });
  const heartbeat: Record<string, JsonValue> = {};
  await attempt("heartbeat", async () => {
    heartbeat.ok = (await ctx.adapters.heartbeat.ping("ok")).delivered;
    heartbeat.fail = (await ctx.adapters.heartbeat.ping("fail")).delivered;
  });
  let codexMockResult: JsonValue = null;
  await attempt("codex-mock", async () => {
    const { z } = await import("zod");
    const llm = await ctx.adapters.llm.extract({ provider: "codex", accession: "0000000000-27-000001", prompt: { system: "s", user: "u" }, schema: z.object({ v: z.string().nullable() }), callsSoFar: 0 });
    codexMockResult = llm.ok ? "ok" : llm.reason;
  });
  const delta = egressAttemptsSince(before);
  const clean = delta.real === 0 && delta.blocked === 0 && delta.spawns === 0 && Object.keys(errors).length === 0;
  return { status: clean ? "ok" : "failed", details: { ran, errors, mailer: mail, heartbeat, real: delta.real, blocked: delta.blocked, spawns: delta.spawns, codexMockResult } };
};
