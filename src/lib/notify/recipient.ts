import { z } from "zod";
import { effectiveMode } from "@/lib/adapters/mode";
import { FOLLOWER_TEMPLATE } from "./outbox";

// E1b 返修（l1）：G-g5-03。W-18 补充：notify 投递前把通知的收件人解析成真正的投递地址（MailMessage.to）。
// 通知里写的是 owner（W-04 默认）或跟投人的登录邮箱（只有到账邮件，CR-005）。规则：
//   - owner：真实发信（发信适配器为 real，生产 runner）用 runner 配置 NOTIFY_TO（plan 第 9 节，只在 runner）；没配置或不是邮箱，
//     不发，记明确失败的原因 owner-address-missing（env/spec 的 NOTIFY_TO："缺了发信记明确失败"）；
//     Mock 发信（CI、预览、本机）一律用固定的合成收件人 MOCK_OWNER_ADDRESS，不读 NOTIFY_TO，预览里没配置真实地址也能投递、进 Mock 记录。
//   - 别的地址：只有 follow-deposit-confirmed 这一种模板接受，原样投递到通知里写的跟投人邮箱（follow 从批准名单取来写进通知）；
//     其他模板写了发起人以外的收件人，不发，原因 recipient-not-allowed（notify:merge-day 的 bad-1：记 refused 与原因）。
//   - 收件人不是 owner、也不是合法邮箱：不发，原因 recipient-invalid。
export const MOCK_OWNER_ADDRESS = "owner@mock.invalid";

export type RecipientResolution = { ok: true; to: string; owner: boolean } | { ok: false; reason: "recipient-not-allowed" | "recipient-invalid" | "owner-address-missing" };

const Email = z.string().email();

export function resolveRecipient(n: { template: string; recipient: string }, env: Record<string, string | undefined> = process.env): RecipientResolution {
  if (n.recipient === "owner") {
    if (effectiveMode("mailer", env) === "mock") return { ok: true, to: MOCK_OWNER_ADDRESS, owner: true };
    const to = env.NOTIFY_TO?.trim() ?? "";
    return Email.safeParse(to).success ? { ok: true, to, owner: true } : { ok: false, reason: "owner-address-missing" };
  }
  if (!Email.safeParse(n.recipient).success) return { ok: false, reason: "recipient-invalid" };
  if (n.template !== FOLLOWER_TEMPLATE) return { ok: false, reason: "recipient-not-allowed" };
  return { ok: true, to: n.recipient, owner: false };
}
