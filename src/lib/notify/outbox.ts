import { z } from "zod";
import type { Queryable } from "@/lib/db/types";
import { Scope } from "@/lib/contracts/common";

// 各板块只写入待发通知，由 notify 投递（W-04）。同一事件键只有一条（唯一键含 scope）；参数不合契约时抛错，不写入。
// 收件人默认发起人；只有"你的跟投款已确认到账"（follow-deposit-confirmed）可以写跟投人的登录邮箱（CR-005）。
export const TEMPLATES = [
  "trade-fill", "sell-proposal", "tier-ready", "auto-pause", "overdue-issue", "trial-result", "redemption", "payable-ready", "payout-result",
  "deposit-pending-review", "deposit-move-in", "chain-closed", "follower-approved-info", "follower-not-approved", "follow-deposit-confirmed",
  "disclosure-missed", "data-unavailable", "budget-reached", "reminder", "monthly-report", "daily-digest", "heartbeat-failed", "totp-locked", "generic",
] as const;
export const FOLLOWER_TEMPLATE = "follow-deposit-confirmed";

const Primitive = z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]);
const FORBIDDEN_PARAM = /(code|secret|password|token|totp|key)$/i;

export const NotificationInput = z
  .object({
    scope: Scope,
    eventKey: z.string().min(1).max(200).regex(/^[a-z0-9][a-z0-9:._-]*$/),
    level: z.enum(["immediate", "digest", "status"]),
    template: z.enum(TEMPLATES),
    params: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/), z.union([Primitive, z.array(Primitive).max(50)])).default({}),
    recipient: z.union([z.literal("owner"), z.string().email()]).default("owner"),
    producedBy: z.string().min(1),
  })
  .superRefine((v, ctx) => {
    if (v.recipient !== "owner" && v.template !== FOLLOWER_TEMPLATE) ctx.addIssue({ code: "custom", message: "只有到账邮件可以发给发起人以外的人" });
    for (const k of Object.keys(v.params)) if (FORBIDDEN_PARAM.test(k)) ctx.addIssue({ code: "custom", message: `通知参数不能带密钥或动态码：${k}` });
  });
export type NotificationInputType = z.input<typeof NotificationInput>;

export async function enqueue(db: Queryable, input: NotificationInputType): Promise<{ created: boolean }> {
  const n = NotificationInput.parse(input);
  const result = await db.query(
    "insert into notifications (scope, produced_by, event_key, level, template, params, recipient) values ($1, $2, $3, $4, $5, $6::jsonb, $7) on conflict (scope, event_key) do nothing",
    [n.scope, n.producedBy, n.eventKey, n.level, n.template, JSON.stringify(n.params), n.recipient],
  );
  return { created: (result.rowCount ?? 0) > 0 };
}

// ── E1b 第二轮返修（l1）：G2-g1-04、G2-g5-02 ──
// W-04 补充：带业务时刻入队。enqueue 不收时刻，notifications.created_at 取数据库的 now()；固定时钟的场景里数据库时钟晚于场景时，
// 同一步里按 ctx.now 截止挑投递候选（created_at <= ctx.now）的 notify.deliver 会漏掉刚写的通知（月报、汇总、超期提醒、成交）。
// 这里校验与 enqueue 完全相同（NotificationInput），事件键去重也相同（on conflict (scope, event_key) do nothing：重复入队不改原来那条的时刻）；
// 只多写 created_at = at。后台任务传 ctx.now（生产 runner 里就是真实时钟）。at 要是有效的 Date，或带时区的完整 ISO 时刻，否则抛错、不写入。
const AT_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

// E1b 第三轮返修（G3-a-08）：new Date() 会把不存在的日历日（2027-02-30、平年的 02-29）悄悄滚到下个月，时刻也不许 24 点以后；
// 与 src/lib/contracts/common.ts#isoInstant 同一个认法，按写下的年月日回算一遍，对不上就抛错、不写入（AT_ISO 照旧允许省略秒）。
function realCalendarTime(v: string): boolean {
  const [y, m, d] = v.slice(0, 10).split("-").map(Number);
  const cal = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 0));
  const hour = Number(v.slice(11, 13));
  const minute = Number(v.slice(14, 16));
  const second = v[16] === ":" ? Number(v.slice(17, 19)) : 0;
  return cal.getUTCFullYear() === y && cal.getUTCMonth() + 1 === m && cal.getUTCDate() === d && hour <= 23 && minute <= 59 && second <= 59;
}

export function notificationTime(at: Date | string): string {
  const d = at instanceof Date ? at : typeof at === "string" && AT_ISO.test(at) && realCalendarTime(at) ? new Date(at) : new Date(NaN);
  if (Number.isNaN(d.getTime())) throw new Error("通知的产生时刻要是有效的 Date 或带时区的完整 ISO 时刻（真实的日历日）");
  return d.toISOString();
}

export async function enqueueAt(db: Queryable, input: NotificationInputType, at: Date | string): Promise<{ created: boolean }> {
  const n = NotificationInput.parse(input);
  const createdAt = notificationTime(at);
  const result = await db.query(
    "insert into notifications (scope, produced_by, event_key, level, template, params, recipient, created_at) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::timestamptz) on conflict (scope, event_key) do nothing",
    [n.scope, n.producedBy, n.eventKey, n.level, n.template, JSON.stringify(n.params), n.recipient, createdAt],
  );
  return { created: (result.rowCount ?? 0) > 0 };
}

// ── E1b 返修（l1）：G-g3-01 ──
// W-04 补充：状态页"异常"一块读的状态级异常（console:status、CR-008）。只读，不改通知状态，不管它投递了没有：
//   - delivery-failed：心跳送达失败（template heartbeat-failed，notify:heartbeat-body 写的状态级通知，仍待投递也算），或者一封通知
//     已明确失败（failed）、用满次数（given_up）——plan 4.7"邮件送达失败"；
//   - overdue：超过 48 小时没解决的事项（template overdue-issue）——plan 4.7"处理已超期"；
//   - refused：收件人不合规被拒发（refused）。
// 三种分别列出，不合并（plan 4.7"三种不同的状态，分别记下"）；同一条通知同时属于两种时各列一条。只返回事件键、模板、级别、投递状态、原因和写入时间，不返回参数原文。
export type StatusIssue = { eventKey: string; template: string; level: string; status: string; kind: "delivery-failed" | "overdue" | "refused"; reason: string | null; createdAt: string | null };

export async function statusIssues(db: Queryable, scope: string): Promise<StatusIssue[]> {
  const rows = (await db.query<{ event_key: string; template: string; level: string; status: string; status_reason: string | null; created_at: unknown }>(
    `select event_key, template, level, status, status_reason, created_at from notifications
      where scope = $1 and (template in ('heartbeat-failed', 'overdue-issue') or status in ('failed', 'given_up', 'refused'))
      order by created_at desc, event_key`,
    [scope],
  )).rows;
  const out: StatusIssue[] = [];
  for (const r of rows) {
    const at = r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at === null || r.created_at === undefined ? null : new Date(String(r.created_at)).toISOString();
    const base = { eventKey: r.event_key, template: r.template, level: r.level, status: r.status, reason: r.status_reason, createdAt: at };
    // 同一条通知可以同时属于两种（例如超期提醒本身也送达失败）：各列一条，不互相盖掉。
    if (r.template === "heartbeat-failed" || r.status === "failed" || r.status === "given_up") out.push({ ...base, kind: "delivery-failed" });
    if (r.template === "overdue-issue") out.push({ ...base, kind: "overdue" });
    if (r.status === "refused") out.push({ ...base, kind: "refused" });
  }
  return out;
}
