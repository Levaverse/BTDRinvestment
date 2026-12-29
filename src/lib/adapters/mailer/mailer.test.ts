import { describe, expect, it } from "vitest";
import { classifySmtp } from "./index";

// 第四次审查 F18（GM-01、plan 4.7）：服务器明确回了 4xx、5xx 就是明确失败，哪怕同时报了断连。
describe("SMTP 结果分类（F18）", () => {
  it("EHLO 阶段的 421 同时带 ECONNECTION：明确失败（计入连续失败）", () => {
    expect(classifySmtp({ smtpCode: 421, dropped: true })).toBe("failed");
    expect(classifySmtp({ smtpCode: 535, dropped: true })).toBe("failed");
    expect(classifySmtp({ smtpCode: 450, timedOut: true })).toBe("failed");
  });
  it("没有回码的断连、超时：结果不明；250：已发出", () => {
    expect(classifySmtp({ dropped: true })).toBe("unknown");
    expect(classifySmtp({ timedOut: true })).toBe("unknown");
    expect(classifySmtp({ smtpCode: 250 })).toBe("sent");
    expect(classifySmtp({})).toBe("unknown");
  });
});
