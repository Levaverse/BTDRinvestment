import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { readMailbox, type ImapClient } from "./index";

// 第四次审查 F17：连接建立后的异步传输故障（error 事件）不能终止 runner，要按读信失败返回。
class FakeImap extends EventEmitter {
  loggedOut = false;
  constructor(private readonly failAt: "lock" | "fetch" | "none", private readonly messages: number) {
    super();
  }
  async connect() {}
  async getMailboxLock() {
    if (this.failAt === "lock") queueMicrotask(() => this.emit("error", new Error("synthetic socket reset")));
    return { release() {} };
  }
  async *fetch() {
    for (let i = 0; i < this.messages; i++) {
      if (this.failAt === "fetch" && i === 1) this.emit("error", new Error("synthetic socket reset"));
      yield { uid: i, envelope: { messageId: `<m${i}@example.com>`, from: [{ address: "ir@example.com" }], subject: `s${i}` }, internalDate: new Date("2027-01-05T15:00:00Z") };
    }
  }
  async logout() {
    this.loggedOut = true;
  }
}

describe("IMAP 的 error 事件（F17）", () => {
  it("拿到信箱锁后连接出错：读信失败，进程不退出，照样断开", async () => {
    const client = new FakeImap("lock", 0);
    expect(await readMailbox(client as unknown as ImapClient, new Date(0))).toEqual({ ok: false, reason: "imap-failed" });
    expect(client.loggedOut).toBe(true);
  });
  it("读到一半连接出错：不把半截结果当成功", async () => {
    expect(await readMailbox(new FakeImap("fetch", 3) as unknown as ImapClient, new Date(0))).toEqual({ ok: false, reason: "imap-failed" });
  });
  it("没出错：照常返回", async () => {
    const r = await readMailbox(new FakeImap("none", 2) as unknown as ImapClient, new Date(0));
    expect(r.ok && r.messages.map((m) => m.messageId)).toEqual(["<m0@example.com>", "<m1@example.com>"]);
  });
});
