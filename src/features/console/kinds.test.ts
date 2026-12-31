import { describe, expect, it } from "vitest";
import { CONSOLE_EXECUTES, needsCode } from "./kinds";

describe("指令种类", () => {
  it("稍后、拒绝、暂停不要动态码，其余要", () => {
    expect(needsCode("pause")).toBe(false);
    expect(needsCode("later")).toBe(false);
    expect(needsCode("reject")).toBe(false);
    expect(needsCode("resume")).toBe(true);
    expect(needsCode("sell")).toBe(true);
    expect(needsCode("approve-follower")).toBe(true);
  });
  it("console.commands 只执行归 console 的指令，跟投类留给 follow.commands", () => {
    expect([...CONSOLE_EXECUTES].sort()).toEqual(["later", "manual-sell", "pause", "reject", "resume", "sell"]);
  });
});
