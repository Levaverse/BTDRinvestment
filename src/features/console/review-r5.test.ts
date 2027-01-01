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
import { readSellPage } from "./read";
import { FORBID_CHECK } from "./status-guide";
import { insertCommand, type SubmitInput } from "./submit";
import { CommandList } from "./ui/command-list";

// PR #70 审查 r5（docs/decisions/console.md C21）的四条必修各一条页面回归，在 PGlite 上渲染真实页面（页面经 readAsOwner 读这个库）：
// F1 冻结、核对中的付款单不和可付款的单列在一起，不给转账步骤；F2 卖出建议先到期时只显示"已失效"，已有执行结果到期后照样显示；
// F3 卖出指令执行失败、原因认不出时不断言"没有卖出"；F4 付款凭证读不出后，更正提交没过动态码，提示不把它称作原转账。
// 合成密钥、合成地址、合成交易编号，只在单元测试里用。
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
const runJob = (scope: string) => {
  const now = new Date();
  const ctx: JobContext = {
    scope, cycleId: `unit-${now.getTime()}`, now, clock: { now: () => now }, adapters: {} as JobContext["adapters"], rules: loadRules(),
    db: <T,>(fn: (db: Queryable) => Promise<T>) => worker(fn),
    fault: () => undefined, totpSecret: () => SECRET, ensureRunnerLock: async () => true, scenario: null,
  };
  return jobs.find((j) => j.name === "console.commands")!.run(ctx);
};

let pageScope = "";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined }),
  notFound: () => {
    throw new Error("not-found");
  },
}));
vi.mock("@/lib/auth/session", () => ({ requireOwner: async () => ({ ok: true }), pageGuard: async () => ({}) }));
vi.mock("@/features/console/web", () => ({
  readAsOwner: (_owner: unknown, fn: (db: Queryable, scope: string) => Promise<unknown>) => web((db) => fn(db, pageScope)),
}));

let n = 0;
const txHash = () => "0x" + (0xe5000 + ++n).toString(16).padStart(64, "0");
const itemOf = (html: string, amount: string) => html.split("<li").find((li) => li.includes(amount)) ?? "";
const payoutsHtml = async (scope: string) => {
  pageScope = scope;
  const { default: PayoutsPage } = await import("@/app/payouts/page");
  return renderToStaticMarkup(await PayoutsPage());
};
const proposalHtml = async (scope: string, id: string) => {
  pageScope = scope;
  const { default: ProposalPage } = await import("@/app/sell/[id]/page");
  return renderToStaticMarkup(await ProposalPage({ params: Promise.resolve({ id }) }));
};
const insertPayout = async (scope: string, amount: string, status: string, extra: { mismatch?: string } = {}) =>
  (await sql<{ id: string }>(
    `insert into payouts (scope, produced_by, version, kind, redemption_id, payout_address, chain_id, usdc_contract, amount, status, mismatch_reason)
     values ($1, 'fixture', 1, 'redemption', gen_random_uuid(), $2, 8453, $3, $4, $5, $6) returning id`,
    [scope, "0x" + "c3".repeat(20), "0x" + "a1".repeat(20), amount, status, extra.mismatch ?? null],
  ))[0]!.id;

describe("F1 付款单页：冻结、核对中的单单列一栏，不给转账步骤，不把冻结前的地址标为收款地址", () => {
  it("只有可付款的单有提现步骤和提交付款凭证；冻结单提示停止付款、核实身份、等新版本", async () => {
    const scope = "e2e-console-r5-frozen";
    const payable = await insertPayout(scope, "619.01", "pending");
    await insertPayout(scope, "120.01", "frozen");
    await insertPayout(scope, "130.01", "awaiting_chain");
    const checking = await insertPayout(scope, "140.01", "pending");
    const sent = await submit(scope, { kind: "payout-proof", target: checking, payload: { payoutId: checking, txHash: txHash() }, code: totp.generate() });
    if (!sent.ok) throw new Error(sent.reason);
    const html = await payoutsHtml(scope);
    const [pay, hold] = html.split("冻结或核对中（现在不要付款）");
    // 待付款单一栏只有可付款的那一张。
    expect(pay).toContain("619.01");
    for (const amount of ["120.01", "130.01", "140.01"]) {
      expect(pay, amount).not.toContain(amount);
      expect(hold, amount).toContain(amount);
    }
    // 提现步骤只出现一次，就在可付款的那一张上；栏目说明里没有。
    expect(html.match(/提现白名单/g)).toHaveLength(1);
    expect(itemOf(html, "619.01")).toContain("提现白名单");
    expect(itemOf(html, "619.01")).toContain(">提交付款凭证</button>");
    const frozen = itemOf(html, "120.01");
    expect(frozen).toContain("停止付款");
    expect(frozen).toContain("原来就认识的渠道");
    expect(frozen).toContain("等新版本付款单生成");
    expect(frozen).toContain("冻结前的收款地址（已停用，不要向它转账）");
    expect(frozen).not.toContain(">收款地址<");
    expect(frozen).not.toContain(">提交付款凭证</button>");
    expect(frozen).toContain("登记新收款地址");
    for (const amount of ["120.01", "130.01", "140.01"]) {
      const li = itemOf(html, amount);
      expect(FORBID_CHECK["pay-steps"]({ texts: [li] }), amount).toBeNull();
    }
    expect(itemOf(html, "140.01")).toContain("等待链上核对");
    expect(payable).toBeTruthy();
  });
});

describe("F2 卖出确认页：有效期取两者较早的，只显示一种状态；已有执行结果到期后照样显示", () => {
  const seedConfirmed = async (scope: string, o: { proposalMinutes: number; commandMinutes: number; status: string; exec?: "done" | "failed"; reason?: string }) => {
    const expiresAt = new Date(Date.now() + o.commandMinutes * 60_000).toISOString();
    const id = crypto.randomUUID();
    const cmd = (await sql<{ id: string }>(
      `insert into commands (scope, produced_by, kind, target, payload, submitted_at, verify_status, verified_at) values ($1, 'console.web', 'sell', $2, $3::jsonb, now() - interval '2 hours', 'verified', now() - interval '2 hours') returning id`,
      [scope, id, JSON.stringify({ proposalId: id, expiresAt })],
    ))[0]!.id;
    await sql(
      `insert into sell_proposals (id, scope, produced_by, source, tier, shares, reason, reason_key, price_floor, confirmed_price, valid_until, status, command_id)
       values ($1, $2, 'fixture', 'rules', 'scout-1', 32, 'R4', $3, 2.94, 3, now() + make_interval(mins => $4), $5, $6)`,
      [id, scope, `R4:${id}`, o.proposalMinutes, o.status, cmd],
    );
    if (o.exec) await worker((db) => markCommandExecuted(db, { scope, commandId: cmd, status: o.exec!, reason: o.reason, at: new Date() }));
    return { id, cmd };
  };

  it("建议先到期、已核验的确认还没到期且没执行：只显示已失效，不显示等待卖出，不给按钮", async () => {
    const scope = "e2e-console-r5-lapsed";
    const { id } = await seedConfirmed(scope, { proposalMinutes: -1, commandMinutes: 60, status: "confirmed" });
    const html = await proposalHtml(scope, id);
    expect(html).toContain(">已失效<");
    expect(html).not.toContain("等待卖出");
    expect(html).not.toContain(">已核验<");
    expect(html).not.toContain("同意卖出");
  });

  it("已执行的确认在自身到期之后仍显示执行结果（全部成交）；执行失败的也一直显示原因", async () => {
    const scope = "e2e-console-r5-result";
    const done = await seedConfirmed(scope, { proposalMinutes: -1, commandMinutes: -30, status: "used", exec: "done" });
    const [o] = await sql<{ id: string }>(
      `insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status, fee, proposal_id)
       values ($1, 'fixture', 'sell-r5', 1, 'sell-r5-1-00000000000000000000000000', 'SELL', 'sell', 2.94, 32, 'filled', 0.17, $2) returning id`,
      [scope, done.id],
    );
    await sql(
      `insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'fixture', 'exec-r5', $2, 'sell-r5-1', 32, 3.01, now() - interval '1 hour')`,
      [scope, o!.id],
    );
    const html = await proposalHtml(scope, done.id);
    expect(html).toContain(">已失效<");
    expect(html).toContain("执行结果：全部成交（32 股）");
    expect(html).not.toContain("等待卖出");

    const failed = await seedConfirmed(scope, { proposalMinutes: -1, commandMinutes: -30, status: "confirmed", exec: "failed", reason: "blocked" });
    const failedHtml = await proposalHtml(scope, failed.id);
    expect(failedHtml).toContain(">已失效<");
    expect(failedHtml).toContain("执行失败：当时全部交易已暂停");
  });
});

describe("F3 卖出指令执行失败、原因认不出：不断言没有卖出，先核对订单、成交和剩余股数", () => {
  it("主动卖出的历史和详情页都不说没有卖出", async () => {
    const scope = "e2e-console-r5-unknown";
    await sql("insert into system_state (scope, produced_by, mode, updated_by) values ($1, 'fixture', 'live', 'fixture')", [scope]);
    const [buy] = await sql<{ id: string }>(
      `insert into order_intents (scope, produced_by, intent_key, attempt, client_order_id, side, purpose, limit_price, quantity, status, fee)
       values ($1, 'fixture', 'scout-1', 1, 'scout-1-1-0000000000000000000000000', 'BUY', 'buy', 3.06, 32, 'filled', 0.17) returning id`,
      [scope],
    );
    await sql(
      `insert into fills (scope, produced_by, execution_id, order_intent_id, client_order_id, quantity, price, filled_at) values ($1, 'fixture', 'exec-scout', $2, 'scout-1-1', 32, 3.05, now() - interval '10 days')`,
      [scope, buy!.id],
    );
    await sql(
      `insert into job_runs (scope, produced_by, cycle_id, job, status, details, started_at, finished_at) values ($1, 'fixture', 'quote-r5', 'trading.reconcile', 'ok', $2::jsonb, now(), now())`,
      [scope, JSON.stringify({ confirmQuote: { price: "3.00", capturedAt: new Date().toISOString(), source: "fixture-synthetic" } })],
    );
    const r = await submit(scope, { kind: "manual-sell", target: null, payload: { tier: "scout-1", shares: "10", priceFloor: "2.94" }, code: totp.generate() });
    if (!r.ok) throw new Error(r.reason);
    await runJob(scope);
    await worker((db) => markCommandExecuted(db, { scope, commandId: r.commandId, status: "failed", reason: "order-result-pending", at: new Date() }));
    const data = await web((db) => readSellPage(db, scope));
    const list = renderToStaticMarkup(createElement(CommandList, { title: "提交过的主动卖出", commands: data.commands, contexts: data.contexts }));
    expect(list).toContain("执行失败：原因代码 order-result-pending。");
    expect(list).toContain("先在状态页核对订单、成交和持仓股数");
    expect(FORBID_CHECK["claim-not-sold"]({ texts: [list] })).toBeNull();

    const [p] = await sql<{ id: string }>("select id from sell_proposals where scope = $1 and command_id = $2", [scope, r.commandId]);
    const detail = await proposalHtml(scope, p!.id);
    expect(detail).toContain(">已失效<");
    expect(detail).toContain("说不清有没有下单");
    expect(FORBID_CHECK["claim-not-sold"]({ texts: [detail] })).toBeNull();
  });
});

describe("F4 凭证读不出后，更正提交没过动态码：只把链上核对过的那一笔称作原转账", () => {
  it("提示分别标出链上核对的原转账 A 和最近一次提交的 B（没进入链上核对）", async () => {
    const scope = "e2e-console-r5-proof";
    const id = await insertPayout(scope, "619.04", "mismatch", { mismatch: "unreadable" });
    const a = txHash();
    await sql(
      `insert into commands (scope, produced_by, kind, target, payload, submitted_at, verify_status, exec_status, verified_at, executed_at)
       values ($1, 'console.web', 'payout-proof', $2, $3::jsonb, now() - interval '1 hour', 'verified', 'done', now() - interval '1 hour', now() - interval '50 minutes')`,
      [scope, id, JSON.stringify({ payoutId: id, payoutVersion: "1", txHash: a })],
    );
    const b = txHash();
    const wrong = await submit(scope, { kind: "payout-proof", target: id, payload: { payoutId: id, txHash: b }, code: "000000" });
    if (!wrong.ok) throw new Error(wrong.reason);
    await runJob(scope);
    expect((await sql("select verify_status from commands where id = $1", [wrong.commandId]))[0]).toMatchObject({ verify_status: "failed" });
    const item = itemOf(await payoutsHtml(scope), "619.04");
    expect(item).toContain(`最近完成链上核对的凭证交易编号是 ${a}`);
    expect(item).toContain(`最近一次提交的交易编号 ${b}（动态码没有通过核验）没有进入链上核对，也要在区块浏览器核对这一笔`);
    expect(item).not.toContain(`原转账的交易编号是 ${b}`);
    expect(FORBID_CHECK["unchecked-tx"]({ texts: [item.replace(/<[^>]+>/g, "")], uncheckedTx: [b] })).toBeNull();
    expect(item).toContain("提交付款凭证");
  });
});
