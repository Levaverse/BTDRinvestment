import Decimal from "decimal.js";
import type { Command } from "@/lib/contracts/command";
import type { OrderIntent } from "@/lib/contracts/order";
import type { Payout } from "@/lib/contracts/payout";
import type { SellProposal } from "@/lib/contracts/sell-proposal";
import { text } from "@/lib/ui/labels";
import { easternMinute } from "./time";
import { acceptsProof, isInFlight } from "./tx-use";

// 状态 → 显示与引导（审查 r5 按类别，docs/decisions/console.md C21）。付款单页、卖出详情页、卖出页和各页的指令历史上，
// 凡是"这是什么状态、现在能做什么、下一步怎么做、绝不能怎么引导"，都只从这一个文件的三张表取：
//   PAYOUT_GUIDE（付款单，plan 2.9"算账与付款""换赎回收款地址"、W-29）、SELL_GUIDE（卖出建议与它的确认，plan 2.5、2.7、4.6、W-10、W-11）、
//   COMMAND_GUIDE（指令历史里的一条指令，W-10）。每一行写明：显示的状态文字（名称表里有的用原文，锁定用例按原文找）、允许的操作、
//   下一步引导、明确禁止的引导（FORBID；status-guide.test.ts 逐行逐状态断言）。页面不再自己判断状态、不再自己写提示。
// 原则：
//   - 只有"可付款"的单给转账步骤；冻结、核对中、已被取代、已作废的单绝不出现转账步骤，也不把它们的地址标成"收款地址"。
//   - 读不出、判断不了的，一律先核对，不提示再转；部分到账先提交实际到账的编号（少付走补付单），
//     按原额补转只出现在"只有确认……都没有给这张单付到任何金额"之后（docs/decisions/console.md C24）。
//   - 只有能证明的才说：零成交、部分成交、全部成交按订单与成交记录（order_intents、fills，plan 第 5 节 console 是使用方）判断；
//     "没有卖出"只在证明了没下单（下单前就被拒、确认到期时还没执行）或订单终态零成交时说；原因认不出时不断言有没有卖出。
//   - 付款凭证的交易编号分两种：链上核对过的（说"最近完成链上核对的凭证"）和另外提交过的（说"最近一次提交"）。
//     核对过不等于就是付给这张单的那一笔，没核对过也不等于不是：归属由发起人在区块浏览器判断，页面不推断。

export type CommandRecord = Command & { reason: string | null };
export type StatusLine = { text: string; alert: boolean };

// ---------- 禁止的引导 ----------
/** 明确禁止的引导类别。每类一个检查：返回违规说明，没有违规返回 null。 */
export type Forbid = "pay-steps" | "payee-address" | "blind-retransfer" | "resubmit" | "claim-not-sold" | "claim-sold" | "waiting-sell" | "unchecked-tx";

/** 检查用的材料：这一状态渲染出来的全部文字；地址标签；不能称作已核对凭证、也不能断言归属的交易编号。 */
export type Rendered = { texts: ReadonlyArray<string>; addressLabel?: string; uncheckedTx?: ReadonlyArray<string> };

const PAYEE = "收款地址";
const hit = (texts: ReadonlyArray<string>, re: RegExp): string | null => texts.find((t) => re.test(t)) ?? null;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const FORBID_CHECK: Record<Forbid, (r: Rendered) => string | null> = {
  // 转账或提现的步骤（含有条件的补转）。"不要再转""不要向它转账"这类禁止语不算。
  "pay-steps": (r) => hit(r.texts, /提现白名单|提现转账|按付款单(提现|转账|补转)|补转|再转一笔/),
  // 把这张单上的地址标成现在的收款地址。
  "payee-address": (r) => (r.addressLabel === PAYEE ? `地址标为"${PAYEE}"` : null),
  // 无条件的再转：不出现"重新转账""请按付款单转账"；"补转"只能跟在"只有确认……都没有给这张单付到任何金额"之后（部分到账不算）。
  "blind-retransfer": (r) => {
    for (const t of r.texts) {
      if (/重新转账|请按付款单(重新)?转账/.test(t)) return t;
      for (const m of t.matchAll(/补转/g)) if (!/只有确认[^。]*都没有给这张单付到任何金额[^。]*$/.test(t.slice(0, m.index))) return t;
    }
    return null;
  },
  // 叫人再提交一次（会重复）。"不要重复提交"这类禁止语不算。
  "resubmit": (r) => hit(r.texts, /(?<!要不要)(重新提交|重新确认|再提交一次)/),
  // 断言没有卖出、没有下单、零成交（"说不清有没有下单"不算）。
  "claim-not-sold": (r) => hit(r.texts, /(?<!有)没有(卖出|下单)|零成交|没卖出/),
  // 断言已经卖出、已成交。
  "claim-sold": (r) => hit(r.texts, /已卖出|已成交|全部成交|部分成交/),
  // 确认已到期还说"等待卖出"。
  "waiting-sell": (r) => hit(r.texts, /等待卖出/),
  // 把没进入链上核对的交易编号称作已核对的凭证，或断言它是、不是原转账。
  "unchecked-tx": (r) => {
    for (const tx of r.uncheckedTx ?? []) {
      const re = new RegExp(`(原转账|链上核对的凭证)[^。]*${escape(tx)}|${escape(tx)}[^。]*是原转账`);
      const t = hit(r.texts, re);
      if (t) return t;
    }
    return null;
  },
};

/** 逐类检查，返回全部违规（测试用，也可在开发时自查）。 */
export function violations(forbid: ReadonlyArray<Forbid>, r: Rendered): string[] {
  return forbid.flatMap((f) => {
    const v = FORBID_CHECK[f](r);
    return v === null ? [] : [`${f}: ${v}`];
  });
}

// ---------- 付款单 ----------
export const MISMATCH_TEXT: Record<string, string> = {
  short: "少付，已按差额生成补付单",
  "wrong-address": "收款地址不对",
  "wrong-chain": "链不对",
  "wrong-token": "币种不对",
  "before-sheet": "转账早于付款单生成",
  unreadable: "金额或时间读不出",
};

// 补付单只记差额：原单上另有已到账而没核销的款时，照补付单金额再转就付了两次（C25）。放在这张单的任何付款步骤之前。
const TOPUP_FIRST =
  "这是补付单。转账前先核对原单、已有的补付单和还没厘清的转账（包括补付单生成之前就已到账的款）：这些款要先人工对账，不能当作这张补付单的凭证。" +
  "确认仍然欠这个差额才按下面操作；查到的到账不止一笔、或还有没厘清的，暂停转账。";
const CHECK_FIRST = "请先在区块浏览器逐笔核对可能付给这张单的转账：收款地址、链、USDC 合约、实到金额和转账时间。";
// 换过版本的单（C27）：钱可能已经按旧版本付出去了，新版本自己的记录里看不到。放在这张单的任何付款步骤之前。
function priorFirst(revised: boolean, tx: ReadonlyArray<string>): string {
  if (!revised && tx.length === 0) return "";
  const where = revised ? "这张单换过版本。转账前先核对旧版本收款地址上的到账和退款（这张单对应的旧版本地址和链列在上面）。" : "";
  const proofs = tx.length > 0 ? `${revised ? "旧版本" : "之前的付款单"}上提交过、没有核销的凭证交易编号：${tx.join("、")}，在区块浏览器逐笔核对。` : "";
  return `${where}${proofs}确认仍然欠这笔钱才按下面操作；钱已经到账而没有退回的，暂停转账，先人工对账，那一笔不能直接当作这一版的凭证。`;
}
// 金额不符（未核销）和上次凭证没通过的单共用这一条（C24）。
const PAY_RULE =
  "如果查到给这张单的到账不止一笔，或还有没厘清的款项：先逐笔人工核对清楚，暂停转账，也不要任选一笔提交后就照补付单付款。" +
  "只有一笔实到、其余都已核清的：查到付给这张单的转账（包括只到账一部分的），就提交实际到账那一笔的交易编号；少付的等后台按实到金额核销、生成补付单，再按补付单付差额（付之前先核对原单的到账记录）。" +
  "还有转账或金额没查清的，查清之前不要再转。只有确认此前每一笔可能付给这张单的转账都没有给这张单付到任何金额，才按当前付款单的金额补转，再填补转的交易编号。";

export type PayoutState =
  | "payable" // 待付、没提交过凭证
  | "payable-retry" // 待付、上次提交的凭证没通过
  | "proof-checking" // 凭证已提交，等核验或链上核对（指令在途）
  | "awaiting-chain" // 付款单本身在链上核对中
  | "frozen" // 冻结：跟投人要换地址
  | "frozen-readdressing" // 冻结、新收款地址已提交
  | "unreadable" // 金额不符：读不出金额或时间，没核销
  | "mismatch" // 金额不符：地址、链、币种不对或早于付款单，没核销
  | "short" // 少付：已按实到核销，差额走补付单
  | "superseded" // 被新版本取代
  | "overpaid" // 多付待追回
  | "overpaid-settling" // 多付、人工结清已提交
  | "paid"
  | "settled"
  | "void";

export type PayoutAction = "mark-paid" | "readdress" | "settle";
/** pay：只有这一栏能付款；hold：现在不要付款（冻结、核对中）；history：已有结果。 */
export type PayoutGroup = "pay" | "hold" | "history";

export type ProofAttempt = Pick<CommandRecord, "id" | "kind" | "target" | "payload" | "verifyStatus" | "execStatus" | "reason">;
export type PayoutFacts = {
  payout: Pick<Payout, "id" | "status" | "mismatchReason" | "txHash" | "voidReason"> & { kind?: Payout["kind"] };
  /** 最近一次提交的付款凭证。 */
  last: ProofAttempt | null;
  /** 最近一次链上核对完的凭证（已核验、执行结果是 done）。执行失败的可能在查链之前就被拒，不算（审查 r6 F2）。 */
  checked: ProofAttempt | null;
};

type PayoutEntry = {
  label: string;
  detail: (f: PayoutFacts) => string | null;
  alert: boolean;
  group: PayoutGroup;
  addressLabel: string;
  /** 付款单上记的交易编号怎么称呼：核销过的、还在链上核对的、其余的分开（docs/decisions/console.md C23）。 */
  txLabel: string;
  actions: ReadonlyArray<PayoutAction>;
  next: (f: PayoutFacts) => string | null;
  forbid: ReadonlyArray<Forbid>;
};

const txOf = (c: ProofAttempt | null): string | null => (c && typeof c.payload.txHash === "string" && c.payload.txHash !== "" ? c.payload.txHash : null);
// 只有 done 是链上核对过的明确结果。没过核验、被跳过的肯定没查链；执行失败的查没查过链说不清。
const reached = (c: ProofAttempt): boolean => c.verifyStatus === "verified" && c.execStatus === "done";
const neverChecked = (c: ProofAttempt): boolean => c.verifyStatus !== "verified" || c.execStatus === "skipped";

/** 凭证没核销时说明"链上核对的是哪一笔、最近提交的又是哪一笔"（审查 r5 F4）。 */
function proofLines(f: PayoutFacts): string {
  const checkedTx = txOf(f.checked);
  const lastTx = txOf(f.last);
  const checked = checkedTx ? `最近完成链上核对的凭证交易编号是 ${checkedTx}。` : "没有记录能确认链上核对的是哪一个交易编号：请把付这张单的每一笔转账在区块浏览器核对一遍。";
  const last = f.last;
  // 按指令认是不是同一次提交：同一个交易编号重交而没成的，两次的状态都要看得到（C25）。
  if (!last || !lastTx || last.id === f.checked?.id || reached(last)) return checked;
  const why = last.verifyStatus !== "verified" ? `（${verifyGuide(last).text}）` : "";
  if (lastTx === checkedTx) {
    return checked + (neverChecked(last)
      ? `之后用同一个交易编号又提交过一次${why || `（${last.reason ?? "没有记下原因"}）`}，这一次没有进入链上核对。`
      : `之后用同一个交易编号又提交过一次，执行失败（${last.reason ?? "没有记下原因"}），无法确认这一次是否查过链。`);
  }
  const newer = neverChecked(last)
    ? `最近一次提交的交易编号 ${lastTx}${why}没有进入链上核对，也要在区块浏览器核对这一笔。`
    : `最近一次提交的交易编号 ${lastTx} 执行失败（${last.reason ?? "没有记下原因"}），没有记录能确认它经过链上核对，先在区块浏览器核对这一笔。`;
  return checked + newer;
}

const MISMATCH_NEXT = (f: PayoutFacts) => `这次凭证没有核销，应付金额还在。不要急着再转。${proofLines(f)}${CHECK_FIRST}`;

const APPLIED_TX = "链上核销的交易编号";
const CHECKING_TX = "待链上核对的交易编号";
const PLAIN_TX = "交易编号";

export const PAYOUT_GUIDE: Record<PayoutState, PayoutEntry> = {
  payable: {
    label: "待付", detail: () => null, alert: false, group: "pay", addressLabel: PAYEE, txLabel: PLAIN_TX, actions: ["mark-paid"],
    next: () => "还没转的：先在币安把收款地址加进提现白名单，按付款单提现转账，再回到这里填交易编号、输动态码提交付款凭证。已经转出的不要再转，直接填那一笔的交易编号；转过不止一笔的，先逐笔人工核对清楚，不要任选一笔提交后就照补付单付款。",
    forbid: [],
  },
  "payable-retry": {
    label: "待付", detail: () => "上次凭证没有通过", alert: true, group: "pay", addressLabel: PAYEE, txLabel: PLAIN_TX, actions: ["mark-paid"],
    next: (f) => {
      const last = f.last;
      const why = !last ? "没有记下原因" : last.verifyStatus !== "verified" ? verifyGuide(last).text : reached(last) ? "链上核对后付款单仍是待付" : `后台没有处理成功（${last.reason ?? "没有记下原因"}）`;
      const tx = txOf(last);
      const where = !last || neverChecked(last) ? "没有进入链上核对" : reached(last) ? "进入了链上核对，没有通过" : "不能确认是否经过链上核对，先在区块浏览器核对这一笔";
      return `上次提交的付款凭证没有通过：${why}。付款单还是待付。已经转出的不要再转：${tx ? `上次提交的交易编号是 ${tx}（${where}），` : ""}${CHECK_FIRST}${PAY_RULE}提交凭证要输新的动态码。`;
    },
    forbid: ["blind-retransfer", "unchecked-tx"],
  },
  "proof-checking": {
    label: text("payouts.waitingChain"), detail: () => null, alert: false, group: "hold", addressLabel: PAYEE, txLabel: PLAIN_TX, actions: [],
    next: () => "付款凭证已提交，等动态码核验和链上核对。结果出来之前不要再转，也不要另填交易编号。",
    forbid: ["pay-steps", "resubmit"],
  },
  "awaiting-chain": {
    label: text("payouts.waitingChain"), detail: () => null, alert: false, group: "hold", addressLabel: PAYEE, txLabel: CHECKING_TX, actions: [],
    next: () => "链上核对中。结果出来之前不要再转，也不要另填交易编号。",
    forbid: ["pay-steps", "resubmit"],
  },
  frozen: {
    label: "冻结", detail: () => "跟投人要换赎回收款地址", alert: true, group: "hold", addressLabel: "冻结前的收款地址（已停用，不要向它转账）", txLabel: PLAIN_TX, actions: ["readdress"],
    next: () =>
      "这张付款单已冻结，停止付款：不要向冻结前的地址转账，也不要提交付款凭证。请用原来就认识的渠道（电话或当面）核实跟投人身份，再在这里登记新收款地址（要动态码）；等新版本付款单生成、出现在待付款单里，再按新版本付款，付款前先核对冻结前地址的到账和退款。",
    forbid: ["pay-steps", "payee-address"],
  },
  "frozen-readdressing": {
    label: "冻结", detail: () => "新收款地址已提交", alert: true, group: "hold", addressLabel: "冻结前的收款地址（已停用，不要向它转账）", txLabel: PLAIN_TX, actions: [],
    next: () => "新收款地址已提交，等核验和后台生成新版本付款单。新版本出现在待付款单之前，不要付款。",
    forbid: ["pay-steps", "payee-address", "resubmit"],
  },
  unreadable: {
    label: text("payouts.mismatch"), detail: () => MISMATCH_TEXT.unreadable ?? null, alert: true, group: "pay", addressLabel: PAYEE, txLabel: PLAIN_TX, actions: ["mark-paid"],
    next: (f) =>
      `链上读不出这笔转账的金额或时间，还判断不了钱到没到，这次凭证没有核销，应付金额还在。不要急着再转。${proofLines(f)}${CHECK_FIRST}核对无误的，稍后用同一个交易编号重新提交付款凭证，等链上再核对一次。${PAY_RULE}`,
    forbid: ["blind-retransfer", "unchecked-tx"],
  },
  mismatch: {
    label: text("payouts.mismatch"), detail: (f) => (f.payout.mismatchReason && MISMATCH_TEXT[f.payout.mismatchReason]) || "转账和付款单对不上", alert: true, group: "pay", addressLabel: PAYEE, txLabel: PLAIN_TX, actions: ["mark-paid"],
    next: (f) => `${MISMATCH_NEXT(f)}填错交易编号的，改填付这张单的那一笔。${PAY_RULE}`,
    forbid: ["blind-retransfer", "unchecked-tx"],
  },
  short: {
    label: text("payouts.mismatch"), detail: () => MISMATCH_TEXT.short ?? null, alert: false, group: "history", addressLabel: PAYEE, txLabel: APPLIED_TX, actions: [],
    next: () => "这笔转账已按实到金额核销，差额另生成了一张补付单：先核对这张原单的到账记录（有没有别的款已经到了），确认仍欠再到待付款单里处理补付单；这张不要再转。",
    forbid: ["pay-steps"],
  },
  superseded: {
    label: "已被新版本取代", detail: () => null, alert: false, group: "history", addressLabel: "旧版本的收款地址（不要按这一版付款）", txLabel: PLAIN_TX, actions: [],
    next: () => "这一版已被新版本取代，不要按这一版付款，按待付款单里的新版本处理。",
    forbid: ["pay-steps", "payee-address"],
  },
  overpaid: {
    label: text("payouts.overpaid"), detail: () => null, alert: true, group: "history", addressLabel: PAYEE, txLabel: APPLIED_TX, actions: ["settle"],
    next: () => "多付了，不要再转：请线下联系跟投人退回多付的部分，退回之后写明原因、输动态码点人工结清。",
    forbid: ["pay-steps"],
  },
  "overpaid-settling": {
    label: text("payouts.overpaid"), detail: () => "人工结清已提交", alert: false, group: "history", addressLabel: PAYEE, txLabel: APPLIED_TX, actions: [],
    next: () => "人工结清已提交，等核验和后台处理。",
    forbid: ["pay-steps", "resubmit"],
  },
  paid: { label: text("payouts.paid"), detail: () => null, alert: false, group: "history", addressLabel: PAYEE, txLabel: APPLIED_TX, actions: [], next: () => null, forbid: ["pay-steps"] },
  settled: { label: "已人工结清", detail: () => null, alert: false, group: "history", addressLabel: PAYEE, txLabel: APPLIED_TX, actions: [], next: () => null, forbid: ["pay-steps"] },
  void: {
    label: "已作废", detail: (f) => f.payout.voidReason, alert: false, group: "history", addressLabel: "作废版本的收款地址（不要按这一版付款）", txLabel: PLAIN_TX, actions: [],
    next: () => "这一版已作废，不要按这一版付款。",
    forbid: ["pay-steps", "payee-address"],
  },
};

export type PayoutContext = {
  /** 这张单已被新版本取代（有别的版本的 previousId 指向它）。 */
  replaced: boolean;
  /** 本页读到的付款指令（按提交时间倒序）。 */
  commands: ReadonlyArray<ProofAttempt>;
  /** 还没处理完的付款指令。 */
  inFlight: ReadonlyArray<Pick<Command, "kind" | "target">>;
  /** 沿 previousId 往前的全部旧版本（换地址作废的、少付的原单）。 */
  ancestors?: ReadonlyArray<Pick<Payout, "id" | "status" | "txHash">>;
};

export type PayoutGuide = { state: PayoutState; label: string; detail: string | null; alert: boolean; group: PayoutGroup; addressLabel: string; txLabel: string; actions: ReadonlyArray<PayoutAction>; next: string | null; forbid: ReadonlyArray<Forbid>; facts: PayoutFacts };

/** 付款单现在是哪一种状态（只看付款单自己、它有没有被取代、它的付款指令）。 */
export function payoutState(p: PayoutFacts["payout"], ctx: PayoutContext): { state: PayoutState; facts: PayoutFacts } {
  const proofs = ctx.commands.filter((c) => c.kind === "payout-proof" && c.target === p.id);
  const facts: PayoutFacts = { payout: p, last: proofs[0] ?? null, checked: proofs.find(reached) ?? null };
  const pending = (kind: Command["kind"]) => ctx.inFlight.some((c) => c.kind === kind && c.target === p.id);
  const state = ((): PayoutState => {
    switch (p.status) {
      case "void":
        return "void";
      case "paid":
        return "paid";
      case "settled":
        return "settled";
      case "overpaid":
        return pending("settle-manually") ? "overpaid-settling" : "overpaid";
      case "awaiting_chain":
        return "awaiting-chain";
      default:
        break;
    }
    if (p.status === "mismatch" && p.mismatchReason === "short") return "short";
    if (ctx.replaced) return "superseded";
    if (p.status === "frozen") return pending("payout-readdress") ? "frozen-readdressing" : "frozen";
    if (pending("payout-proof") && acceptsProof(p)) return "proof-checking";
    if (p.status === "mismatch") return p.mismatchReason === "unreadable" ? "unreadable" : "mismatch";
    // 待付、上次提交的凭证已处理完却没核销（动态码没过、核验时复核不通过、执行方核对失败）：钱可能已经转出。
    return facts.last && !isInFlight(facts.last) ? "payable-retry" : "payable";
  })();
  return { state, facts };
}

/** 旧版本上提交过、而那一版没有核销的编号，连同"换过版本"的提示。 */
function priorStep(ctx: PayoutContext): string {
  const ancestors = ctx.ancestors ?? [];
  const ids = new Set(ancestors.map((a) => a.id));
  const applied = new Set(ancestors.flatMap((a) => (a.txHash ? [a.txHash.toLowerCase()] : [])));
  const tx = ctx.commands.flatMap((c) => {
    const t = c.kind === "payout-proof" && ids.has(c.target ?? "") ? txOf(c) : null;
    return t && !applied.has(t.toLowerCase()) ? [t] : [];
  });
  return priorFirst(ancestors.some((a) => a.status === "void"), [...new Set(tx)]);
}

export function payoutGuide(p: PayoutFacts["payout"], ctx: PayoutContext): PayoutGuide {
  const { state, facts } = payoutState(p, ctx);
  const e = PAYOUT_GUIDE[state];
  const step = e.next(facts);
  const before = e.group === "pay" ? `${p.kind === "topup" ? TOPUP_FIRST : ""}${priorStep(ctx)}` : "";
  const next = before ? `${before}${step ?? ""}` : step;
  return { state, label: e.label, detail: e.detail(facts), alert: e.alert, group: e.group, addressLabel: e.addressLabel, txLabel: e.txLabel, actions: e.actions, next, forbid: e.forbid, facts };
}

/**
 * 付款单页的分栏（审查 r3 F1、r5 F1）：payouts 传全部版本（W-29 payoutHistory），每张单按 PAYOUT_GUIDE 只落在一栏。
 * 被取代：有别的版本的 previousId 指向它。
 */
export function payoutBoard<P extends PayoutFacts["payout"] & Pick<Payout, "previousId">>(
  payouts: ReadonlyArray<P>, commands: PayoutContext["commands"], inFlight: PayoutContext["inFlight"],
): Array<{ payout: P; guide: PayoutGuide; priors: P[] }> {
  const replaced = new Set(payouts.flatMap((p) => (p.previousId ? [p.previousId] : [])));
  const byId = new Map(payouts.map((p) => [p.id, p]));
  const ancestorsOf = (p: P): P[] => {
    const chain = new Set<P>();
    for (let a = byId.get(p.previousId ?? ""); a && !chain.has(a); a = byId.get(a.previousId ?? "")) chain.add(a);
    return [...chain];
  };
  return payouts.map((p) => {
    const ancestors = ancestorsOf(p);
    const guide = payoutGuide(p, { replaced: replaced.has(p.id), commands, inFlight, ancestors });
    // 可付款的单在卡片上列出自己这一串旧版本（从早到晚），发起人不用去历史栏配对（C28）。
    return { payout: p, guide, priors: guide.group === "pay" ? ancestors.reverse() : [] };
  });
}

/** 检查用：这张单上不能称作已核对凭证的编号（提交过、没进入链上核对的）。 */
export const uncheckedTx = (f: PayoutFacts, commands: ReadonlyArray<ProofAttempt>): string[] =>
  commands
    .filter((c) => c.kind === "payout-proof" && c.target === f.payout.id && !reached(c))
    // 同一编号另有一次核对完的，仍可称作已核对凭证。
    .flatMap((c) => (txOf(c) && !commands.some((d) => d.target === c.target && reached(d) && txOf(d) === txOf(c)) ? [txOf(c) as string] : []));

// ---------- 订单结果（卖出确认交给 trading 之后） ----------
/** 一条卖出建议的订单与成交（trading 写的 order_intents、fills，按 proposal_id 关联；plan 2.7）。 */
export type OrderOutcome = { status: OrderIntent["status"]; quantity: string; filled: string };

const ORDER_STATUS_TEXT: Record<OrderIntent["status"], string> = {
  reserved: "预留", sent: "已发送", accepted: "已受理", filled: "全部成交", partial_canceled: "部分成交后撤单", canceled: "撤单", rejected: "拒绝", expired: "过期", unknown: "不明",
};

const dec = (s: string): Decimal => {
  try {
    return new Decimal(s);
  } catch {
    return new Decimal(0);
  }
};
const minus = (a: string, b: string): string => Decimal.max(0, dec(a).minus(dec(b))).toFixed();

// ---------- 执行结果（卖出确认交给 trading 之后、或执行失败） ----------
// 卖出详情页和指令历史共用这一张（审查 r5 F3）：只有订单终态零成交、或下单前就被拒（FAILED 里的代码）才说"没有卖出"。
export type ResultState = "ordered" | "order-unknown" | "filled" | "partial" | "zero-fill" | "failed-known" | "failed-unknown";
type ResultFacts = { order: OrderOutcome | null; shares: string; reason: string | null };
type ResultEntry = { line: (r: ResultFacts) => string; next: (r: ResultFacts) => string | null; alert: boolean; forbid: ReadonlyArray<Forbid> };

const ALL_PAUSED = "当时全部交易已暂停（或系统不在正式运行），没有卖出。到“暂停与恢复”页恢复交易之后，需要卖出再重新提交。";
const POSITION_CHANGED = "这一档的持仓变了，不够这次的股数，没有卖出。按卖出页上现在的持仓重新填股数再提交。";
const MISMATCH = "确认的内容和建议对不上，没有执行。刷新页面看过最新的内容，需要的话重新提交。";
const PAUSE_CHANGED = "提交之后暂停原因或红线有变化，没有恢复。看过最新的暂停原因，需要的话重新提交恢复。";

/**
 * 执行失败的原因代码 → 能照着做的说明。卖出类的代码都是下单之前就拒绝的（console 建确认时 W-11 answerProposal、W-21 createProposal 的
 * ProposalRejected，或 plan 2.6 下单前检查的暂停、持仓），所以可以说"没有卖出"；不在表里的不断言（审查 r5 F3）。
 */
export const FAILED: Record<string, string> = {
  blocked: ALL_PAUSED,
  paused: ALL_PAUSED,
  "paused-all": ALL_PAUSED,
  "pause-all": ALL_PAUSED,
  "exceeds-position": POSITION_CHANGED,
  "position-changed": POSITION_CHANGED,
  expired: "确认已过有效期，没有执行。需要的话重新提交。",
  "not-confirmed": MISMATCH,
  "confirmation-mismatch": MISMATCH,
  "command-mismatch": MISMATCH,
  "proposal-invalid": "这条建议已失效，没有执行。",
  "not-open-or-confirmed": "这条建议已经处理过或失效，没有执行。",
  "duplicate-reason": "同一理由已有一条没处理完的卖出建议，没有重复建。先处理卖出页上的那一条。",
  "pause-changed": PAUSE_CHANGED,
  "resume-needs-pause-snapshot": PAUSE_CHANGED,
  "resume-older-than-pause": PAUSE_CHANGED,
  "follower-has-claims": "这位跟投人已经登记过跟投或已有本金，没有撤销批准。",
  "not-approved": "这位跟投人不在批准名单里，没有执行。",
};

const SELL_UNKNOWN_NEXT = "说不清有没有下单：先在状态页核对订单、成交和持仓股数，再决定要不要重新提交。";
const codeOf = (reason: string | null): string => (reason ? `原因代码 ${reason}。` : "没有记下原因。");
const rest = (r: ResultFacts) => minus(r.order?.quantity ?? r.shares, r.order?.filled ?? "0");

export const RESULT_GUIDE: Record<ResultState, ResultEntry> = {
  ordered: {
    line: (r) => `执行结果：已交给交易下单${r.order ? `（订单${ORDER_STATUS_TEXT[r.order.status]}）` : ""}`, alert: false,
    next: () => "成交结果以订单和成交记录为准，出来之前不要重复提交；可在状态页看持仓股数。",
    forbid: ["claim-sold", "claim-not-sold", "resubmit"],
  },
  "order-unknown": {
    line: () => "执行结果：订单状态不明（后台按同一个订单编号查单，不换号重下）", alert: true,
    next: () => "查清之前不要重复提交；结果出来后这里会显示成交情况。",
    forbid: ["claim-sold", "claim-not-sold", "resubmit"],
  },
  filled: {
    line: (r) => `执行结果：全部成交（${r.order ? dec(r.order.quantity).toFixed() : r.shares} 股）`, alert: false, next: () => null,
    forbid: ["claim-not-sold"],
  },
  partial: {
    line: (r) => `执行结果：部分成交（成交 ${dec(r.order?.filled ?? "0").toFixed()} 股，剩余 ${rest(r)} 股已撤单）`, alert: true,
    next: (r) => `剩下的 ${rest(r)} 股仍在持仓里；要卖请到卖出页主动卖出。`,
    forbid: ["claim-not-sold"],
  },
  "zero-fill": {
    line: (r) => `执行结果：零成交，没有卖出（订单${r.order ? ORDER_STATUS_TEXT[r.order.status] : ""}）`, alert: true,
    next: () => "需要卖出，请到卖出页主动卖出，或等规则重新给出建议。",
    forbid: ["claim-sold"],
  },
  "failed-known": { line: (r) => `执行失败：${FAILED[r.reason ?? ""] ?? ""}`, alert: true, next: () => null, forbid: ["claim-sold"] },
  "failed-unknown": { line: (r) => `执行失败：${codeOf(r.reason)}`, alert: true, next: () => SELL_UNKNOWN_NEXT, forbid: ["claim-sold", "claim-not-sold"] },
};

/** 订单与成交 → 卖出结果（plan 2.7 的订单状态）。没有订单记录时按"已交给交易"说，不断言。 */
export function orderState(order: OrderOutcome | null): "ordered" | "order-unknown" | "filled" | "partial" | "zero-fill" {
  if (!order) return "ordered";
  if (order.status === "unknown") return "order-unknown";
  if (order.status === "reserved" || order.status === "sent" || order.status === "accepted") return "ordered";
  if (order.status === "filled") return "filled";
  const filled = dec(order.filled).gt(0);
  // 部分成交后撤单、成交记录却还没入账：不断言，按"已交给交易"说。
  if (order.status === "partial_canceled") return filled ? "partial" : "ordered";
  return filled ? "partial" : "zero-fill";
}

/** 执行失败：原因在表里的（下单前就拒绝）和认不出的分开。 */
const failedState = (reason: string | null): "failed-known" | "failed-unknown" => (reason && FAILED[reason] ? "failed-known" : "failed-unknown");

/** 执行结果一行（含下一步）。 */
function resultLine(state: ResultState, r: ResultFacts): StatusLine {
  const e = RESULT_GUIDE[state];
  const next = e.next(r);
  const line = e.line(r);
  return { text: next ? `${line}${line.endsWith("。") ? "" : "。"}${next}` : line, alert: e.alert };
}

// ---------- 卖出建议 ----------
export type SellState =
  | "open"
  | "later"
  | "answer-submitted" // 已提交"稍后"或"拒绝"，等后台处理
  | "confirm-submitted" // 确认已提交，等核验
  | "confirm-rejected" // 确认没有通过核验，建议还开着
  | "confirm-failed" // 确认核验通过、但建确认时被拒，建议还开着（没有确认成功，不会下单）
  | "confirm-lapsed" // 确认到期前没执行，建议还开着
  | "awaiting-sell" // 已核验、已交出，等 trading 在有效期内卖出
  | "lapsed" // 建议或确认已到期，确认没执行（不会再下单）
  | ResultState // 确认已用（交给交易）或执行失败：显示"已失效"，另起一行显示执行结果
  | "invalid"; // 建议已失效（已拒绝、已作废、已过期、已用），没有这条建议上的执行结果

export type SellAction = "approve" | "later" | "reject";

export type SellFacts = {
  proposal: Pick<SellProposal, "status" | "source" | "validUntil" | "shares">;
  /** 担保这条建议的指令（建议上的 command_id），没有时取这条建议上最近一条卖出确认。 */
  command: CommandRecord | null;
  /** 担保指令的确认有效期（payload.expiresAt）；读不出为 null，按已到期算（W-10）。 */
  commandExpiry: Date | null;
  order: OrderOutcome | null;
  /** 等后台处理的"稍后""拒绝"。 */
  pendingAnswer: "later" | "reject" | null;
};

type SellEntry = {
  label: (f: SellFacts) => string;
  detail: (f: SellFacts) => string | null;
  alert: boolean;
  /** 执行结果一行（只有交给交易之后、或执行失败的才有）。 */
  result: (f: SellFacts) => StatusLine | null;
  actions: ReadonlyArray<SellAction>;
  next: (f: SellFacts) => string | null;
  forbid: ReadonlyArray<Forbid>;
};

const OPEN_TEXT = "待确认";
const LATER_TEXT = "稍后再提醒";
const WAITING_SELL = "等待卖出";
const LAPSED_DETAIL = "确认过了有效期还没执行，后台不会再下单，没有卖出";
const INVALID_DETAIL: Partial<Record<SellProposal["status"], string>> = { rejected: "已拒绝，同一理由不再提", void: "已作废", used: "已交给交易", expired: "已过有效期" };

const until = (f: SellFacts): string => {
  const a = new Date(f.proposal.validUntil);
  const b = f.commandExpiry;
  return (b && b < a ? b : a).toISOString();
};
const resultFacts = (f: SellFacts): ResultFacts => ({ order: f.order, shares: f.proposal.shares, reason: f.command?.reason ?? null });
const none = () => null;

/** 确认已用或执行失败之后：这条建议显示"已失效"（plan 4.6 console:bound"过期或已用的显示已失效"），执行结果另起一行，一直显示。 */
const used = (state: ResultState, detail: string): SellEntry => ({
  label: () => text("sell.invalid"), detail: () => detail, alert: false,
  result: (f) => resultLine(state, resultFacts(f)), actions: [], next: none, forbid: RESULT_GUIDE[state].forbid,
});

export const SELL_GUIDE: Record<SellState, SellEntry> = {
  open: {
    label: () => OPEN_TEXT, detail: none, alert: false, result: none, actions: ["approve", "later", "reject"],
    next: () => "看过档、股数、价格下限和有效期后，输动态码点同意卖出；只对这一条建议有效。",
    forbid: ["claim-sold", "claim-not-sold"],
  },
  later: {
    label: () => LATER_TEXT, detail: none, alert: false, result: none, actions: ["approve", "later", "reject"],
    next: () => "7 天后再提醒；现在也可以确认或拒绝。",
    forbid: ["claim-sold", "claim-not-sold"],
  },
  "answer-submitted": {
    label: (f) => `已提交「${f.pendingAnswer === "reject" ? text("sell.reject") : text("sell.later")}」`, detail: none, alert: false, result: none, actions: ["approve"],
    next: () => "等后台处理。",
    forbid: ["claim-sold", "claim-not-sold", "resubmit"],
  },
  "confirm-submitted": {
    label: () => text("sell.submitted"), detail: none, alert: false, result: none, actions: [],
    next: () => "等后台核验动态码，核验前不要重复提交。",
    forbid: ["claim-sold", "claim-not-sold", "resubmit"],
  },
  "confirm-rejected": {
    label: (f) => verifyGuide(f.command ?? { verifyStatus: "failed", reason: null }).text, detail: none, alert: true, result: none, actions: ["approve", "later", "reject"],
    next: () => "这次确认没有通过核验，不会卖出；要卖请输新的动态码再确认。",
    forbid: ["claim-sold"],
  },
  "confirm-failed": {
    label: () => "执行失败", detail: (f) => (f.command?.reason && FAILED[f.command.reason]) || `${codeOf(f.command?.reason ?? null)}没有确认成功，这条建议还开着，不会据此下单。`, alert: true, result: none,
    actions: ["approve", "later", "reject"],
    next: () => "看过上面的内容，需要的话输新的动态码再确认。",
    forbid: ["claim-sold"],
  },
  "confirm-lapsed": {
    label: () => "上一次确认已失效", detail: () => "确认过了有效期，后台不会再据此下单", alert: true, result: none, actions: ["approve", "later", "reject"],
    next: () => "这条建议还开着，要卖请输新的动态码再确认。",
    forbid: ["claim-sold", "waiting-sell"],
  },
  "awaiting-sell": {
    label: () => text("sell.verified"), detail: () => WAITING_SELL, alert: false, result: none, actions: [],
    next: (f) => `已交出，由交易在有效期内（到 ${easternMinute(until(f))}，美东）的常规时段按股数和价格下限卖出。结果出来之前不要重复提交。`,
    forbid: ["claim-sold", "claim-not-sold", "resubmit"],
  },
  lapsed: {
    label: () => text("sell.invalid"), detail: () => LAPSED_DETAIL, alert: true, result: none, actions: [],
    next: () => "要卖请到卖出页主动卖出，或等规则重新给出建议。",
    forbid: ["claim-sold", "waiting-sell"],
  },
  ordered: used("ordered", "这次确认已交给交易，不能再确认"),
  "order-unknown": used("order-unknown", "这次确认已交给交易，不能再确认"),
  filled: used("filled", "这次确认已用过，不能再确认"),
  partial: used("partial", "这次确认已用过，不能再确认"),
  "zero-fill": used("zero-fill", "这次确认已用过，不能再确认"),
  "failed-known": used("failed-known", "这次确认执行失败，不能再用"),
  "failed-unknown": used("failed-unknown", "这次确认执行失败，不能再用"),
  invalid: {
    label: () => text("sell.invalid"), detail: (f) => INVALID_DETAIL[f.proposal.status] ?? "已过有效期", alert: false, result: none, actions: [],
    next: (f) => (f.proposal.status === "used" ? "成交结果以订单和成交记录为准，可在状态页看持仓股数。" : "要卖请到卖出页主动卖出，或等规则重新给出建议。"),
    forbid: ["claim-sold", "claim-not-sold"],
  },
};

const SELL_KINDS: ReadonlyArray<Command["kind"]> = ["sell", "manual-sell"];

/** 卖出建议现在是哪一种状态（审查 r5 F2：有效期取建议和担保指令两者较早的；已有执行结果的一直显示结果，不因到期隐藏）。 */
export function sellState(f: SellFacts, now: Date): SellState {
  const p = f.proposal;
  const cmd = f.command;
  const proposalLive = new Date(p.validUntil) >= now;
  const answerable = (p.status === "open" || p.status === "later") && proposalLive;
  if (cmd?.verifyStatus === "verified") {
    if (cmd.execStatus === "done") return orderState(f.order);
    if (cmd.execStatus === "failed" || cmd.execStatus === "skipped") return answerable ? "confirm-failed" : failedState(cmd.reason);
    // 已核验、还没执行：确认或建议到期后 W-10 不再交出，trading 不会下单（trading 在同一个事务里写订单、记指令已执行）。
    const commandLive = f.commandExpiry !== null && f.commandExpiry >= now;
    if (!commandLive) return answerable ? "confirm-lapsed" : "lapsed";
    if (!proposalLive) return "lapsed";
    if (p.status === "open" || p.status === "later" || p.status === "confirmed") return "awaiting-sell";
    return "invalid";
  }
  if (!answerable) return "invalid";
  // 待核验的确认过了自己的有效期，W-10 不会再交出它：不能一直显示等待核验（C23）。
  const pendingLive = cmd?.verifyStatus === "pending" && f.commandExpiry !== null && f.commandExpiry >= now;
  if (pendingLive) return "confirm-submitted";
  if (f.pendingAnswer) return "answer-submitted";
  if (cmd?.verifyStatus === "pending") return "confirm-lapsed";
  if (cmd) return "confirm-rejected";
  return p.status === "later" ? "later" : "open";
}

/** 还能回答的状态：建议开着，期限是建议自己的。 */
const ANSWERABLE: ReadonlyArray<SellState> = ["open", "later", "answer-submitted", "confirm-rejected", "confirm-failed", "confirm-lapsed"];
/** 确认还在路上的状态：期限取建议和确认两者较早的。 */
const CONFIRMING: ReadonlyArray<SellState> = ["confirm-submitted", "awaiting-sell"];

/**
 * 显示的有效期和它的说明只从这里出（C25、C27）。只有还能确认、等待核验、等待卖出时说成仍有效的期限；
 * 作废、失败、已用、已到期的说明那只是原定期限，不是授权。
 */
function sellTerm(state: SellState, f: SellFacts): { validUntil: string; term: string; live: boolean } {
  const own = new Date(f.proposal.validUntil).toISOString();
  if (ANSWERABLE.includes(state)) {
    return { validUntil: own, live: true, term: "上面显示的是建议有效期。确认以建议有效期和提交之后下一个常规时段结束两者中较早的为准，建议先到期时确认同时失效。" };
  }
  if (CONFIRMING.includes(state)) {
    const validUntil = until(f);
    return { validUntil, live: true, term: `你提交的确认到 ${easternMinute(validUntil)}（美东）为止：以建议和确认两者中较早的期限为准，建议先到期时确认同时失效。` };
  }
  // 有已核验的确认的（到期、已用、失败），原定期限是两者较早的那个。
  const validUntil = f.command?.verifyStatus === "verified" ? until(f) : own;
  return { validUntil, live: false, term: "上面的时间只是原定期限，不是仍然有效的卖出授权。" };
}

export type SellGuide = {
  state: SellState; label: string; detail: string | null; alert: boolean; result: StatusLine | null;
  actions: ReadonlyArray<SellAction>; next: string | null; forbid: ReadonlyArray<Forbid>; validUntil: string; term: string;
  /** 上面的期限还作数：还能确认，或已提交的确认还在等核验、等待卖出。否则只是原定期限（C27）。 */
  live: boolean;
};

export function sellGuide(f: SellFacts, now: Date): SellGuide {
  const state = sellState(f, now);
  const e = SELL_GUIDE[state];
  return { state, label: e.label(f), detail: e.detail(f), alert: e.alert, result: e.result(f), actions: e.actions, next: e.next(f), forbid: e.forbid, ...sellTerm(state, f) };
}

/** 卖出页列表上待回答的建议的状态文字（只列 open、later，W-11 reminderCandidates）。 */
export const proposalListText = (p: Pick<SellProposal, "status" | "source">): string => (p.source === "manual" ? text("manualSell.title") : p.status === "later" ? LATER_TEXT : OPEN_TEXT);

/** 卖出建议没有价格下限、也没有两分钟内的确认报价时（W-21 voidAndReask 重新询问的），确认按钮不给。 */
export const SELL_NO_FLOOR = "这条建议还没有价格下限，后台也没有两分钟内的确认报价，暂时不能确认，请稍后再打开。";

// ---------- 指令历史 ----------
export type CommandState = "verify-pending" | "verify-failed" | "exec-pending" | "exec-void" | "exec-lapsed" | "exec-done" | "exec-failed-known" | "exec-failed-unknown" | "exec-skipped";

// 核验没放行的原因（verify.ts）：动态码本身的，和核验时复核付款单、交易编号的（submit.ts#payoutCommandStale）。
const VERIFY_FAILED: Record<string, string> = {
  "code-reused": "这个动态码已经用过，没有通过核验",
  "tx-already-used": "提交之后这个交易编号已核销了别的付款单，没有放行",
  "tx-in-flight": "这个交易编号已有一条先提交的凭证在核对，没有放行",
  "payout-changed": "提交之后付款单的状态或版本变了，没有放行",
  "payout-not-found": "找不到这张付款单，没有放行",
  "payout-required": "指令里缺付款单，没有放行",
  "tx-required": "指令里缺交易编号，没有放行",
};

/** 核验状态。待核验、已核验用名称表的原文（锁定用例按原文找）。 */
export function verifyGuide(c: Pick<CommandRecord, "verifyStatus" | "reason">): StatusLine {
  switch (c.verifyStatus) {
    case "pending":
      return { text: text("sell.submitted"), alert: false };
    case "verified":
      return { text: text("sell.verified"), alert: false };
    case "locked":
      return { text: "动态码连错次数过多，已锁定", alert: true };
    case "expired":
      return { text: "动态码在提交时已过期，没有通过核验", alert: true };
    default:
      return { text: (c.reason && VERIFY_FAILED[c.reason]) || "动态码没有通过核验", alert: true };
  }
}

const PAYOUT_KINDS: ReadonlyArray<Command["kind"]> = ["payout-proof", "payout-readdress", "settle-manually"];

/** 卖出类指令在历史里需要的额外事实：确认到没到期、它建的建议的订单结果（read.ts 读出）。 */
export type CommandContext = { expired: boolean; order: OrderOutcome | null; shares: string | null; voided?: boolean };
type CommandFacts = { command: Pick<CommandRecord, "kind" | "verifyStatus" | "execStatus" | "reason">; ctx: CommandContext | null };
type CommandEntry = { exec: (f: CommandFacts) => StatusLine | null; forbid: ReadonlyArray<Forbid> };

const isSell = (f: CommandFacts) => SELL_KINDS.includes(f.command.kind);
const commandResult = (f: CommandFacts): ResultFacts => ({ order: f.ctx?.order ?? null, shares: f.ctx?.shares ?? "0", reason: f.command.reason });

export const COMMAND_GUIDE: Record<CommandState, CommandEntry> = {
  "verify-pending": { exec: none, forbid: ["resubmit", "claim-sold", "claim-not-sold"] },
  "verify-failed": { exec: none, forbid: ["claim-sold"] },
  "exec-pending": { exec: (f) => ({ text: isSell(f) ? `执行结果：${WAITING_SELL}` : "执行结果：等后台处理", alert: false }), forbid: ["claim-sold", "claim-not-sold", "resubmit"] },
  "exec-void": { exec: () => ({ text: `执行结果：${text("sell.invalid")}（这条建议已作废，确认不再有效）`, alert: true }), forbid: ["claim-sold", "waiting-sell"] },
  "exec-lapsed": {
    exec: () => ({ text: `执行结果：${text("sell.invalid")}（${LAPSED_DETAIL}）`, alert: true }),
    forbid: ["claim-sold", "waiting-sell"],
  },
  "exec-done": {
    exec: (f) =>
      isSell(f)
        ? resultLine(orderState(f.ctx?.order ?? null), commandResult(f))
        : f.command.kind === "payout-proof"
          ? { text: "执行结果：链上核对已处理，结果见这张付款单的状态", alert: false }
          : { text: "执行结果：已完成", alert: false },
    forbid: [],
  },
  "exec-failed-known": { exec: (f) => resultLine("failed-known", commandResult(f)), forbid: ["claim-sold"] },
  "exec-failed-unknown": {
    exec: (f) => {
      if (isSell(f)) return resultLine("failed-unknown", commandResult(f));
      const code = codeOf(f.command.reason);
      if (PAYOUT_KINDS.includes(f.command.kind)) return { text: `执行失败：${code}不要直接再转：先核对原转账是否已经到账。能不能付款、下一步怎么做，只看当前的付款单。`, alert: true };
      return { text: `执行失败：${code}先看状态页的问题列表，需要的话重新提交。`, alert: true };
    },
    forbid: ["claim-sold", "claim-not-sold", "blind-retransfer"],
  },
  "exec-skipped": { exec: (f) => ({ text: `执行结果：没有执行（${f.command.reason ?? "没有记下原因"}）`, alert: true }), forbid: ["claim-sold"] },
};

export function commandState(c: CommandFacts["command"], ctx: CommandContext | null): CommandState {
  if (c.verifyStatus === "pending") return "verify-pending";
  if (c.verifyStatus !== "verified") return "verify-failed";
  switch (c.execStatus) {
    case "pending":
      if (!SELL_KINDS.includes(c.kind)) return "exec-pending";
      return ctx?.voided ? "exec-void" : ctx?.expired ? "exec-lapsed" : "exec-pending";
    case "done":
      return "exec-done";
    case "failed":
      return c.reason && FAILED[c.reason] ? "exec-failed-known" : "exec-failed-unknown";
    default:
      return "exec-skipped";
  }
}

export type CommandGuide = { state: CommandState; verify: StatusLine; exec: StatusLine | null; forbid: ReadonlyArray<Forbid> };

/** 指令历史里的一条：核验状态和执行结果分两行（审查 r4 F3），文字取 COMMAND_GUIDE。没通过核验的不执行，不另起执行结果。 */
export function commandGuide(c: CommandFacts["command"], ctx: CommandContext | null = null): CommandGuide {
  const state = commandState(c, ctx);
  const e = COMMAND_GUIDE[state];
  return { state, verify: verifyGuide(c), exec: e.exec({ command: c, ctx }), forbid: e.forbid };
}
