import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ENV_VARS, renderEnvExample } from "./spec";
import { checkEnv } from "./validate";

describe(".env.example", () => {
  it("与 src/lib/env/spec.ts 一字不差（改变量先改 spec.ts，再重新生成）", () => {
    expect(readFileSync(".env.example", "utf8")).toBe(renderEnvExample());
  });
  it("每个变量都写明谁用、在哪、是否只给服务端、缺了怎样", () => {
    for (const v of ENV_VARS) {
      expect(v.who.length).toBeGreaterThan(3);
      expect(v.where.length).toBeGreaterThan(0);
      expect(v.missing.length).toBeGreaterThan(1);
    }
    expect(new Set(ENV_VARS.map((v) => v.name)).size).toBe(ENV_VARS.length);
  });
  it("没有以 NEXT_PUBLIC_ 开头的密钥变量", () => {
    for (const v of ENV_VARS.filter((x) => x.name.startsWith("NEXT_PUBLIC_"))) expect(v.serverOnly).toBe(false);
  });
});

describe("启动时的环境变量校验", () => {
  it("本机、预览里出现交易闸或交易密钥就拒绝启动", () => {
    expect(checkEnv({ VERCEL_ENV: "preview", ALLOW_MAINNET: "true" }).some((p) => p.fatal && p.name === "ALLOW_MAINNET")).toBe(true);
    expect(checkEnv({ BINANCE_TRADE_KEY: "x" }).some((p) => p.fatal)).toBe(true);
    expect(checkEnv({ RUNNER_ENV: "production", ALLOW_MAINNET: "true" }).some((p) => p.fatal)).toBe(false);
  });
  it("Vercel 上出现 runner 专用变量就拒绝启动", () => {
    expect(checkEnv({ VERCEL_ENV: "production", WORKER_LOCK_DATABASE_URL: "x" }).some((p) => p.fatal && p.name === "WORKER_LOCK_DATABASE_URL")).toBe(true);
    expect(checkEnv({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "manual-test", FOLLOW_TEST_PRIVY_USER_ID: "x" }).some((p) => p.fatal && p.name === "FOLLOW_TEST_PRIVY_USER_ID")).toBe(true);
  });
  // 地基修订 8 返修 F1（发起人 2027-01-01 决定）：PRIVY_APP_SECRET 网页服务端也要（核验本次操作认证），只许 Vercel Production 与 manual-test；别的预览、CI 照旧拒绝。
  it("PRIVY_APP_SECRET：Vercel Production、manual-test 预览、runner 可以有；别的预览拒绝启动", () => {
    const fatal = (env: Record<string, string>) => checkEnv(env).some((p) => p.fatal && p.name === "PRIVY_APP_SECRET");
    expect(fatal({ VERCEL_ENV: "production", AUTH_ADAPTER: "privy", PRIVY_APP_SECRET: "x" })).toBe(false);
    expect(fatal({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "manual-test", AUTH_ADAPTER: "privy", PRIVY_APP_SECRET: "x" })).toBe(false);
    expect(fatal({ RUNNER_ENV: "production", ADAPTER_MODE: "real", PRIVY_APP_SECRET: "x" })).toBe(false);
    expect(fatal({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "feature", PRIVY_APP_SECRET: "x" })).toBe(true);
    expect(fatal({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "integration", PRIVY_APP_SECRET: "x" })).toBe(true);
    expect(fatal({ VERCEL_ENV: "preview", PRIVY_APP_SECRET: "x" })).toBe(true);
    // 只给服务端：带 NEXT_PUBLIC_ 前缀照旧拒绝。
    expect(checkEnv({ VERCEL_ENV: "production", NEXT_PUBLIC_PRIVY_APP_SECRET: "x" }).some((p) => p.fatal && p.name === "NEXT_PUBLIC_PRIVY_APP_SECRET")).toBe(true);
  });
  it("密钥变量带 NEXT_PUBLIC_ 前缀就拒绝", () => {
    expect(checkEnv({ NEXT_PUBLIC_DEBUG_TOKEN: "x" }).some((p) => p.fatal && p.name === "NEXT_PUBLIC_DEBUG_TOKEN")).toBe(true);
  });
  it("ADAPTER_MODE=real 只给 runner", () => {
    expect(checkEnv({ VERCEL_ENV: "preview", ADAPTER_MODE: "real" }).some((p) => p.fatal)).toBe(true);
    expect(checkEnv({ RUNNER_ENV: "production", ADAPTER_MODE: "real" }).some((p) => p.fatal)).toBe(false);
  });
  it("LOCAL_DATABASE_ROLE 只许在本机", () => {
    expect(checkEnv({ VERCEL_ENV: "preview", LOCAL_DATABASE_ROLE: "on" }).some((p) => p.fatal)).toBe(true);
    expect(checkEnv({ LOCAL_DATABASE_ROLE: "on" }).some((p) => p.fatal)).toBe(false);
  });
  it("CI 和普通预览只许 mock：sandbox、privy 只给 manual-test（第四次审查 F26）", () => {
    const fatal = (env: Record<string, string>) => checkEnv(env).some((p) => p.fatal);
    expect(fatal({ CI: "true", ADAPTER_MODE: "sandbox" })).toBe(true);
    expect(fatal({ CI: "true", AUTH_ADAPTER: "privy" })).toBe(true);
    expect(fatal({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "feature", ADAPTER_MODE: "sandbox" })).toBe(true);
    expect(fatal({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "integration", ADAPTER_MODE: "sandbox" })).toBe(true);
    expect(fatal({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "feature", AUTH_ADAPTER: "privy" })).toBe(true);
    expect(fatal({ VERCEL_ENV: "preview", ADAPTER_MODE: "sandbox" })).toBe(true);
    expect(fatal({ VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "manual-test", ADAPTER_MODE: "sandbox", AUTH_ADAPTER: "privy" })).toBe(false);
    expect(fatal({ VERCEL_ENV: "production", AUTH_ADAPTER: "privy" })).toBe(false);
    expect(fatal({ CI: "true", ADAPTER_MODE: "mock", AUTH_ADAPTER: "mock" })).toBe(false);
    // 本机只提醒，不拒绝启动。
    expect(checkEnv({ ADAPTER_MODE: "sandbox" }).filter((p) => p.name === "ADAPTER_MODE").map((p) => p.fatal)).toEqual([false]);
  });
});
