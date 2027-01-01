import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { easternMinute } from "./time";

// PR #70 复审（审查对象 5a2ee42，docs/decisions/console.md C23）三条必修的页面回归，在 PGlite 上渲染真实页面：
// F1 付款指令历史不给补转指引；F2 待核验的卖出确认按实际期限显示；F3 待链上核对的交易编号不标成已核销。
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
const txHash = () => "0x" + (0xf7000 + ++n).toString(16).padStart(64, "0");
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

describe("F1 付款指令历史：失败的指令只让看当前付款单，补转指引只在可付款的卡片上", () => {
  it.each(["frozen", "void"])("%s 的单配一条执行失败的换址指令：历史里没有补转指引", async (status) => {
    const scope = `e2e-console-c23-history-${status}`;
    const old = await insertPayout(scope, "619.01", status);
    await insertCommand(scope, "payout-readdress", old, { payoutId: old, payoutVersion: "1", newAddress: "0x" + "d4".repeat(20) }, 10, "verified", "failed", "payout-changed");
    const html = await payoutsHtml(scope);
    const history = text(html.slice(html.indexOf("提交过的付款指令")));
    expect(history).toContain("执行失败：原因代码 payout-changed");
    expect(history).toContain("只看当前的付款单");
    expect(history).not.toContain("补转");
    expect(text(html)).not.toContain("补转");
  });

  it("可付款的卡片仍写明补转之前先确认原款没到账", async () => {
    const scope = "e2e-console-c23-history-payable";
    const id = await insertPayout(scope, "619.02", "pending");
    await proof(scope, id, txHash(), 10, "verified", "failed", "payout-mismatch");
    const html = await payoutsHtml(scope);
    expect(itemOf(html, "619.02")).toContain("只有确认此前每一笔可能付给这张单的转账都没有给这张单付到任何金额，才按当前付款单的金额补转");
    expect(text(html.slice(html.indexOf("提交过的付款指令")))).not.toContain("补转");
  });
});

describe("F2 待核验的卖出确认按实际期限显示", () => {
  const seed = async (scope: string, expiresInMinutes: number) => {
    const id = crypto.randomUUID();
    const proposalEnd = new Date(Date.now() + 86_400_000);
    await sql(
      `insert into sell_proposals (id, scope, produced_by, source, tier, shares, reason, reason_key, price_floor, valid_until, status)
       values ($1, $2, 'fixture', 'rules', 'scout-1', 32, 'R4', $3, 2.94, $4, 'open')`,
      [id, scope, `R4:${id}`, proposalEnd.toISOString()],
    );
    const expiry = new Date(Date.now() + expiresInMinutes * 60_000);
    await insertCommand(scope, "sell", id, { proposalId: id, expiresAt: expiry.toISOString() }, 10, "pending", "pending");
    return { html: await proposalHtml(scope, id), expiry, proposalEnd };
  };

  it("确认还有效：等待核验，有效期取确认和建议较早的", async () => {
    const { html, expiry } = await seed("e2e-console-c23-pending-live", 60);
    expect(html).toContain(">已提交，等待核验<");
    expect(text(html)).toContain(`到 ${easternMinute(expiry.toISOString())}（美东）`);
    expect(html).not.toContain("同意卖出</button>");
  });

  it("确认已过期：标明上一次确认已失效，按建议自己的有效期重新确认", async () => {
    const { html, proposalEnd } = await seed("e2e-console-c23-pending-lapsed", -1);
    expect(html).toContain(">上一次确认已失效<");
    expect(html).not.toContain("等待核验");
    expect(text(html)).toContain(`到 ${easternMinute(proposalEnd.toISOString())}（美东）`);
    expect(html).toContain("同意卖出</button>");
  });
});

describe("F3 交易编号按付款单状态标注", () => {
  it.each([
    ["awaiting_chain", null, "待链上核对的交易编号"],
    ["paid", null, "链上核销的交易编号"],
    ["mismatch", "short", "链上核销的交易编号"],
    ["overpaid", null, "链上核销的交易编号"],
    ["settled", null, "链上核销的交易编号"],
    ["void", null, "交易编号"],
  ])("%s %s 的单标为“%s”", async (status, mismatch, label) => {
    const scope = `e2e-console-c23-label-${(status as string).replace("_", "-")}`;
    const id = await insertPayout(scope, "619.03", status as string, mismatch);
    await sql("update payouts set tx_hash = $2 where id = $1", [id, txHash()]);
    const html = await payoutsHtml(scope);
    expect(html).toContain(`>${label}</dt>`);
    if (label !== "链上核销的交易编号") expect(html).not.toContain("链上核销的交易编号");
  });
});
