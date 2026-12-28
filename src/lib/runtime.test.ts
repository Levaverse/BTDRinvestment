import { describe, expect, it } from "vitest";
import { deployEnv, isE2eScope, isKnownScope } from "./runtime";

describe("部署环境", () => {
  it("只看 VERCEL_ENV 与 RUNNER_ENV，不看 NODE_ENV", () => {
    expect(deployEnv({ VERCEL_ENV: "preview", NODE_ENV: "production" })).toBe("preview");
    expect(deployEnv({ VERCEL_ENV: "production" })).toBe("production");
    expect(deployEnv({ RUNNER_ENV: "production" })).toBe("production");
    expect(deployEnv({ NODE_ENV: "production" })).toBe("local");
  });
  it("范围只认 live 与 e2e- 开头", () => {
    expect(isKnownScope("live")).toBe(true);
    expect(isKnownScope("e2e-123-0-desktop-1-abcd")).toBe(true);
    expect(isKnownScope("prod")).toBe(false);
    expect(isE2eScope("e2e-")).toBe(false);
    expect(isE2eScope("live")).toBe(false);
  });
});
