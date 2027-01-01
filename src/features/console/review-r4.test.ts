import { Secret, TOTP } from "otpauth";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { markCommandExecuted } from "@/lib/contracts/command";
import type { Queryable } from "@/lib/db/types";
import { loadRules } from "@/lib/policy/rules";
import type { JobContext } from "@/lib/runner/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { jobs } from "./jobs";
import { readFollowers, readPayouts, readSellPage } from "./read";
import { insertCommand, type SubmitInput } from "./submit";
import { commandGuide, payoutGuide, verifyGuide } from "./status-guide";
import { CommandList } from "./ui/command-list";

// PR #70 审查 r4（docs/decisions/console.md C20）在 PGlite 上走一遍：F1 付款单页读不出时不诱导重复付款、F2 名单与登记不带登录邮箱、
// F3 主动卖出的核验状态与执行结果分开显示、F4 撤销批准的 Privy 编号从名单记录生成。页面经 readAsOwner 读的是这个 PGlite 库。
// 合成密钥、合成地址、合成交易编号、合成邮箱，只在单元测试里用。
const SECRET = "JBSWY3DPEHPK3PXP";
const totp = new TOTP({ secret: Secret.fromBase32(SECRET), digits: 6, period: 30, algorithm: "SHA1" });
type Row = Record<string, unknown>;
let tdb: TestDb;
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

const sql = <T extends Row = Row>(text: string, params: unknown[] = []) => tdb.as("test_migrator", async (q) => (await q.query<T>(text, params)).rows);
const web = <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_web", fn, { viewer: "owner" });
const worker = <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_worker", fn, { viewer: "system" });
const submit = (scope: string, input: SubmitInput) => web((db) => insertCommand(db, scope, input));
const runJob = (scope: string, name = "console.commands") => {
  const now = new Date();
  const ctx: JobContext = {
    scope, cycleId: `unit-${now.getTime()}`, now, clock: { now: () => now }, adapters: {} as JobContext["adapters"], rules: loadRules(),
    db: <T,>(fn: (db: Queryable) => Promise<T>) => worker(fn),
    fault: () => undefined, totpSecret: () => SECRET, ensureRunnerLock: async () => true, scenario: null,
  };
  return jobs.find((j) => j.name === name)!.run(ctx);
};

// 页面经 readAsOwner 读：这里换成以发起人身份读 PGlite 里 pageScope 这个范围。
let pageScope = "";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("@/lib/auth/session", () => ({ requireOwner: async () => ({ ok: true }), pageGuard: async () => ({}) }));
vi.mock("@/features/console/web", () => ({
  readAsOwner: (_owner: unknown, fn: (db: Queryable, scope: string) => Promise<unknown>) => web((db) => fn(db, pageScope)),
}));

let n = 0;
const txHash = () => "0x" + (0xe4000 + ++n).toString(16).padStart(64, "0");
const itemOf = (html: string, amount: string) => html.split("<li").find((li) => li.includes(amount)) ?? "";
/** "补转"只能出现在"只有确认……都没有给这张单付到任何金额"这个条件之后（C24）；不出现无条件的"重新转账""请按付款单转账"。 */
const noBlindRetransfer = (s: string) => {
  expect(s).not.toMatch(/重新转账|请按付款单(重新)?转账/);
  for (const m of s.matchAll(/补转/g)) expect(s.slice(0, m.index)).toMatch(/只有确认[^。]*都没有给这张单付到任何金额[^。]*$/);
};

describe("F1 付款单页：金额或时间读不出、凭证没通过时，先核对原转账，不提示重新转账", () => {
  const mismatch = async (scope: string, reason: string, amount: string) =>
    (await sql<{ id: string }>(
      `insert into payouts (scope, produced_by, version, kind, redemption_id, payout_address, chain_id, usdc_contract, amount, status, mismatch_reason)
       values ($1, 'fixture', 1, 'redemption', gen_random_uuid(), $2, 8453, $3, $4, 'mismatch', $5) returning id`,
      [scope, "0x" + "c3".repeat(20), "0x" + "a1".repeat(20), amount, reason],
    ))[0]!.id;
  const pending = async (scope: string, amount: string) =>
    (await sql<{ id: string }>(
      `insert into payouts (scope, produced_by, version, kind, redemption_id, payout_address, chain_id, usdc_contract, amount, status)
       values ($1, 'fixture', 1, 'redemption', gen_random_uuid(), $2, 8453, $3, $4, 'pending') returning id`,
      [scope, "0x" + "c3".repeat(20), "0x" + "a1".repeat(20), amount],
    ))[0]!.id;
  /** 一条已执行完（follow 核对过）的凭证指令，交易编号是核对过的那一笔。 */
  const doneProof = async (scope: string, payoutId: string, tx: string) =>
    sql(
      `insert into commands (scope, produced_by, kind, target, payload, verify_status, exec_status, verified_at, executed_at)
       values ($1, 'console.web', 'payout-proof', $2, $3::jsonb, 'verified', 'done', now(), now())`,
      [scope, payoutId, JSON.stringify({ payoutId, payoutVersion: "1", txHash: tx })],
    );

  it("读不出：提示先核对原转账、核对无误用同一个交易编号重新提交，给出原交易编号；补转只在确认原款没到账之后", async () => {
    const scope = "e2e-console-r4-unreadable";
    const id = await mismatch(scope, "unreadable", "619.01");
    const tx = txHash();
    await doneProof(scope, id, tx);
    const data = await web((db) => readPayouts(db, scope));
    const p = data.payouts.find((x) => x.id === id)!;
    const hint = payoutGuide(p, { replaced: false, commands: data.commands, inFlight: data.inFlight }).next!;
    expect(hint).toContain("逐笔核对可能付给这张单的转账");
    expect(hint).toContain("用同一个交易编号重新提交付款凭证");
    expect(hint).toContain(tx);
    expect(hint).toContain("不要急着再转");
    noBlindRetransfer(hint);

    pageScope = scope;
    const { default: PayoutsPage } = await import("@/app/payouts/page");
    const html = renderToStaticMarkup(await PayoutsPage());
    const item = itemOf(html, "619.01");
    expect(item).toContain("金额或时间读不出");
    expect(item).toContain("逐笔核对可能付给这张单的转账");
    expect(item).toContain("提交付款凭证");
    noBlindRetransfer(html);
  });

  it("地址、链、币种不对、早于付款单：同样先核对原转账（可能只是填错编号），不出现无条件的重新转账", async () => {
    const scope = "e2e-console-r4-mismatch";
    const amounts: Record<string, string> = { "wrong-address": "101.01", "wrong-chain": "102.02", "wrong-token": "103.03", "before-sheet": "104.04" };
    for (const [reason, amount] of Object.entries(amounts)) await mismatch(scope, reason, amount);
    pageScope = scope;
    const { default: PayoutsPage } = await import("@/app/payouts/page");
    const html = renderToStaticMarkup(await PayoutsPage());
    for (const amount of Object.values(amounts)) {
      const item = itemOf(html, amount);
      expect(item, amount).toContain("逐笔核对可能付给这张单的转账");
      expect(item, amount).toContain("改填付这张单的那一笔");
      noBlindRetransfer(item);
    }
  });

  it("待付的单上次凭证没通过（动态码错、执行方核对失败）：说明原因，已经转出的不要再转，重新提交凭证即可", async () => {
    const scope = "e2e-console-r4-retry";
    const a = await pending(scope, "201.01");
    const b = await pending(scope, "202.02");
    const wrong = await submit(scope, { kind: "payout-proof", target: a, payload: { payoutId: a, txHash: txHash() }, code: "000000" });
    if (!wrong.ok) throw new Error(wrong.reason);
    await runJob(scope);
    // b：核验通过、follow 核对时链上读不出（原因代码不在表里），执行失败，付款单还是待付。
    const good = await submit(scope, { kind: "payout-proof", target: b, payload: { payoutId: b, txHash: txHash() }, code: totp.generate() });
    if (!good.ok) throw new Error(good.reason);
    await runJob(scope);
    await worker((db) => markCommandExecuted(db, { scope, commandId: good.commandId, status: "failed", reason: "receipt-unreadable", at: new Date() }));

    pageScope = scope;
    const { default: PayoutsPage } = await import("@/app/payouts/page");
    const html = renderToStaticMarkup(await PayoutsPage());
    const itemA = itemOf(html, "201.01");
    expect(itemA).toContain("上次提交的付款凭证没有通过：动态码没有通过核验");
    expect(itemA).toContain("已经转出的不要再转");
    const itemB = itemOf(html, "202.02");
    expect(itemB).toContain("上次提交的付款凭证没有通过：后台没有处理成功（receipt-unreadable）");
    expect(itemB).toContain("不能确认是否经过链上核对");
    expect(itemB).toContain("已经转出的不要再转");
    noBlindRetransfer(itemA);
    noBlindRetransfer(itemB);
    // 指令历史：b 核验已通过，执行失败另起一行，也先提醒核对原转账。
    expect(html).toContain("执行失败：原因代码 receipt-unreadable");
    expect(html).toContain("不要直接再转：先核对原转账是否已经到账");
    // 转账步骤只给没提交过凭证的待付单（审查 r5 F1）：上次凭证没通过的单不再给提现步骤。
    expect(html).not.toContain("提现白名单");
  });

  it("没有提交过凭证的待付单给转账步骤；正在核对的单不给转账步骤，也不给表单", async () => {
    const p = { id: "00000000-0000-4000-8000-00000000c001", status: "pending" as const, mismatchReason: null, txHash: null, voidReason: null };
    expect(payoutGuide(p, { replaced: false, commands: [], inFlight: [] })).toMatchObject({ state: "payable", actions: ["mark-paid"] });
    const checking = payoutGuide({ ...p, status: "mismatch", mismatchReason: "unreadable" }, { replaced: false, commands: [], inFlight: [{ kind: "payout-proof", target: p.id }] });
    expect(checking).toMatchObject({ state: "proof-checking", actions: [] });
    expect(checking.next).not.toContain("提现");
  });
});

describe("F2 跟投名单和登记页不带登录邮箱，用跟投人编号关联", () => {
  it("readFollowers 的名单与登记都没有邮箱字段；页面上没有邮箱，登记显示跟投人编号", async () => {
    const scope = "e2e-console-r4-email";
    const email = "r4-synthetic-follower@example.com";
    const [f] = await sql<{ id: string }>(
      `insert into followers (scope, produced_by, privy_user_id, signer_address, email, approved_at, status)
       values ($1, 'fixture', 'did:privy:r4follower000000000000000', $2, $3, now(), 'approved') returning id`,
      [scope, "0x" + "f4".repeat(20), email],
    );
    await sql(
      `insert into follow_claims (scope, produced_by, follower_id, chain_id, amount, payout_address, status) values ($1, 'fixture', $2, 8453, 321.09, $3, 'confirmed')`,
      [scope, f!.id, "0x" + "d4".repeat(20)],
    );
    const data = await web((db) => readFollowers(db, scope));
    expect(data.followers).toHaveLength(1);
    expect(data.claims).toHaveLength(1);
    expect(JSON.stringify(data)).not.toContain(email);
    expect(data.followers[0]).not.toHaveProperty("email");
    expect(data.claims[0]).not.toHaveProperty("followerEmail");
    expect(data.claims[0]).toMatchObject({ followerId: f!.id, followerListed: true });

    pageScope = scope;
    const { default: FollowersPage } = await import("@/app/followers/page");
    const html = renderToStaticMarkup(await FollowersPage());
    expect(html).not.toContain(email);
    expect(html).not.toContain("@example.com");
    expect(itemOf(html, "321.09")).toContain(f!.id);
    expect(itemOf(html, "0x" + "f4".repeat(20))).toContain(f!.id);
  });
});

describe("F3 主动卖出：核验状态与执行结果分开显示，执行失败给出能照着做的原因", () => {
  const seed = async (scope: string) => {
    await sql("insert into system_state (scope, produced_by, mode, updated_by) values ($1, 'fixture', 'live', 'fixture')", [scope]);
    const [o] = await sql<{ id: string }>(
      `insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status, fee)
       values ($1, 'fixture', 'scout-1', 1, 'scout-1-1-0000000000000000000000000', 'BUY', 'buy', 3.06, 32, 'filled', 0.17) returning id`,
      [scope],
    );
    await sql(
      `insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at)
       values ($1, 'fixture', 'exec-scout', $2, 'scout-1-1', 32, 3.05, now() - interval '10 days')`,
      [scope, o!.id],
    );
    await sql(
      `insert into job_runs (scope, produced_by, cycle_id, job, status, details, started_at, finished_at) values ($1, 'fixture', 'quote-r4', 'trading.reconcile', 'ok', $2::jsonb, now(), now())`,
      [scope, JSON.stringify({ confirmQuote: { price: "3.00", capturedAt: new Date().toISOString(), source: "fixture-synthetic" } })],
    );
  };
  const manualSell = async (scope: string) => {
    const r = await submit(scope, { kind: "manual-sell", target: null, payload: { tier: "scout-1", shares: "10", priceFloor: "2.94" }, code: totp.generate() });
    if (!r.ok) throw new Error(r.reason);
    return r.commandId;
  };
  const listHtml = async (scope: string) => {
    const { commands } = await web((db) => readSellPage(db, scope));
    return { commands, html: renderToStaticMarkup(createElement(CommandList, { title: "提交过的主动卖出", commands })) };
  };

  it("提交之后全停：动态码核验通过（已核验），建确认时被拒，执行失败写明全停和恢复后再提交", async () => {
    const scope = "e2e-console-r4-sell-paused";
    await seed(scope);
    const id = await manualSell(scope);
    await sql("update system_state set pause_level = 'all', pause_reasons = $2::jsonb where scope = $1", [scope, JSON.stringify([{ level: "all", reason: "发起人暂停全部交易", at: new Date().toISOString() }])]);
    await runJob(scope);
    expect((await sql("select verify_status, exec_status, reason from commands where id = $1", [id]))[0]).toMatchObject({ verify_status: "verified", exec_status: "failed", reason: "blocked" });
    const { commands, html } = await listHtml(scope);
    expect(commands[0]).toMatchObject({ id, reason: "blocked" });
    expect(html).toContain(">已核验<");
    expect(html).toContain("执行失败：当时全部交易已暂停");
    expect(html).toContain("恢复交易之后，需要卖出再重新提交");
  });

  it("提交之后持仓变了：执行失败写明持仓不够、按现在的持仓重新填股数", async () => {
    const scope = "e2e-console-r4-sell-position";
    await seed(scope);
    const id = await manualSell(scope);
    await sql("update fills set quantity = 5 where scope = $1", [scope]);
    await runJob(scope);
    expect((await sql("select exec_status, reason from commands where id = $1", [id]))[0]).toMatchObject({ exec_status: "failed", reason: "exceeds-position" });
    const { html } = await listHtml(scope);
    expect(html).toContain(">已核验<");
    expect(html).toContain("执行失败：这一档的持仓变了");
  });

  it("确认建好、等 trading 卖出：已核验加等待卖出；trading 执行失败（原因代码不在表里）：原样给出代码和下一步", async () => {
    const scope = "e2e-console-r4-sell-trading";
    await seed(scope);
    const id = await manualSell(scope);
    await runJob(scope);
    let { html } = await listHtml(scope);
    expect(html).toContain(">已核验<");
    expect(html).toContain("执行结果：等待卖出");
    await worker((db) => markCommandExecuted(db, { scope, commandId: id, status: "failed", reason: "market-closed", at: new Date() }));
    ({ html } = await listHtml(scope));
    expect(html).toContain(">已核验<");
    // 审查 r5 F3：原因认不出时不断言"没有卖出"，先核对订单、成交和持仓股数。
    expect(html).toContain("执行失败：原因代码 market-closed。");
    expect(html).toContain("先在状态页核对订单、成交和持仓股数");
    expect(html).not.toContain("没有卖出");
  });

  it("没通过核验的不另起执行结果；核验时复核不通过的写明原因，不说动态码错", () => {
    const base = { kind: "payout-proof" as const, execStatus: "skipped" as const };
    expect(commandGuide({ ...base, verifyStatus: "failed", reason: "code-wrong" }).exec).toBeNull();
    expect(verifyGuide({ verifyStatus: "failed", reason: "code-wrong" }).text).toBe("动态码没有通过核验");
    expect(verifyGuide({ verifyStatus: "failed", reason: "tx-already-used" }).text).toContain("已核销了别的付款单");
  });
});

describe("F4 撤销批准：Privy 编号从已校验的跟投人记录生成，不存请求里带来的", () => {
  const follower = async (scope: string, privy: string, signer: string) =>
    (await sql<{ id: string }>(
      `insert into followers (scope, produced_by, privy_user_id, signer_address, email, approved_at, status) values ($1, 'fixture', $2, $3, 'r4-revoke@example.com', now(), 'approved') returning id`,
      [scope, privy, signer],
    ))[0]!.id;
  const C = "did:privy:r4revokec0000000000000000";
  const OTHER = "did:privy:r4revokeother000000000000";

  it("只带跟投人编号：指令里的 privyUserId 是这个人的；带了别人的 Privy 编号或别的跟投人编号：400，什么都不写", async () => {
    const scope = "e2e-console-r4-revoke";
    const c = await follower(scope, C, "0x" + "f5".repeat(20));
    const other = await follower(scope, OTHER, "0x" + "f6".repeat(20));
    const before = (await sql("select 1 from commands where scope = $1", [scope])).length;
    expect(await submit(scope, { kind: "revoke-follower", target: c, payload: { followerId: c, privyUserId: OTHER }, code: "123456" })).toMatchObject({ ok: false, status: 400, reason: "follower-mismatch" });
    expect(await submit(scope, { kind: "revoke-follower", target: c, payload: { followerId: other }, code: "123456" })).toMatchObject({ ok: false, status: 400, reason: "follower-mismatch" });
    expect((await sql("select 1 from commands where scope = $1", [scope])).length).toBe(before);
    expect((await sql("select 1 from command_secrets where scope = $1", [scope])).length).toBe(0);

    const r = await submit(scope, { kind: "revoke-follower", target: c, payload: { followerId: c }, code: "123456" });
    if (!r.ok) throw new Error(r.reason);
    const [row] = await sql<{ target: string; payload: Row }>("select target, payload from commands where id = $1", [r.commandId]);
    expect(row).toMatchObject({ target: c, payload: { followerId: c, privyUserId: C } });

    // 带了同一个人的 Privy 编号：照收，写的仍是名单记录里的值。
    const same = await submit(scope, { kind: "revoke-follower", target: c, payload: { followerId: c, privyUserId: C }, code: "123456" });
    expect(same).toMatchObject({ ok: true });
  });

  it("页面上的撤销表单不带 Privy 编号", async () => {
    const { RevokeFollowerForm } = await import("./ui/forms");
    const html = renderToStaticMarkup(createElement(RevokeFollowerForm, { followerId: "00000000-0000-4000-8000-00000000c004" }));
    expect(html).not.toContain("did:privy:");
  });
});
