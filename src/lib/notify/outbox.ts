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
