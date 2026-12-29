import { assertEgressAllowed, countEgress } from "../http";

// 发信适配器（W-18、GM-01 到 GM-04）：结果只分三种——已发出（250 只代表服务器收下，不等于送到）、明确失败、结果不明。
/**
 * events：这封邮件包含的通知事件键（notifications.event_key；汇总邮件列出并进去的全部事件）。
 * 只给调试读回核对"汇总里有谁"用（收尾返修，a5 F29）：真实发信不发送它，Mock 发信原样记下，不写正文。
 */
export type MailMessage = { to: string; subject: string; text: string; events?: string[] };
export type MailOutcome = { outcome: "sent" | "failed" | "unknown"; detail: string };
export type MailerAdapter = { readonly real: boolean; send(message: MailMessage): Promise<MailOutcome> };

export const SMTP_CONFIG = { host: "smtp.gmail.com", port: 465, secure: true } as const;
export const DAILY_MAIL_CAP = 20;

/** GM-02：只用 465 直接加密；不接受不加密的连接。 */
export function validSmtpConfig(c: { host: string; port: number; secure: boolean }): boolean {
  return c.host === "smtp.gmail.com" && c.port === 465 && c.secure === true;
}

/**
 * GM-01、GM-04：服务器明确回了 4xx、5xx（535 登录失败、EHLO 阶段的 421 等）就是明确失败，哪怕 Nodemailer 同时报了断连
 * （第四次审查 F18：明确拒绝要计入 plan 4.7 的连续失败）；250 记已发出；没有回码的超时或连接中断记结果不明。
 */
export function classifySmtp(result: { smtpCode?: number; timedOut?: boolean; dropped?: boolean }): MailOutcome["outcome"] {
  if (typeof result.smtpCode === "number" && result.smtpCode >= 400 && result.smtpCode < 600) return "failed";
  if (result.timedOut || result.dropped) return "unknown";
  if (result.smtpCode === 250) return "sent";
  return "unknown";
}

/** GM-03：每天最多发 20 封；超出的不单独发（由 notify 合并进汇总并提醒）。 */
export const withinDailyCap = (sentToday: number, cap = DAILY_MAIL_CAP): boolean => sentToday < cap;

export function createMockMailer(outcomes: MailOutcome[], sent: MailMessage[] = []): MailerAdapter {
  let i = 0;
  return {
    real: false,
    async send(message) {
      sent.push(message);
      const o = outcomes[Math.min(i, outcomes.length - 1)] ?? { outcome: "sent", detail: "mock" };
      i += 1;
      return o;
    },
  };
}

export function createRealMailer(opts: { user?: string; password?: string }): MailerAdapter {
  return {
    real: true,
    async send(message) {
      assertEgressAllowed("mailer", "socket");
      if (!opts.user || !opts.password) return { outcome: "failed", detail: "mail-credentials-missing" };
      const nodemailer = await import("nodemailer");
      const transport = nodemailer.createTransport({ ...SMTP_CONFIG, auth: { user: opts.user, pass: opts.password }, connectionTimeout: 15_000, socketTimeout: 30_000 });
      try {
        // 真正去连接、发信时才计入实际外呼（第四次审查 F19）。
        countEgress("mailer", "socket");
        const info = await transport.sendMail({ from: opts.user, to: message.to, subject: message.subject, text: message.text });
        const code = Number(/^(\d{3})/.exec(String(info.response ?? ""))?.[1] ?? "0");
        return { outcome: classifySmtp({ smtpCode: code }), detail: `smtp ${code}` };
      } catch (error) {
        const e = error as { responseCode?: number; code?: string };
        return { outcome: classifySmtp({ smtpCode: e.responseCode, timedOut: e.code === "ETIMEDOUT", dropped: e.code === "ECONNECTION" }), detail: e.code ?? "smtp-error" };
      } finally {
        transport.close();
      }
    },
  };
}
