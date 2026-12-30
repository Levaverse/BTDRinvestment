import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Deferred } from "@/lib/runner/types";
import { coolDown, coolingDown, egressCountsSince, egressSnapshot, MIN_INTERVAL_MS, request, resetHttpState, retryAfterMs } from "./http";
import { createRealInbox } from "./inbox";
import { createLlm, realCodexRunner } from "./llm";
import { createRealMailer } from "./mailer";
import { realTransport } from "./transport";

// 传输层（第四次审查 F7、F8、F9、F11、F19、F20）。传输层只在真实模式下才会走到 fetch，
// 所以这里把 fetch 换成本地的假实现、把冷却文件指到临时目录再切到真实模式：没有任何请求离开本机。
let dir = "";
let sent: Array<{ url: string; at: number }> = [];
const fake = (respond: (url: string) => Response | Promise<Response>) =>
  vi.stubGlobal("fetch", async (url: string) => {
    sent.push({ url, at: Date.now() });
    return respond(url);
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "btdr-http-"));
  sent = [];
  resetHttpState({ store: join(dir, "rate-limits.json") });
  vi.stubEnv("ADAPTER_MODE", "real");
  vi.stubEnv("RUNNER_ENV", "production");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetHttpState();
  rmSync(dir, { recursive: true, force: true });
});

const get = (service: "edgar" | "exchange" | "market" | "chain", extra: Partial<Parameters<typeof request>[1]> = {}) => request(service, { method: "GET", url: `https://${service}.invalid/x`, ...extra });

describe("统一限速（F7）", () => {
  // 假时钟（只换 setTimeout 与 Date）：间隔不受机器负载影响，断言按 MIN_INTERVAL_MS 原值，不留余量。
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
  afterEach(() => vi.useRealTimers());
  const settle = async <T>(pending: Promise<T>, ms: number): Promise<T> => {
    pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(ms);
    return pending;
  };
  const gaps = () => sent.slice(1).map((s, i) => s.at - (sent[i] as { at: number }).at);

  it("并发的请求也按最小间隔一个一个发出（EDGAR 每秒最多 2 次）", async () => {
    fake(() => new Response("{}"));
    await get("edgar");
    await settle(Promise.all([get("edgar"), get("edgar")]), 2_000);
    expect(sent).toHaveLength(3);
    for (const gap of gaps()) expect(gap).toBeGreaterThanOrEqual(MIN_INTERVAL_MS.edgar as number);
  });
  it("拿到发送时刻到真正发出之间卡了一下（负载下）：下一个仍从真正发出的时刻起隔满间隔", async () => {
    // 第 2 个请求发出前卡 80 毫秒（同步占住线程，计时器不会提前触发）。间隔若从放行时记起，第 2、3 个只隔 420 毫秒。
    const stall = vi.fn(() => vi.advanceTimersByTime(80));
    vi.stubGlobal("fetch", async (url: string) => {
      if (sent.length === 1) stall();
      sent.push({ url, at: Date.now() });
      return new Response("{}");
    });
    await get("edgar");
    await settle(Promise.all([get("edgar"), get("edgar")]), 2_000);
    expect(stall).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(3);
    for (const gap of gaps()) expect(gap).toBeGreaterThanOrEqual(MIN_INTERVAL_MS.edgar as number);
  });
  it("排队时别的请求收到 429：醒来后重查冷却，不再发出", async () => {
    fake(() => new Response("", { status: 429, headers: { "Retry-After": "60" } }));
    const results = await settle(Promise.allSettled([get("edgar"), get("edgar")]), 2_000);
    expect(results.map((r) => r.status === "rejected" && r.reason instanceof Deferred)).toEqual([true, true]);
    expect(sent).toHaveLength(1);
  });
});

describe("429 的等待（F8）", () => {
  it("Retry-After 是 HTTP 日期时按那个时刻等，不降成 60 秒；秒数照旧；读不出按 60 秒", () => {
    const now = Date.parse("2027-01-05T15:00:00Z");
    expect(retryAfterMs(new Date(now + 180_000).toUTCString(), now)).toBe(180_000);
    expect(retryAfterMs("120", now)).toBe(120_000);
    expect(retryAfterMs("soon", now)).toBe(60_000);
    expect(retryAfterMs(undefined, now)).toBe(60_000);
    expect(retryAfterMs(new Date(now - 5_000).toUTCString(), now)).toBe(0);
  });
  it("日期型 Retry-After 过了 61 秒仍在冷却", async () => {
    let now = Date.parse("2027-01-05T15:00:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    fake(() => new Response("", { status: 429, headers: { "Retry-After": new Date(now + 180_000).toUTCString() } }));
    await expect(get("chain")).rejects.toBeInstanceOf(Deferred);
    now += 61_000;
    await expect(get("chain")).rejects.toBeInstanceOf(Deferred);
    expect(sent).toHaveLength(1);
    vi.restoreAllMocks();
  });
  it("冷却截止时间写进状态文件；下一轮（新进程、内存清空）读回来照样生效，过期的不留", () => {
    const store = join(dir, "rate-limits.json");
    coolDown("chain", 180_000);
    coolDown("edgar", 0);
    expect(Object.keys(JSON.parse(readFileSync(store, "utf8")) as Record<string, number>)).toEqual(["chain"]);
    resetHttpState({ store });
    expect(coolingDown("chain")).toBe(true);
    expect(coolingDown("edgar")).toBe(false);
  });
  it("跨轮（a1 F25 与 a2 F8 统一按状态文件）：Retry-After 两小时，下一轮新进程过了 10 分钟仍不发出；过了截止时刻再发", async () => {
    const store = join(dir, "rate-limits.json");
    let now = Date.parse("2027-01-05T15:00:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    fake(() => new Response("", { status: 429, headers: { "Retry-After": "7200" } }));
    await expect(get("edgar")).rejects.toBeInstanceOf(Deferred);
    // runner 每轮一个新进程：内存清空，只剩状态文件。
    now += 10 * 60_000;
    resetHttpState({ store });
    await expect(get("edgar")).rejects.toBeInstanceOf(Deferred);
    expect(sent).toHaveLength(1);
    now += 2 * 3_600_000;
    resetHttpState({ store });
    fake(() => new Response("{}"));
    await expect(get("edgar")).resolves.toMatchObject({ status: 200 });
    expect(sent).toHaveLength(2);
    vi.restoreAllMocks();
  });
});

describe("按服务商分开冷却（F9）与优先级（F11）", () => {
  it("Tiingo 的 429 不挡 Alpaca", async () => {
    fake((url) => (url.includes("tiingo") ? new Response("", { status: 429, headers: { "Retry-After": "60" } }) : new Response("{}")));
    await expect(request("market", { method: "GET", url: "https://tiingo.invalid/x", bucket: "market:tiingo" })).rejects.toBeInstanceOf(Deferred);
    await expect(request("market", { method: "GET", url: "https://alpaca.invalid/x", bucket: "market:alpaca" })).resolves.toMatchObject({ status: 200 });
    await expect(request("market", { method: "GET", url: "https://tiingo.invalid/y", bucket: "market:tiingo" })).rejects.toBeInstanceOf(Deferred);
    expect(sent.map((s) => s.url)).toEqual(["https://tiingo.invalid/x", "https://alpaca.invalid/x"]);
  });
  it("排队时数小的先发：下单前检查 0 > 卖出 1 > 充值核对 2 > 行情 3，同级先来先发", async () => {
    fake(() => new Response("{}"));
    await get("exchange", { url: "https://exchange.invalid/warm" });
    await Promise.all([
      get("exchange", { url: "https://exchange.invalid/market", priority: 3 }),
      get("exchange", { url: "https://exchange.invalid/deposit", priority: 2 }),
      get("exchange", { url: "https://exchange.invalid/pre-order", priority: 0 }),
      get("exchange", { url: "https://exchange.invalid/sell", priority: 1 }),
      get("exchange", { url: "https://exchange.invalid/pre-order-2", priority: 0 }),
    ]);
    expect(sent.map((s) => s.url.split("/").pop())).toEqual(["warm", "pre-order", "pre-order-2", "sell", "deposit", "market"]);
  });
});

describe("实际请求数的口径（F19）", () => {
  it("冷却中被挡下、缺邮箱凭据、缺 Codex 启动器、启动器不存在：都没有发出，不计为实际外呼", async () => {
    fake(() => new Response("{}"));
    const before = egressSnapshot();
    coolDown("edgar", 60_000);
    await expect(get("edgar")).rejects.toBeInstanceOf(Deferred);
    expect(await createRealInbox({}).fetchSince(new Date())).toEqual({ ok: false, reason: "mail-credentials-missing" });
    expect((await createRealMailer({}).send({ to: "owner@example.com", subject: "s", text: "t" })).outcome).toBe("failed");
    expect((await realCodexRunner(undefined)([], "", join(dir, "o.json"), dir)).exitCode).toBeNull();
    expect((await realCodexRunner("/__btdr_test_nonexistent__/launcher")([], "", join(dir, "o.json"), dir)).exitCode).toBeNull();
    expect(egressCountsSince(before).real).toEqual({});
    expect(sent).toHaveLength(0);
  });
  it("真正发出的 HTTP 请求照常计数", async () => {
    fake(() => new Response("{}"));
    const before = egressSnapshot();
    await get("edgar");
    expect(egressCountsSince(before).real).toEqual({ edgar: 1 });
  });
});

describe("Claude 的 429（F20，CL-07）", () => {
  const llm = () => createLlm({ real: true, anthropicKey: "test-only", claude: realTransport("llm"), codex: async () => { throw new Error("unexpected"); } });
  const ask = () => llm().extract({ provider: "claude", accession: "a", prompt: { system: "", user: "" }, schema: z.object({}), callsSoFar: 0 });
  it("花费到上限：交回分类结果，不重试、通知发起人", async () => {
    fake(() => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "synthetic", details: { error_code: "enforced_spend_limit_reached" } } }), { status: 429 }));
    expect(await ask()).toEqual({ ok: false, reason: "spend-limit", retryable: false, notifyOwner: true });
  });
  it("普通 429：照限速规则推迟", async () => {
    fake(() => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "synthetic" } }), { status: 429, headers: { "Retry-After": "30" } }));
    await expect(ask()).rejects.toBeInstanceOf(Deferred);
    expect(coolingDown("llm")).toBe(true);
  });
});
