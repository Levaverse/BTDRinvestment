import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { easternMinute } from "./time";

// PR #70 第 3 轮独立审查（审查对象 c06537b，docs/decisions/console.md C25）三条必修的页面回归，在 PGlite 上渲染真实页面：
// F1 有多笔到账或没厘清的款项先人工核对，补付单上先提示核对原单；F2 同一编号重交失败时两次状态都显示；F3 卖出确认期限只说一个。
// 合成地址、合成交易编号，只在单元测试里用。
type Row = Record<string, unknown>;
let tdb: TestDb;
beforeAll(async () => {
  tdb = await createTestDb("test");
}, 120_000);
afterAll(() => tdb.close());

const sql = <T extends Row = Row>(text: string, params: unknown[] = []) => tdb.as("test_migrator", async (q) => (await q.query<T>(text, params)).rows);
const web = <T,>(fn: (db: Queryable) => Promise<T>) => tdb.as("test_web", fn, { viewer: "owner" });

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
const txHash = () => "0x" + (0xf9000 + ++n).toString(16).padStart(64, "0");
const text = (html: string) => html.replace(/<[^>]+>/g, "");
const itemOf = (html: string, amount: string) => text("<li" + (html.split("<li").find((li) => li.includes(amount)) ?? ""));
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
const insertPayout = async (scope: string, amount: string, status: string, mismatch: string | null = null) =>
  (await sql<{ id: string }>(
    `insert into payouts (scope, produced_by, version, kind, redemption_id, payout_address, chain_id, usdc_contract, amount, status, mismatch_reason)
     values ($1, 'fixture', 1, 'redemption', gen_random_uuid(), $2, 8453, $3, $4, $5, $6) returning id`,
    [scope, "0x" + "c3".repeat(20), "0x" + "a1".repeat(20), amount, status, mismatch],
  ))[0]!.id;
const insertCommand = async (scope: string, kind: string, target: string, payload: Row, minutesAgo: number, verify: string, exec: string, reason: string | null = null) =>
  sql(
    `insert into commands (scope, produced_by, kind, target, payload, submitted_at, verify_status, exec_status, reason)
     values ($1, 'console.web', $2, $3, $4::jsonb, now() - make_interval(mins => $5), $6, $7, $8)`,
    [scope, kind, target, JSON.stringify(payload), minutesAgo, verify, exec, reason],
  );
const proof = (scope: string, payout: string, tx: string, minutesAgo: number, verify: string, exec: string, reason: string | null = null) =>
  insertCommand(scope, "payout-proof", payout, { payoutId: payout, payoutVersion: "1", txHash: tx }, minutesAgo, verify, exec, reason);

const SEVERAL = "到账不止一笔，或还有没厘清的款项：先逐笔人工核对清楚，暂停转账，也不要任选一笔提交后就照补付单付款";
const TOPUP_FIRST = "这是补付单。转账前先核对原单、已有的补付单和还没厘清的转账";

describe("F1 多笔到账与补付单：先人工核对", () => {
  const seed = async (scope: string) => {
    const short = await insertPayout(scope, "100.01", "mismatch", "short");
    await sql("update payouts set tx_hash = $2 where id = $1", [short, txHash()]);
    const topup = await insertPayout(scope, "40.01", "pending");
    await sql("update payouts set previous_id = $2, kind = 'topup' where id = $1", [topup, short]);
    return { short, topup };
  };
  const li = (html: string, amount: string) => text("<li" + (html.split("<li").find((x) => x.includes(`>${amount}<`)) ?? ""));

  it("没提交过凭证的补付单：提现步骤之前先要求核对原单的到账记录", async () => {
    const scope = "e2e-console-c25-topup";
    await seed(scope);
    const html = await payoutsHtml(scope);
    expect(li(html, "100.01")).toContain("先核对这张原单的到账记录");
    const topup = li(html, "40.01");
    expect(topup).toContain(TOPUP_FIRST);
    expect(topup).toContain("包括补付单生成之前就已到账的款");
    expect(topup).toContain("确认仍然欠这个差额才按下面操作");
    expect(topup.indexOf(TOPUP_FIRST)).toBeLessThan(topup.indexOf("提现白名单"));
  });

  // 第 6 轮审查 F1（C29）：原单与补付单同链同址时，禁令只针对旧单，付款步骤由当前单的状态指南给。
  it("原单与补付单同链同址：不禁止向该地址付款；原单对账在当前单的提现步骤之前", async () => {
    const scope = "e2e-console-c29-same-address";
    await seed(scope);
    const address = "0x" + "c3".repeat(20);
    const topup = li(await payoutsHtml(scope), "40.01");
    expect(topup).toContain(`（原单）：链 8453，地址 ${address}`);
    expect(topup).toContain("不要再按原单或旧版本付款");
    expect(topup).not.toMatch(/不要向(这些地址|它)(付款|转账)/);
    // C30：旧版本区只给对账信息，付款步骤只由状态指南给。
    expect(topup).not.toContain("才按当前这张单付款");
    expect(topup.indexOf(`链 8453，地址 ${address}`)).toBeLessThan(topup.indexOf("提现白名单"));
    expect(topup.indexOf("确认仍然欠这个差额才按下面操作")).toBeLessThan(topup.indexOf("提现白名单"));
  });

  it("从未提交过凭证的待付单：转过多笔的先核对", async () => {
    const scope = "e2e-console-c25-first";
    await insertPayout(scope, "100.03", "pending");
    expect(li(await payoutsHtml(scope), "100.03")).toContain("转过不止一笔的，先逐笔人工核对清楚，不要任选一笔提交后就照补付单付款");
  });

  it("补付单上次凭证没通过：同样先核对原单", async () => {
    const scope = "e2e-console-c25-topup-retry";
    const { topup } = await seed(scope);
    await proof(scope, topup, txHash(), 30, "failed", "skipped", "code-wrong");
    expect(li(await payoutsHtml(scope), "40.01")).toContain(TOPUP_FIRST);
  });

  it("非补付单金额不符：多笔到账先核对；只有一笔实到仍引导提交这一笔；不带补付单提示", async () => {
    const scope = "e2e-console-c25-several";
    await insertPayout(scope, "100.02", "mismatch", "unreadable");
    const item = li(await payoutsHtml(scope), "100.02");
    expect(item).toContain(SEVERAL);
    expect(item).toContain("只有一笔实到、其余都已核清的");
    expect(item).not.toContain("这是补付单");
  });
});

describe("F2 同一交易编号重交失败：两次状态都显示", () => {
  it.each([
    ["skipped", "failed", "code-wrong", "之后用同一个交易编号又提交过一次（动态码没有通过核验），这一次没有进入链上核对"],
    ["failed", "verified", "payout-mismatch", "之后用同一个交易编号又提交过一次，执行失败（payout-mismatch），无法确认这一次是否查过链"],
  ])("重交后 %s", async (exec, verify, reason, line) => {
    const scope = `e2e-console-c25-same-${exec}`;
    const id = await insertPayout(scope, "619.01", "mismatch", "unreadable");
    const tx = txHash();
    await proof(scope, id, tx, 60, "verified", "done");
    await proof(scope, id, tx, 30, verify, exec, reason);
    const item = itemOf(await payoutsHtml(scope), "619.01");
    expect(item).toContain(`最近完成链上核对的凭证交易编号是 ${tx}`);
    expect(item).toContain(line);
  });

  it("只提交过一次：只有一条状态", async () => {
    const scope = "e2e-console-c25-once";
    const id = await insertPayout(scope, "619.02", "mismatch", "unreadable");
    await proof(scope, id, txHash(), 60, "verified", "done");
    const item = itemOf(await payoutsHtml(scope), "619.02");
    expect(item).not.toContain("又提交过一次");
    expect(item).not.toContain("最近一次提交的交易编号");
  });
});

describe("F3 卖出确认期限只说一个", () => {
  const seed = async (scope: string, proposalMinutes: number, commandMinutes: number | null) => {
    const id = crypto.randomUUID();
    const proposalEnd = new Date(Date.now() + proposalMinutes * 60_000).toISOString();
    await sql(
      `insert into sell_proposals (id, scope, produced_by, source, tier, shares, reason, reason_key, price_floor, valid_until, status)
       values ($1, $2, 'fixture', 'rules', 'scout-1', 32, 'R4', $3, 2.94, $4, 'open')`,
      [id, scope, `R4:${id}`, proposalEnd],
    );
    const commandEnd = commandMinutes === null ? null : new Date(Date.now() + commandMinutes * 60_000).toISOString();
    if (commandEnd) await insertCommand(scope, "sell", id, { proposalId: id, expiresAt: commandEnd }, 5, "pending", "pending");
    return { html: text(await proposalHtml(scope, id)), proposalEnd, commandEnd };
  };

  it.each([
    ["建议先到期", 30, 600],
    ["确认先到期", 600, 30],
  ])("%s：说明与有效期用同一个时刻", async (_name, p, c) => {
    const { html, proposalEnd, commandEnd } = await seed(`e2e-console-c25-term-${p}`, p, c);
    const end = easternMinute(p < c ? proposalEnd : commandEnd!);
    expect(html).toContain(`到 ${end}（美东）`);
    expect(html).toContain(`你提交的确认到 ${end}（美东）为止：以建议和确认两者中较早的期限为准，建议先到期时确认同时失效`);
    expect(html).not.toContain("确认到提交之后的下一个常规时段结束为止");
  });

  it("还没提交确认：标明显示的是建议有效期", async () => {
    const { html } = await seed("e2e-console-c25-term-open", 600, null);
    expect(html).toContain("上面显示的是建议有效期");
    expect(html).toContain("建议先到期时确认同时失效");
    expect(html).not.toContain("确认到提交之后的下一个常规时段结束为止");
  });
});
