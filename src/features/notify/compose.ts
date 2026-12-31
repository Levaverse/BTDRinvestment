// 把一条通知写成邮件的标题和正文（plan 4.7）。只用通知里已过契约校验的参数（W-04 不许带密钥或动态码），不加原文。
export type NotificationRow = {
  id: string;
  event_key: string;
  level: string;
  template: string;
  params: Record<string, unknown>;
  recipient: string;
  status: string;
  attempts: number;
};

const TITLES: Record<string, string> = {
  "trade-fill": "成交",
  "sell-proposal": "卖出建议",
  "tier-ready": "某一档条件齐备",
  "auto-pause": "已自动暂停",
  "overdue-issue": "超过 48 小时没解决的问题",
  "trial-result": "试单结果",
  redemption: "赎回",
  "payable-ready": "应付金额已算好",
  "payout-result": "付款核对结果",
  "deposit-pending-review": "待核实的跟投款",
  "deposit-move-in": "跟投款已到你钱包，请转入子账户",
  "chain-closed": "关闭了一条链",
  "follower-approved-info": "批准跟投后的核对信息",
  "follower-not-approved": "跟投申请未批准",
  "follow-deposit-confirmed": "你的跟投款已确认到账",
  "disclosure-missed": "可能漏读的披露",
  "data-unavailable": "数据读不到",
  "budget-reached": "额度已用完",
  reminder: "提醒",
  "monthly-report": "月报",
  "daily-digest": "今日汇总",
  "heartbeat-failed": "心跳送达失败",
  "totp-locked": "动态码已锁定",
  generic: "通知",
};

export const POSSIBLE_DUPLICATE = "可能重复";

export function titleOf(template: string): string {
  return TITLES[template] ?? "通知";
}

function paramLines(params: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (Array.isArray(v)) {
      out.push(`${k}:`);
      for (const item of v) out.push(`  - ${String(item)}`);
    } else if (v !== null && v !== undefined) {
      out.push(`${k}: ${String(v)}`);
    }
  }
  return out;
}

/** 这封邮件包含哪些通知（汇总是并进去的全部事件键，单封就是它自己；docs/wiring.md"邮件带的事件键"）。 */
export function eventsOf(n: Pick<NotificationRow, "template" | "event_key" | "params">): string[] {
  const listed = n.params.events;
  if (n.template === "daily-digest" && Array.isArray(listed)) return listed.map(String);
  return [n.event_key];
}

// 发给跟投人的到账邮件只写金额、链和交易编号，不写地址和别的链上细节（plan 2.9，CR-005）：按白名单取参数，其余一概不进正文。
const FOLLOWER_PARAMS: ReadonlyArray<[string, string]> = [["amount", "金额"], ["chainId", "链"], ["chain", "链"], ["txHash", "交易编号"]];

function followerLines(params: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, label] of FOLLOWER_PARAMS) {
    const v = params[k];
    if (typeof v === "string" || typeof v === "number") out.push(`${label}: ${String(v)}`);
  }
  return out;
}

// 汇总邮件的事件键只经 MailMessage.events 给调试读回（W-18、docs/wiring.md"邮件带的事件键"），正文只写日期、件数和摘要。
function digestLines(params: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof params.day === "string") out.push(`日期: ${params.day}`);
  if (typeof params.count === "number") out.push(`件数: ${params.count}`);
  if (Array.isArray(params.lines)) for (const l of params.lines) out.push(`  - ${String(l)}`);
  return out;
}

// 合进汇总的通知要原样保留内容的模板（第 2 轮审查 F3：月报并进汇总后仍要有账本股数和 App 核对提示、条件、持仓与异常）。
const FULL_IN_DIGEST: ReadonlySet<string> = new Set(["monthly-report"]);

export type DigestMember = Pick<NotificationRow, "template" | "params">;

/** 汇总正文：日期、件数，每件一行摘要；月报这类按单封的正文整段写进来。事件键不进正文（W-18）。 */
function digestMemberLines(params: Record<string, unknown>, members: DigestMember[]): string[] {
  const out: string[] = [];
  if (typeof params.day === "string") out.push(`日期: ${params.day}`);
  out.push(`件数: ${members.length}`);
  for (const m of members) {
    const title = titleOf(m.template);
    if (FULL_IN_DIGEST.has(m.template)) {
      out.push("", `【${title}】`, ...bodyLines(m));
    } else {
      const summary = typeof m.params.summary === "string" ? m.params.summary.slice(0, 300) : "";
      out.push(`  - ${title}${summary ? `：${summary}` : ""}`);
    }
  }
  return out;
}

function bodyLines(n: DigestMember, members?: DigestMember[]): string[] {
  if (n.template === "follow-deposit-confirmed") return followerLines(n.params);
  if (n.template === "daily-digest") return members ? digestMemberLines(n.params, members) : digestLines(n.params);
  return paramLines(n.params);
}

/** members：汇总那一封里合并进来的通知（由 notify.deliver 按事件键从库里读回、复核过的）；不给就按汇总自己的摘要行写。 */
export function compose(n: DigestMember, opts: { possibleDuplicate: boolean; members?: DigestMember[] }): { subject: string; text: string } {
  const title = titleOf(n.template);
  const subject = `${opts.possibleDuplicate ? `[${POSSIBLE_DUPLICATE}] ` : ""}BTDR：${title}`;
  const lines = [title, "", ...bodyLines(n, opts.members)];
  if (opts.possibleDuplicate) lines.push("", "上一次发送结果不明，这封可能与之前那封重复。");
  return { subject, text: lines.join("\n") };
}
