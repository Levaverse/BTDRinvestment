import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { FORBID_CHECK } from "./status-guide";

// PR #70 审查 r6（docs/decisions/console.md C22）的三条必修各一条页面回归，在 PGlite 上渲染真实页面：
// F1 一张付款单的凭证历史不被别的单的新指令挤掉；F2 执行前就被拒的凭证不算链上核对过；F3 较新的失败确认不盖过还在途的有效确认。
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
const txHash = () => "0x" + (0xf6000 + ++n).toString(16).padStart(64, "0");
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

describe("F1 付款单的凭证历史逐单取全，不被别的单的 30 条新指令挤掉", () => {
  it("待付单上次凭证没通过，之后别的单又提交了 30 条以上：仍提示别重复转账，不回到首次提现指引", async () => {
    const scope = "e2e-console-r6-history";
    const first = await insertPayout(scope, "619.01", "pending");
    const tx = txHash();
    await proof(scope, first, tx, 120, "failed", "skipped", "code-wrong");
    const other = await insertPayout(scope, "120.01", "pending");
    for (let i = 0; i < 31; i++) await proof(scope, other, txHash(), 60 - i, "failed", "skipped", "code-wrong");
    const item = itemOf(await payoutsHtml(scope), "619.01");
    expect(item).toContain("上次凭证没有通过");
    expect(item).toContain(tx);
    expect(item).not.toContain("提现白名单");
  });
});

describe("F2 只有链上核对完（执行结果 done）的凭证才称作原转账", () => {
  it("更新的凭证已核验、执行前被拒：仍以查过链的旧编号为原转账，新编号提示先核对", async () => {
    const scope = "e2e-console-r6-checked";
    const id = await insertPayout(scope, "619.02", "mismatch", "unreadable");
    const a = txHash();
    const b = txHash();
    await proof(scope, id, a, 60, "verified", "done");
    await proof(scope, id, b, 30, "verified", "failed", "payout-mismatch");
    const item = itemOf(await payoutsHtml(scope), "619.02");
    expect(item).toContain(`最近完成链上核对的凭证交易编号是 ${a}`);
    expect(item).toContain(`最近一次提交的交易编号 ${b} 执行失败`);
    expect(item).toContain("没有记录能确认它经过链上核对");
    expect(FORBID_CHECK["unchecked-tx"]({ texts: [item], uncheckedTx: [b] })).toBeNull();
  });

  it("没有任何核对完的凭证：不把失败那一笔称作原转账，提示先核对", async () => {
    const scope = "e2e-console-r6-unproven";
    const id = await insertPayout(scope, "619.03", "mismatch", "unreadable");
    const b = txHash();
    await proof(scope, id, b, 30, "verified", "failed", "payout-mismatch");
    const item = itemOf(await payoutsHtml(scope), "619.03");
    expect(item).toContain("没有记录能确认链上核对的是哪一个交易编号");
    expect(item).toContain("在区块浏览器核对");
    expect(FORBID_CHECK["unchecked-tx"]({ texts: [item], uncheckedTx: [b] })).toBeNull();
  });
});

describe("F3 较新的失败确认不盖过还在途的有效确认", () => {
  const seed = async (scope: string, liveVerify: "verified" | "pending") => {
    const id = crypto.randomUUID();
    await sql(
      `insert into sell_proposals (id, scope, produced_by, source, tier, shares, reason, reason_key, price_floor, valid_until, status)
       values ($1, $2, 'fixture', 'rules', 'scout-1', 32, 'R4', $3, 2.94, now() + interval '1 day', 'open')`,
      [id, scope, `R4:${id}`],
    );
    const payload = { proposalId: id, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    await insertCommand(scope, "sell", id, payload, 10, liveVerify, "pending");
    await insertCommand(scope, "sell", id, payload, 5, "failed", "skipped", "code-wrong");
    return id;
  };

  it.each([
    ["verified", "已核验"],
    ["pending", "已提交，等待核验"],
  ] as const)("较早的确认仍在途（%s）：按它显示，不给确认按钮；较新的失败留在记录里", async (verify, label) => {
    const scope = `e2e-console-r6-live-${verify}`;
    const html = await proposalHtml(scope, await seed(scope, verify));
    expect(html).toContain(`>${label}<`);
    expect(html).not.toContain("不会卖出");
    expect(html).not.toContain("同意卖出</button>");
    expect(html).toContain("这条建议上的其他确认");
    expect(html).toContain("动态码没有通过核验");
  });
});
