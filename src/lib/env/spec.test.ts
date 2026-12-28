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
    expect(checkEnv({ VERCEL_ENV: "production", PRIVY_APP_SECRET: "x" }).some((p) => p.fatal)).toBe(true);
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
});
