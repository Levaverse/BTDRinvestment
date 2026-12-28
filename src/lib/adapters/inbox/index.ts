import { guardEgress } from "../http";

// 收信适配器（W-16、GM-05、GM-06）：IMAP 读专用邮箱。IR 邮件只用来提醒"可能有新披露"，不作为买卖依据；发件人可以伪造。
export type InboxMessage = { messageId: string; from: string; subject: string; receivedAt: string };
export type InboxHint = { kind: "ir-hint" | "bounce"; messageId: string; subject: string };

export type InboxAdapter = { readonly real: boolean; fetchSince(since: Date): Promise<{ ok: true; messages: InboxMessage[] } | { ok: false; reason: string }> };

export const IMAP_CONFIG = { host: "imap.gmail.com", port: 993, secure: true, logoutAfterRead: true } as const;

/** GM-05：只接受 993 直接加密；用完就断开。 */
export function validImapConfig(c: { host: string; port: number; secure: boolean; logoutAfterRead?: boolean }): boolean {
  return c.host === "imap.gmail.com" && c.port === 993 && c.secure === true && c.logoutAfterRead === true;
}

/** GM-04、GM-06：退信改记失败；其余只当"可能有新披露"的提醒，内容（哪怕写着买入）不改变任何结论。 */
export function classifyMessage(m: Pick<InboxMessage, "messageId" | "from" | "subject">): InboxHint {
  const bounce = /mailer-daemon|postmaster/i.test(m.from) || /delivery (status notification|failure)|undeliverable/i.test(m.subject);
  return { kind: bounce ? "bounce" : "ir-hint", messageId: m.messageId, subject: m.subject.slice(0, 200) };
}

export function createMockInbox(messages: InboxMessage[]): InboxAdapter {
  return { real: false, fetchSince: async (since) => ({ ok: true, messages: messages.filter((m) => new Date(m.receivedAt) >= since) }) };
}

export function createRealInbox(opts: { user?: string; password?: string }): InboxAdapter {
  return {
    real: true,
    async fetchSince(since) {
      guardEgress("inbox", "socket");
      if (!opts.user || !opts.password) return { ok: false, reason: "mail-credentials-missing" };
      const { ImapFlow } = await import("imapflow");
      const client = new ImapFlow({ ...IMAP_CONFIG, auth: { user: opts.user, pass: opts.password }, logger: false });
      const messages: InboxMessage[] = [];
      try {
        await client.connect();
        const lock = await client.getMailboxLock("INBOX");
        try {
          for await (const msg of client.fetch({ since }, { envelope: true, internalDate: true })) {
            const env = msg.envelope;
            const received = msg.internalDate instanceof Date ? msg.internalDate : new Date(String(msg.internalDate ?? ""));
            messages.push({ messageId: env?.messageId ?? `uid-${msg.uid}`, from: env?.from?.[0]?.address ?? "", subject: env?.subject ?? "", receivedAt: received.toISOString() });
          }
        } finally {
          lock.release();
        }
        return { ok: true, messages };
      } catch {
        return { ok: false, reason: "imap-failed" };
      } finally {
        await client.logout().catch(() => undefined);
      }
    },
  };
}
