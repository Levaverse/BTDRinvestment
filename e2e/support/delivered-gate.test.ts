import { describe, expect, it } from "vitest";
import { ALWAYS_RUN, caseIdOf, shouldSkip } from "./delivered-gate";

// 第七轮审查 F4：地基的 spec 也受交付开关管（更严清单 S3），只有首页健康始终运行（附录 B.4）。
describe("交付开关的判定", () => {
  it("开关打开：哪条都不跳过", () => {
    for (const m of ["foundation", "console", "prices"]) expect(shouldSkip(m, true, `${m}:x 标题`)).toBe(false);
  });
  it("地基开关关着：首页健康照跑，其余地基用例跳过", () => {
    expect(shouldSkip("foundation", false, "foundation:home-health 以发起人身份登录后打开预览首页")).toBe(false);
    expect(shouldSkip("foundation", false, "foundation:login-owner 预览登录页三种身份")).toBe(true);
    expect(shouldSkip("foundation", false, "foundation:home-health-extra 不是同一个编号")).toBe(true);
  });
  it("业务板块开关关着：整份跳过，没有例外；也借不到地基的例外", () => {
    expect(shouldSkip("console", false, "console:auth 没登录")).toBe(true);
    expect(shouldSkip("console", false, "foundation:home-health 写在别的 spec 里")).toBe(true);
  });
  it("名单只有地基的首页健康，而且改不了", () => {
    expect(ALWAYS_RUN).toEqual({ foundation: ["foundation:home-health"] });
    expect(Object.isFrozen(ALWAYS_RUN) && Object.isFrozen(ALWAYS_RUN.foundation)).toBe(true);
  });
  it("编号取标题第一个空白之前的部分", () => {
    expect(caseIdOf("  foundation:home-health  以发起人")).toBe("foundation:home-health");
  });
});
