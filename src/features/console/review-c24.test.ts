import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// PR #70 复审（审查对象 744316e，docs/decisions/console.md C24）两条必修的页面回归，在 PGlite 上渲染真实页面：
// F1 核对过的凭证和最近提交的凭证分开写，不推断哪一笔属于这张单；F2 部分到账先提交实际到账的编号，只有确认零到账才提示按原额补转。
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
const txHash = () => "0x" + (0xf8000 + ++n).toString(16).padStart(64, "0");
const text = (html: string) => html.replace(/<[^>]+>/g, "");
const itemOf = (html: string, amount: string) => text("<li" + (html.split("<li").find((li) => li.includes(amount)) ?? ""));
const payoutsHtml = async (scope: string) => {
  pageScope = scope;
  const { default: PayoutsPage } = await import("@/app/payouts/page");
  return renderToStaticMarkup(await PayoutsPage());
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

const PARTIAL = "查到付给这张单的转账（包括只到账一部分的），就提交实际到账那一笔的交易编号";
const ZERO_ONLY = "只有确认此前每一笔可能付给这张单的转账都没有给这张单付到任何金额，才按当前付款单的金额补转";
const zeroArrivalOnly = (s: string) => {
  expect(s).toContain(PARTIAL);
  expect(s).toContain("少付的等后台按实到金额核销、生成补付单，再按补付单付差额");
  expect(s).toContain(ZERO_ONLY);
  expect(s).not.toContain("没有按付款单到账");
};

describe("F1 核对过的凭证和最近提交的凭证分开写，不推断归属", () => {
  it("地址不对：A 只标为已核对的凭证；动态码被拒的 B 提示还要查链", async () => {
    const scope = "e2e-console-c24-owner";
    const id = await insertPayout(scope, "619.01", "mismatch", "wrong-address");
    const a = txHash();
    const b = txHash();
    await proof(scope, id, a, 60, "verified", "done");
    await proof(scope, id, b, 30, "failed", "skipped", "code-wrong");
    const item = itemOf(await payoutsHtml(scope), "619.01");
    expect(item).toContain(`最近完成链上核对的凭证交易编号是 ${a}`);
    expect(item).toContain(`最近一次提交的交易编号 ${b}（动态码没有通过核验）没有进入链上核对，也要在区块浏览器核对这一笔`);
    expect(item).not.toContain("原转账");
    expect(item).not.toContain("不是原");
  });
});

describe("F2 部分到账先提交凭证，只有确认零到账才按原额补转", () => {
  it.each([
    ["读不出", "mismatch", "unreadable"],
    ["地址不对", "mismatch", "wrong-address"],
    ["上次凭证没通过", "pending", null],
  ] as const)("应付 100、原交易可能到账 60（%s）", async (_name, status, mismatch) => {
    const scope = `e2e-console-c24-partial-${mismatch ?? "retry"}`;
    const id = await insertPayout(scope, "100.01", status, mismatch);
    await proof(scope, id, txHash(), 30, "verified", status === "pending" ? "failed" : "done", status === "pending" ? "receipt-unreadable" : null);
    zeroArrivalOnly(itemOf(await payoutsHtml(scope), "100.01"));
  });

  it("核销 60 之后：原单不再付，40 的补付单才给表单", async () => {
    const scope = "e2e-console-c24-topup";
    const short = await insertPayout(scope, "100.02", "mismatch", "short");
    await sql("update payouts set tx_hash = $2 where id = $1", [short, txHash()]);
    const topup = await insertPayout(scope, "40.02", "pending");
    await sql("update payouts set previous_id = $2, kind = 'topup' where id = $1", [topup, short]);
    const html = await payoutsHtml(scope);
    const li = (amount: string) => html.split("<li").find((x) => x.includes(`>${amount}<`)) ?? "";
    expect(li("100.02")).toContain("这张不要再转");
    expect(li("100.02")).not.toContain("提交付款凭证</button>");
    expect(li("40.02")).toContain("提交付款凭证</button>");
    expect(li("40.02")).toContain("提现白名单");
  });
});
