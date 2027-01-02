import { describe, expect, it } from "vitest";
import type { Payout } from "@/lib/contracts/payout";
import {
  COMMAND_GUIDE, FORBID_CHECK, PAYOUT_GUIDE, RESULT_GUIDE, SELL_GUIDE, commandGuide, payoutGuide, sellGuide, uncheckedTx, violations,
  type CommandContext, type CommandRecord, type CommandState, type Forbid, type PayoutAction, type PayoutContext, type PayoutGroup, type PayoutState,
  type SellAction, type SellFacts, type SellState,
} from "./status-guide";

// 状态 → 显示与引导表（status-guide.ts，审查 r5 按类别，docs/decisions/console.md C21）整张写成测试：
// 每一种状态都有一份夹具（Record 少一种就编译不过），逐个断言显示的状态文字、允许的操作、必须说到的引导，和表里声明的禁止引导都没出现；
// 另有跨状态的不变式（转账步骤只出现在可付款的单上、冻结单不标收款地址、原因不明不断言卖没卖出等）。合成编号、合成交易编号。

const NOW = new Date("2027-01-04T16:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${(++seq).toString(16).padStart(12, "0")}`;
const TX_A = "0x" + "a5".repeat(32);
const TX_B = "0x" + "b6".repeat(32);
const cmd = (over: Partial<CommandRecord>): CommandRecord => ({
  scope: "e2e-console-guide", id: uuid(), kind: "sell", target: null, payload: {}, submittedAt: at(-30), verifyStatus: "verified", execStatus: "pending", verifiedAt: at(-29), reason: null, ...over,
});

// ---------- 付款单 ----------
const PID = "00000000-0000-4000-8000-0000000000ff";
const payout = (over: Partial<Payout>) => ({ id: PID, status: "pending" as Payout["status"], mismatchReason: null as Payout["mismatchReason"], txHash: null as string | null, voidReason: null as string | null, ...over });
const proof = (tx: string, over: Partial<CommandRecord>) => cmd({ kind: "payout-proof", target: PID, payload: { payoutId: PID, txHash: tx }, ...over });
const ctx = (over: Partial<PayoutContext> = {}): PayoutContext => ({ replaced: false, commands: [], inFlight: [], ...over });

type PayoutCase = { payout: ReturnType<typeof payout>; ctx: PayoutContext; label: string; detail?: string; group: PayoutGroup; actions: PayoutAction[]; says: string[] };
const PAYOUT_CASES: Record<PayoutState, PayoutCase> = {
  payable: { payout: payout({}), ctx: ctx(), label: "待付", group: "pay", actions: ["mark-paid"], says: ["提现白名单", "已经转出的不要再转"] },
  "payable-retry": {
    payout: payout({}), ctx: ctx({ commands: [proof(TX_A, { verifyStatus: "failed", execStatus: "skipped" })] }),
    label: "待付", detail: "上次凭证没有通过", group: "pay", actions: ["mark-paid"], says: ["上次提交的付款凭证没有通过：动态码没有通过核验", "已经转出的不要再转", `上次提交的交易编号是 ${TX_A}（没有进入链上核对）`],
  },
  "proof-checking": {
    payout: payout({}), ctx: ctx({ commands: [proof(TX_A, { verifyStatus: "pending" })], inFlight: [{ kind: "payout-proof", target: PID }] }),
    label: "等待链上核对", group: "hold", actions: [], says: ["不要再转"],
  },
  "awaiting-chain": { payout: payout({ status: "awaiting_chain" }), ctx: ctx(), label: "等待链上核对", group: "hold", actions: [], says: ["不要再转"] },
  frozen: { payout: payout({ status: "frozen" }), ctx: ctx(), label: "冻结", group: "hold", actions: ["readdress"], says: ["停止付款", "原来就认识的渠道", "新版本"] },
  "frozen-readdressing": {
    payout: payout({ status: "frozen" }), ctx: ctx({ inFlight: [{ kind: "payout-readdress", target: PID }] }), label: "冻结", detail: "新收款地址已提交", group: "hold", actions: [], says: ["不要付款"],
  },
  unreadable: {
    payout: payout({ status: "mismatch", mismatchReason: "unreadable" }), ctx: ctx({ commands: [proof(TX_A, { execStatus: "done" })] }),
    label: "金额不符", detail: "金额或时间读不出", group: "pay", actions: ["mark-paid"], says: ["不要急着再转", `最近完成链上核对的凭证交易编号是 ${TX_A}`, "用同一个交易编号重新提交付款凭证"],
  },
  mismatch: {
    payout: payout({ status: "mismatch", mismatchReason: "wrong-address" }), ctx: ctx({ commands: [proof(TX_A, { execStatus: "done" })] }),
    label: "金额不符", detail: "收款地址不对", group: "pay", actions: ["mark-paid"], says: ["逐笔核对可能付给这张单的转账", "改填付这张单的那一笔", "包括只到账一部分的"],
  },
  short: { payout: payout({ status: "mismatch", mismatchReason: "short", txHash: TX_A }), ctx: ctx(), label: "金额不符", detail: "少付，已按差额生成补付单", group: "history", actions: [], says: ["补付单", "这张不要再转"] },
  superseded: { payout: payout({ status: "mismatch", mismatchReason: "wrong-chain" }), ctx: ctx({ replaced: true }), label: "已被新版本取代", group: "history", actions: [], says: ["新版本"] },
  overpaid: { payout: payout({ status: "overpaid", txHash: TX_A }), ctx: ctx(), label: "多付", group: "history", actions: ["settle"], says: ["退回", "人工结清"] },
  "overpaid-settling": { payout: payout({ status: "overpaid", txHash: TX_A }), ctx: ctx({ inFlight: [{ kind: "settle-manually", target: PID }] }), label: "多付", detail: "人工结清已提交", group: "history", actions: [], says: ["等核验"] },
  paid: { payout: payout({ status: "paid", txHash: TX_A }), ctx: ctx(), label: "已付", group: "history", actions: [], says: [] },
  settled: { payout: payout({ status: "settled", txHash: TX_A }), ctx: ctx(), label: "已人工结清", group: "history", actions: [], says: [] },
  void: { payout: payout({ status: "void", voidReason: "换了收款地址" }), ctx: ctx(), label: "已作废", detail: "换了收款地址", group: "history", actions: [], says: ["不要按这一版付款"] },
};

const payoutTexts = (g: ReturnType<typeof payoutGuide>) => [g.label, g.detail ?? "", g.next ?? ""];

describe("付款单：逐个状态", () => {
  for (const [state, c] of Object.entries(PAYOUT_CASES) as [PayoutState, PayoutCase][]) {
    it(state, () => {
      const g = payoutGuide(c.payout, c.ctx);
      expect(g.state).toBe(state);
      expect(g.label).toBe(c.label);
      if (c.detail) expect(g.detail).toBe(c.detail);
      expect(g.group).toBe(c.group);
      expect([...g.actions]).toEqual(c.actions);
      for (const s of c.says) expect(g.next ?? "", s).toContain(s);
      const rendered = { texts: payoutTexts(g), addressLabel: g.addressLabel, uncheckedTx: uncheckedTx(g.facts, c.ctx.commands) };
      expect(violations(g.forbid, rendered)).toEqual([]);
    });
  }

  it("不变式：转账步骤只出现在可付款的单上；能提交付款凭证的单只在待付款单一栏；不能付款的单不把地址标为收款地址", () => {
    for (const [state, c] of Object.entries(PAYOUT_CASES) as [PayoutState, PayoutCase][]) {
      const g = payoutGuide(c.payout, c.ctx);
      if (state !== "payable") expect(FORBID_CHECK["pay-steps"]({ texts: [g.next ?? ""] }) ?? "", state).not.toMatch(/提现白名单|提现转账/);
      if (g.group !== "pay") expect(g.actions, state).not.toContain("mark-paid");
      if (g.group === "hold") expect(g.forbid, state).toContain("pay-steps");
      if (["frozen", "frozen-readdressing", "superseded", "void"].includes(state)) expect(g.addressLabel, state).not.toBe("收款地址");
    }
    expect(Object.keys(PAYOUT_GUIDE).sort()).toEqual(Object.keys(PAYOUT_CASES).sort());
  });
});

// ---------- 卖出建议 ----------
const proposal = (over: Partial<SellFacts["proposal"]> = {}): SellFacts["proposal"] => ({ status: "open", source: "rules", validUntil: at(20 * 60), shares: "32", ...over });
const facts = (over: Partial<SellFacts> = {}): SellFacts => ({ proposal: proposal(), command: null, commandExpiry: null, order: null, pendingAnswer: null, ...over });
const verified = (over: Partial<CommandRecord> = {}) => cmd({ kind: "sell", verifyStatus: "verified", execStatus: "pending", ...over });

type SellCase = { facts: SellFacts; label: string; detail?: string; result?: string; actions: SellAction[]; says?: string[] };
const confirmed = proposal({ status: "confirmed" });
const SELL_CASES: Record<SellState, SellCase> = {
  open: { facts: facts(), label: "待确认", actions: ["approve", "later", "reject"] },
  later: { facts: facts({ proposal: proposal({ status: "later" }) }), label: "稍后再提醒", actions: ["approve", "later", "reject"] },
  "answer-submitted": { facts: facts({ pendingAnswer: "later" }), label: "已提交「稍后」", actions: ["approve"] },
  "confirm-submitted": { facts: facts({ command: verified({ verifyStatus: "pending" }), commandExpiry: new Date(at(60)) }), label: "已提交，等待核验", actions: [] },
  "confirm-rejected": { facts: facts({ command: verified({ verifyStatus: "expired", execStatus: "skipped" }) }), label: "动态码在提交时已过期，没有通过核验", actions: ["approve", "later", "reject"] },
  "confirm-failed": { facts: facts({ command: verified({ execStatus: "failed", reason: "confirmation-mismatch" }), commandExpiry: new Date(at(60)) }), label: "执行失败", actions: ["approve", "later", "reject"] },
  "confirm-lapsed": { facts: facts({ command: verified(), commandExpiry: new Date(at(-1)) }), label: "上一次确认已失效", actions: ["approve", "later", "reject"] },
  "awaiting-sell": { facts: facts({ proposal: confirmed, command: verified(), commandExpiry: new Date(at(60)) }), label: "已核验", detail: "等待卖出", actions: [] },
  lapsed: { facts: facts({ proposal: proposal({ status: "confirmed", validUntil: at(-5) }), command: verified(), commandExpiry: new Date(at(60)) }), label: "已失效", actions: [], says: [] },
  ordered: { facts: facts({ proposal: proposal({ status: "used" }), command: verified({ execStatus: "done" }), order: { status: "accepted", quantity: "32", filled: "0" } }), label: "已失效", result: "执行结果：已交给交易下单（订单已受理）", actions: [] },
  "order-unknown": { facts: facts({ proposal: proposal({ status: "used" }), command: verified({ execStatus: "done" }), order: { status: "unknown", quantity: "32", filled: "0" } }), label: "已失效", result: "订单状态不明", actions: [] },
  filled: { facts: facts({ proposal: proposal({ status: "used" }), command: verified({ execStatus: "done" }), order: { status: "filled", quantity: "32", filled: "32" } }), label: "已失效", result: "执行结果：全部成交（32 股）", actions: [] },
  partial: { facts: facts({ proposal: proposal({ status: "used" }), command: verified({ execStatus: "done" }), order: { status: "partial_canceled", quantity: "32", filled: "20" } }), label: "已失效", result: "部分成交（成交 20 股，剩余 12 股已撤单）", actions: [] },
  "zero-fill": { facts: facts({ proposal: proposal({ status: "used" }), command: verified({ execStatus: "done" }), order: { status: "expired", quantity: "32", filled: "0" } }), label: "已失效", result: "零成交，没有卖出（订单过期）", actions: [] },
  "failed-known": { facts: facts({ proposal: confirmed, command: verified({ execStatus: "failed", reason: "blocked" }), commandExpiry: new Date(at(60)) }), label: "已失效", result: "执行失败：当时全部交易已暂停", actions: [] },
  "failed-unknown": { facts: facts({ proposal: confirmed, command: verified({ execStatus: "failed", reason: "market-closed" }), commandExpiry: new Date(at(60)) }), label: "已失效", result: "先在状态页核对订单、成交和持仓股数", actions: [] },
  invalid: { facts: facts({ proposal: proposal({ status: "used" }) }), label: "已失效", actions: [] },
};

const sellTexts = (g: ReturnType<typeof sellGuide>) => [g.label, g.detail ?? "", g.result?.text ?? "", g.next ?? ""];

describe("卖出建议：逐个状态", () => {
  for (const [state, c] of Object.entries(SELL_CASES) as [SellState, SellCase][]) {
    it(state, () => {
      const g = sellGuide(c.facts, NOW);
      expect(g.state).toBe(state);
      expect(g.label).toBe(c.label);
      if (c.detail) expect(g.detail).toBe(c.detail);
      if (c.result) expect(g.result?.text ?? "").toContain(c.result);
      expect([...g.actions]).toEqual(c.actions);
      for (const s of c.says ?? []) expect(sellTexts(g).join(""), s).toContain(s);
      expect(violations(g.forbid, { texts: sellTexts(g) })).toEqual([]);
    });
  }

  it("不变式：一种状态只有一个状态文字；已失效的不出现等待卖出；原因不明、未到终态的不断言卖没卖出；能操作的只有还开着的建议", () => {
    for (const [state, c] of Object.entries(SELL_CASES) as [SellState, SellCase][]) {
      const g = sellGuide(c.facts, NOW);
      const all = sellTexts(g).join("");
      if (g.label === "已失效") expect(all, state).not.toContain("等待卖出");
      if (["ordered", "order-unknown", "failed-unknown", "awaiting-sell", "confirm-submitted", "invalid"].includes(state)) {
        expect(FORBID_CHECK["claim-not-sold"]({ texts: sellTexts(g) }), state).toBeNull();
        expect(FORBID_CHECK["claim-sold"]({ texts: sellTexts(g) }), state).toBeNull();
      }
      if (g.actions.length > 0) expect(["open", "later"], state).toContain(c.facts.proposal.status);
    }
    expect(Object.keys(SELL_GUIDE).sort()).toEqual(Object.keys(SELL_CASES).sort());
  });

  it("有效期取建议和确认两者较早的；确认已失效而建议还开着时取建议自己的", () => {
    expect(sellGuide(SELL_CASES["awaiting-sell"].facts, NOW).validUntil).toBe(at(60));
    expect(sellGuide(SELL_CASES.lapsed.facts, NOW).validUntil).toBe(at(-5));
    expect(sellGuide(SELL_CASES["confirm-lapsed"].facts, NOW).validUntil).toBe(at(20 * 60));
  });
});

// ---------- 指令历史 ----------
type CommandCase = { command: CommandRecord; ctx: CommandContext | null; verify: string; exec: string | null };
const manual = (over: Partial<CommandRecord>) => cmd({ kind: "manual-sell", ...over });
const live: CommandContext = { expired: false, order: null, shares: "10" };
const COMMAND_CASES: Record<CommandState, CommandCase> = {
  "verify-pending": { command: manual({ verifyStatus: "pending" }), ctx: live, verify: "已提交，等待核验", exec: null },
  "verify-failed": { command: manual({ verifyStatus: "failed", execStatus: "skipped", reason: "code-wrong" }), ctx: live, verify: "动态码没有通过核验", exec: null },
  "exec-pending": { command: manual({}), ctx: live, verify: "已核验", exec: "执行结果：等待卖出" },
  "exec-void": { command: manual({}), ctx: { ...live, voided: true }, verify: "已核验", exec: "执行结果：已失效（这条建议已作废" },
  "exec-lapsed": { command: manual({}), ctx: { ...live, expired: true }, verify: "已核验", exec: "执行结果：已失效" },
  "exec-done": { command: manual({ execStatus: "done" }), ctx: { ...live, order: { status: "filled", quantity: "10", filled: "10" } }, verify: "已核验", exec: "执行结果：全部成交（10 股）" },
  "exec-failed-known": { command: manual({ execStatus: "failed", reason: "exceeds-position" }), ctx: live, verify: "已核验", exec: "执行失败：这一档的持仓变了" },
  "exec-failed-unknown": { command: manual({ execStatus: "failed", reason: "market-closed" }), ctx: live, verify: "已核验", exec: "执行失败：原因代码 market-closed。说不清有没有下单" },
  "exec-skipped": { command: cmd({ kind: "pause", execStatus: "skipped", reason: "already-handled" }), ctx: null, verify: "已核验", exec: "执行结果：没有执行（already-handled）" },
};

describe("指令历史：逐个状态", () => {
  for (const [state, c] of Object.entries(COMMAND_CASES) as [CommandState, CommandCase][]) {
    it(state, () => {
      const g = commandGuide(c.command, c.ctx);
      expect(g.state).toBe(state);
      expect(g.verify.text).toBe(c.verify);
      if (c.exec === null) expect(g.exec).toBeNull();
      else expect(g.exec?.text ?? "").toContain(c.exec);
      expect(violations(g.forbid, { texts: [g.verify.text, g.exec?.text ?? ""] })).toEqual([]);
    });
  }

  it("卖出指令已执行：按订单结果分成已交给交易、不明、全部成交、部分成交、零成交；付款凭证已执行只说链上核对已处理", () => {
    const done = manual({ execStatus: "done" });
    const line = (order: CommandContext["order"]) => commandGuide(done, { ...live, order }).exec?.text ?? "";
    expect(line(null)).toContain("已交给交易下单");
    expect(line({ status: "unknown", quantity: "10", filled: "0" })).toContain("订单状态不明");
    expect(line({ status: "partial_canceled", quantity: "10", filled: "4" })).toContain("剩余 6 股已撤单");
    expect(line({ status: "canceled", quantity: "10", filled: "0" })).toContain("零成交，没有卖出");
    // 部分成交后撤单、成交记录还没入账：不断言。
    expect(line({ status: "partial_canceled", quantity: "10", filled: "0" })).toContain("已交给交易下单");
    expect(commandGuide(cmd({ kind: "payout-proof", execStatus: "done" })).exec?.text).toContain("链上核对已处理");
    expect(Object.keys(COMMAND_GUIDE).sort()).toEqual(Object.keys(COMMAND_CASES).sort());
    expect(Object.keys(RESULT_GUIDE).sort()).toEqual(["failed-known", "failed-unknown", "filled", "order-unknown", "ordered", "partial", "zero-fill"]);
  });

  it("付款指令执行失败、原因认不出：先核对原转账，补转只在确认原款没到账之后", () => {
    const g = commandGuide(cmd({ kind: "payout-proof", execStatus: "failed", reason: "receipt-unreadable" }));
    expect(g.exec?.text).toContain("不要直接再转：先核对原转账是否已经到账");
    expect(FORBID_CHECK["blind-retransfer"]({ texts: [g.exec?.text ?? ""] })).toBeNull();
  });
});

describe("禁止引导的检查本身", () => {
  const bad: Record<Forbid, { hit: string; miss: string; addressLabel?: string; uncheckedTx?: string[] }> = {
    "pay-steps": { hit: "先在币安把收款地址加进提现白名单，按付款单提现转账", miss: "不要向冻结前的地址转账，也不要提交付款凭证" },
    "payee-address": { hit: "", miss: "", addressLabel: "收款地址" },
    "blind-retransfer": { hit: "只有确认原款没有按付款单到账，才按付款单补转", miss: "只有确认此前每一笔可能付给这张单的转账都没有给这张单付到任何金额，才按当前付款单的金额补转" },
    resubmit: { hit: "需要卖出再重新提交", miss: "核验前不要重复提交；再决定要不要重新提交" },
    "claim-not-sold": { hit: "原因代码 x。没有卖出。", miss: "说不清有没有下单" },
    "claim-sold": { hit: "已卖出 32 股", miss: "已交给交易下单" },
    "waiting-sell": { hit: "执行结果：等待卖出", miss: "已失效" },
    "unchecked-tx": { hit: `原转账的交易编号是 ${TX_B}。`, miss: `最近一次提交的交易编号 ${TX_B}没有进入链上核对，也要在区块浏览器核对这一笔。`, uncheckedTx: [TX_B] },
  };
  for (const [f, c] of Object.entries(bad) as [Forbid, (typeof bad)[Forbid]][]) {
    it(f, () => {
      if (f === "payee-address") {
        expect(FORBID_CHECK[f]({ texts: [], addressLabel: "收款地址" })).not.toBeNull();
        expect(FORBID_CHECK[f]({ texts: [], addressLabel: "冻结前的收款地址（已停用，不要向它转账）" })).toBeNull();
        return;
      }
      expect(FORBID_CHECK[f]({ texts: [c.hit], uncheckedTx: c.uncheckedTx })).not.toBeNull();
      expect(FORBID_CHECK[f]({ texts: [c.miss], uncheckedTx: c.uncheckedTx })).toBeNull();
    });
  }
});
