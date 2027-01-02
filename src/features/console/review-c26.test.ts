import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Queryable } from "@/lib/db/types";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";

// PR #70 第 4 轮独立审查（审查对象 119be8f，docs/decisions/console.md C26、C27）两条必修和同类情形的页面回归，在 PGlite 上渲染真实页面：
// F1 换过版本的可付款单要带出旧版本没核销的凭证、先核对旧地址；F2 已终止的卖出确认不再写成仍有效的期限。合成地址、合成交易编号。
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

const OLD_CHECK = "转账前先核对旧版本收款地址上的到账和退款";
const OWED = "确认仍然欠这笔钱才按下面操作";
const cardOf = (html: string, amount: string, group = "待付款单") => {
  const section = html.slice(html.indexOf(`>${group}<`), html.indexOf(">冻结或核对中（"));
  return text("<li" + (section.split("<li").find((x) => x.includes(`>${amount}<`)) ?? ""));
};
const version = (id: string, previous: string, kind = "redemption") => sql("update payouts set previous_id = $2, version = 2, kind = $3 where id = $1", [id, previous, kind]);

describe("F1 换过版本的可付款单：先核对旧版本", () => {
  it.each([
    ["动态码被拒", "failed", "skipped", "code-wrong"],
    ["链上核对过没核销", "verified", "done", null],
  ])("旧版本上有凭证（%s）：带出交易编号，核对提示在提现步骤之前", async (_name, verify, exec, reason) => {
    const scope = `e2e-console-c27-readdress-${exec}`;
    const old = await insertPayout(scope, "619.11", "void");
    const tx = txHash();
    await proof(scope, old, tx, 60, verify, exec, reason);
    await version(await insertPayout(scope, "619.12", "pending"), old);
    const card = cardOf(await payoutsHtml(scope), "619.12");
    expect(card).toContain(OLD_CHECK);
    expect(card).toContain(`旧版本上提交过、没有核销的凭证交易编号：${tx}`);
    expect(card).toContain(OWED);
    expect(card.indexOf(OLD_CHECK)).toBeLessThan(card.indexOf("提现白名单"));
  });

  it("旧版本没提交过凭证：同样先核对旧地址；新版本自己的凭证没通过时也保留", async () => {
    const scope = "e2e-console-c27-noproof";
    const old = await insertPayout(scope, "619.13", "void");
    const id = await insertPayout(scope, "619.14", "pending");
    await version(id, old);
    expect(cardOf(await payoutsHtml(scope), "619.14")).toContain(OLD_CHECK);
    await proof(scope, id, txHash(), 30, "failed", "skipped", "code-wrong");
    expect(cardOf(await payoutsHtml(scope), "619.14")).toContain(OLD_CHECK);
  });

  it("补付单换过版本：沿两层旧版本带出没核销的编号，已核销的那一笔不列", async () => {
    const scope = "e2e-console-c27-topup-chain";
    const short = await insertPayout(scope, "100.11", "mismatch", "short");
    const applied = txHash();
    await sql("update payouts set tx_hash = $2 where id = $1", [short, applied]);
    await proof(scope, short, applied, 90, "verified", "done");
    const rejected = txHash();
    await proof(scope, short, rejected, 80, "failed", "skipped", "code-wrong");
    const topup = await insertPayout(scope, "40.11", "void");
    await version(topup, short, "topup");
    await version(await insertPayout(scope, "40.12", "pending"), topup, "topup");
    const card = cardOf(await payoutsHtml(scope), "40.12");
    expect(card).toContain("这是补付单");
    expect(card).toContain(OLD_CHECK);
    expect(card).toContain(rejected);
    expect(card).not.toContain(applied);
  });

  it("没换过版本的单不带这条提示；冻结单说明换址后付款前要核对旧地址", async () => {
    const scope = "e2e-console-c27-plain";
    await insertPayout(scope, "619.15", "pending");
    await insertPayout(scope, "619.16", "frozen");
    const html = await payoutsHtml(scope);
    expect(cardOf(html, "619.15")).not.toContain(OLD_CHECK);
    expect(text(html)).toContain("付款前先核对冻结前地址的到账和退款");
  });
});

describe("F2 已终止的卖出确认不写成仍有效的期限", () => {
  const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const seed = async (scope: string, status: string, exec: string, commandMinutes = 300, reason: string | null = null) => {
    const id = crypto.randomUUID();
    await sql(
      `insert into sell_proposals (id, scope, produced_by, source, tier, shares, reason, reason_key, price_floor, valid_until, status)
       values ($1, $2, 'fixture', 'rules', 'scout-1', 32, 'R4', $3, 2.94, $4, $5)`,
      [id, scope, `R4:${id}`, later(600), status],
    );
    await insertCommand(scope, "sell", id, { proposalId: id, expiresAt: later(commandMinutes) }, 5, "verified", exec, reason);
    const html = await proposalHtml(scope, id);
    return text(html);
  };

  it.each([
    ["作废", "void", "pending", 300, null],
    ["确认到期", "confirmed", "pending", -1, null],
    ["已用", "used", "done", 300, null],
    ["执行失败", "void", "failed", 300, "blocked"],
  ] as const)("%s", async (_name, status, exec, minutes, reason) => {
    const page = await seed(`e2e-console-c27-${status}-${exec}`, status, exec, minutes, reason);
    expect(page).not.toContain("你提交的确认到");
    expect(page).not.toContain("同意后只对这一条建议有效");
    expect(page).toContain("原定期限");
    expect(page).toContain("不是仍然有效的卖出授权");
  });

  it("等待卖出：仍写确认期限", async () => {
    const page = await seed("e2e-console-c27-waiting", "confirmed", "pending");
    expect(page).toContain("你提交的确认到");
    expect(page).not.toContain("原定期限");
  });

  it("主动卖出的建议作废后，历史里不再显示等待卖出", async () => {
    const scope = "e2e-console-c27-manual";
    await insertCommand(scope, "manual-sell", "scout-1", { tier: "scout-1", shares: "32", expiresAt: later(300) }, 5, "verified", "pending");
    await sql(
      `insert into sell_proposals (scope, produced_by, source, tier, shares, reason, reason_key, price_floor, valid_until, status, command_id)
       select $1, 'fixture', 'manual', 'scout-1', 32, '主动卖出', 'manual:c27', 2.94, $2, 'void', id from commands where scope = $1`,
      [scope, later(600)],
    );
    pageScope = scope;
    const { default: SellPage } = await import("@/app/sell/page");
    const page = text(renderToStaticMarkup(await SellPage()));
    expect(page).toContain("执行结果：已失效（这条建议已作废，确认不再有效）");
    expect(page).not.toContain("等待卖出");
  });
});

// 第 5 次尝试第 5 轮审查 F1（docs/decisions/console.md C28）：新付款单的卡片上列出自己那一串旧版本的地址和链。
describe("C28 换过版本的付款单：卡片上配对旧地址和链", () => {
  const addr = (x: string) => "0x" + x.repeat(20);
  const place = (id: string, address: string, chain = 8453) => sql("update payouts set payout_address = $2, chain_id = $3 where id = $1", [id, address, chain]);
  const seedAt = async (scope: string, status: string, address: string, chain = 8453, amount = "500.00", mismatch: string | null = null) => {
    const id = await insertPayout(scope, amount, status, mismatch);
    await place(id, address, chain);
    return id;
  };
  /** 按新地址找待付款卡片，取付款步骤之前的部分。 */
  const beforeSteps = (html: string, address: string) => {
    const section = html.slice(html.indexOf(">待付款单<"), html.indexOf(">冻结或核对中（"));
    const card = text("<li" + (section.split("<li").find((x) => x.includes(`>${address}<`)) ?? ""));
    expect(card).toContain("提现白名单");
    return card.slice(0, card.indexOf("提现白名单"));
  };

  it("两组同额换址、旧单都没有凭证：各列各的；交换 previousId 后核对对象互换", async () => {
    const scope = "e2e-console-c28-pair";
    const [oldA, oldB, newA, newB] = [addr("a2"), addr("b2"), addr("d4"), addr("e5")];
    const a = await seedAt(scope, "void", oldA, 1);
    const b = await seedAt(scope, "void", oldB, 10);
    const na = await seedAt(scope, "pending", newA);
    const nb = await seedAt(scope, "pending", newB);
    await version(na, a);
    await version(nb, b);
    /** 每组是 [新地址, 应核对的旧地址, 旧链, 另一张单的旧地址]。 */
    const check = async (...rows: Array<[string, string, number, string]>) => {
      const html = await payoutsHtml(scope);
      for (const [mine, old, chain, other] of rows) {
        const head = beforeSteps(html, mine);
        expect(head).toContain(`链 ${chain}，地址 ${old}`);
        expect(head).not.toContain(other);
      }
    };
    await check([newA, oldA, 1, oldB], [newB, oldB, 10, oldA]);
    await version(na, b);
    await version(nb, a);
    await check([newA, oldB, 10, oldA], [newB, oldA, 1, oldB]);
  });

  it("连续换址：两个旧版本都列出", async () => {
    const scope = "e2e-console-c28-twice";
    const v1 = await seedAt(scope, "void", addr("a3"), 1);
    const v2 = await seedAt(scope, "void", addr("b3"), 10);
    await version(v2, v1);
    await version(await seedAt(scope, "pending", addr("d6")), v2);
    const head = beforeSteps(await payoutsHtml(scope), addr("d6"));
    expect(head).toContain(`链 1，地址 ${addr("a3")}`);
    expect(head).toContain(`链 10，地址 ${addr("b3")}`);
  });

  it("换过地址的补付单：列出原单和作废的补付单；首次待付单不列", async () => {
    const scope = "e2e-console-c28-topup";
    const short = await seedAt(scope, "mismatch", addr("a4"), 1, "100.00", "short");
    const old = await seedAt(scope, "void", addr("b4"), 10, "40.00");
    await version(old, short, "topup");
    await version(await seedAt(scope, "pending", addr("d7"), 8453, "40.00"), old, "topup");
    await seedAt(scope, "pending", addr("e8"));
    const html = await payoutsHtml(scope);
    const head = beforeSteps(html, addr("d7"));
    expect(head).toContain(`链 1，地址 ${addr("a4")}`);
    expect(head).toContain(`链 10，地址 ${addr("b4")}`);
    expect(beforeSteps(html, addr("e8"))).not.toContain("地址 0x");
  });
});

// 第 7 轮审查 F1（docs/decisions/console.md C30）：旧版本区只列对账信息；金额和付款步骤按当前单的状态给，部分到账不得按全额再付。
describe("C30 换过版本的付款单：付款步骤只由状态指南给", () => {
  const ZERO_ONLY = "只有确认此前每一笔可能付给这张单的转账都没有给这张单付到任何金额，才按当前付款单的金额补转";

  it.each([
    ["金额读不出", "mismatch", "unreadable", "verified", "done", null, "redemption"],
    ["地址不对", "mismatch", "wrong-address", "verified", "done", null, "redemption"],
    ["凭证提交失败", "pending", null, "verified", "failed", "receipt-unreadable", "redemption"],
    ["补付单金额读不出", "mismatch", "unreadable", "verified", "done", null, "topup"],
  ] as const)("%s", async (_name, status, mismatch, verify, exec, reason, kind) => {
    const scope = `e2e-console-c30-${mismatch ?? "retry"}-${kind}`;
    const old = await insertPayout(scope, "100.20", "void");
    const id = await insertPayout(scope, "100.21", status, mismatch);
    await version(id, old, kind);
    const tx = txHash();
    await proof(scope, id, tx, 30, verify, exec, reason);
    const card = cardOf(await payoutsHtml(scope), "100.21");
    expect(card).toContain("第 1 版（已作废）：链 8453，地址 0x");
    expect(card).toContain(tx);
    expect(card).toContain("就提交实际到账那一笔的交易编号");
    expect(card).toContain(ZERO_ONLY);
    // 全额付款的话只出现在零到账条件里，旧版本区和它前面不另给一条。
    expect(card).not.toContain("才按当前这张单付款");
    expect(card).not.toMatch(/(?<!应)付 100\.21 USDC/);
    expect(card).not.toContain("提现白名单");
  });
});
