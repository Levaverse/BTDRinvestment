import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { forbiddenHost, forbiddenSocketHost, guardRoute, recordedHits, resetMarker, type RouteLike } from "./egress";

// 审查返修 R1-F16：外呼在发出之前拦下（abort），并让本轮后面的用例都失败。
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const marker = () => {
  const d = mkdtempSync(join(tmpdir(), "egress-"));
  dirs.push(d);
  return join(d, "sub", "hits");
};
const route = (url: string) => {
  const calls: string[] = [];
  const r: RouteLike = { request: () => ({ url: () => url }), abort: async (code) => void calls.push(`abort:${code ?? ""}`), fallback: async () => void calls.push("fallback") };
  return { r, calls };
};

describe("浏览器外呼护栏", () => {
  it("发往 Privy、公链服务商的请求被中止、不发出，并记进本轮标记", async () => {
    const m = marker();
    for (const url of ["https://auth.privy.io/api/v1/sessions", "https://base-mainnet.g.alchemy.com/v2/x"]) {
      const { r, calls } = route(url);
      expect(await guardRoute(r, m)).not.toBeNull();
      expect(calls).toEqual(["abort:blockedbyclient"]);
    }
    expect(recordedHits(m)).toEqual(["auth.privy.io", "base-mainnet.g.alchemy.com"]);
    resetMarker(m);
    expect(recordedHits(m)).toEqual([]);
  });
  it("别的请求照常放行，不记标记", async () => {
    const m = marker();
    const { r, calls } = route("http://localhost:3000/api/health");
    expect(await guardRoute(r, m)).toBeNull();
    expect(calls).toEqual(["fallback"]);
    expect(recordedHits(m)).toEqual([]);
  });
  it("只认主机名，不被路径或查询串里的字样骗", () => {
    expect(forbiddenHost("https://example.com/privy.io?x=alchemy.com")).toBeNull();
    expect(forbiddenHost("https://evilprivy.io/")).toBeNull();
    expect(forbiddenHost("data:text/plain,x")).toBeNull();
    expect(forbiddenSocketHost("wss://relay.privy.io/socket")).toBe("relay.privy.io");
    expect(forbiddenSocketHost("ws://localhost:3000/_next/webpack-hmr")).toBeNull();
  });
});
