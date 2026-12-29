import { Deferred } from "@/lib/runner/types";
import { effectiveMode, type AdapterName } from "./mode";

// 所有外呼经这里（plan 3.1"适配器"）：
//   - Mock 模式下任何外呼都抛错并计数，所以 CI 能证明真实外呼为零（foundation:no-egress）；
//   - 不自动重试（SDK 的自动重试一律关掉，我们也不重试）；
//   - 同一服务统一限速；遇到 429 按返回的提示等待，等待期间该服务的请求抛 Deferred（任务记"推迟"，不算失败）；
//   - 每轮记下各服务的实际请求数。
// 不走 HTTP 的外呼（IMAP、SMTP、Codex 子进程）也先经 guardEgress() 登记，Mock 模式下同样抛错并计数。
export class EgressBlockedError extends Error {
  readonly service: AdapterName;
  constructor(service: AdapterName) {
    super(`mock 模式下不允许真实外呼：${service}`);
    this.service = service;
    this.name = "EgressBlockedError";
  }
}

type Counters = { blocked: Record<string, number>; real: Record<string, number>; spawns: number };
const counters: Counters = { blocked: {}, real: {}, spawns: 0 };
const blockedUntil = new Map<string, number>();
const lastCall = new Map<string, number>();

/** 每个服务两次请求之间最少隔多少毫秒（SEC 限到每秒 2 次）。 */
export const MIN_INTERVAL_MS: Partial<Record<AdapterName, number>> = { edgar: 500, exchange: 300, market: 300, chain: 200, privy: 200, llm: 0, heartbeat: 1000 };

export function egressSnapshot(): Counters {
  return { blocked: { ...counters.blocked }, real: { ...counters.real }, spawns: counters.spawns };
}

/** 真实外呼（含被挡下的尝试）总数：Mock 运行里必须为 0 个真实、0 个被挡。 */
export function egressAttemptsSince(before: Counters): { real: number; blocked: number; spawns: number } {
  const now = egressSnapshot();
  const sum = (a: Record<string, number>, b: Record<string, number>) => Object.keys(a).reduce((acc, k) => acc + (a[k] ?? 0) - (b[k] ?? 0), 0);
  return { real: sum(now.real, before.real), blocked: sum(now.blocked, before.blocked), spawns: now.spawns - before.spawns };
}

/** 从某个快照起，各服务的实际请求数与被挡下的次数（plan 3.1"每轮记下各服务的实际请求数"）。只列有数的服务。 */
export function egressCountsSince(before: Counters): { real: Record<string, number>; blocked: Record<string, number> } {
  const now = egressSnapshot();
  const diff = (a: Record<string, number>, b: Record<string, number>) => Object.fromEntries(Object.keys(a).map((k) => [k, (a[k] ?? 0) - (b[k] ?? 0)]).filter(([, n]) => (n as number) > 0));
  return { real: diff(now.real, before.real), blocked: diff(now.blocked, before.blocked) };
}

export function guardEgress(service: AdapterName, kind: "http" | "spawn" | "socket" = "http"): void {
  if (effectiveMode(service) !== "real") {
    counters.blocked[service] = (counters.blocked[service] ?? 0) + 1;
    if (kind === "spawn") counters.spawns += 1;
    throw new EgressBlockedError(service);
  }
  counters.real[service] = (counters.real[service] ?? 0) + 1;
  if (kind === "spawn") counters.spawns += 1;
}

export type HttpRequest = { method: "GET" | "POST" | "PUT" | "DELETE"; url: string; headers?: Record<string, string>; body?: string; timeoutMs?: number };
export type HttpResponse = { status: number; headers: Record<string, string>; text: string; timedOut?: boolean };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function request(service: AdapterName, req: HttpRequest): Promise<HttpResponse> {
  const until = blockedUntil.get(service) ?? 0;
  if (Date.now() < until) throw new Deferred(`${service} rate-limited`);
  guardEgress(service, "http");
  const gap = MIN_INTERVAL_MS[service] ?? 0;
  const wait = (lastCall.get(service) ?? 0) + gap - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall.set(service, Date.now());
  let response: Response;
  try {
    response = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: "manual", signal: AbortSignal.timeout(req.timeoutMs ?? 15_000) });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return { status: 0, headers: {}, text: "", timedOut: true };
    throw error;
  }
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => (headers[k] = v));
  const text = await response.text();
  if (response.status === 429) {
    const retry = Number(headers["retry-after"] ?? "60");
    blockedUntil.set(service, Date.now() + (Number.isFinite(retry) ? retry : 60) * 1000);
    throw new Deferred(`${service} rate-limited`);
  }
  return { status: response.status, headers, text };
}

/** 只给测试用。 */
export function resetHttpState(): void {
  blockedUntil.clear();
  lastCall.clear();
}
