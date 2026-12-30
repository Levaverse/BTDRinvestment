import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { Deferred } from "@/lib/runner/types";
import { effectiveMode, type AdapterName } from "./mode";

// 所有外呼经这里（plan 3.1"适配器"）：
//   - Mock 模式下任何外呼都抛错并计数，所以 CI 能证明真实外呼为零（foundation:no-egress）；
//   - 不自动重试（SDK 的自动重试一律关掉，我们也不重试）；
//   - 同一服务商统一限速：请求排队领取发送时刻，并发的请求也一个一个隔开；排队时按优先级（数小的先发）；
//   - 遇到 429 按返回的提示等待（秒数或 HTTP 日期），等待期间该服务商的请求抛 Deferred（任务记"推迟"，不算失败）；
//     排队中途来了新的 429，醒来后也重查；冷却截止时间在生产 runner 上写进本机状态文件，下一轮启动照样生效；
//   - 每轮记下各服务的实际请求数：真正发出去（发请求、建连接、子进程启动成功）时才计数。
// 不走 HTTP 的外呼（IMAP、SMTP、Codex 子进程）先经 assertEgressAllowed() 登记，Mock 模式下同样抛错并计数；真正连上或启动时再 countEgress()。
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

/** Mock 模式下挡住并计数（被挡的尝试）；真实模式什么都不记，等真正发出时再 countEgress()。 */
export function assertEgressAllowed(service: AdapterName, kind: "http" | "spawn" | "socket" = "http"): void {
  if (effectiveMode(service) !== "real") {
    counters.blocked[service] = (counters.blocked[service] ?? 0) + 1;
    if (kind === "spawn") counters.spawns += 1;
    throw new EgressBlockedError(service);
  }
}

/** 真正发出一次外呼（请求发出、连接建立前一刻、子进程启动成功）时计数。缺凭据、缺启动器而没发出的不计（第四次审查 F19）。 */
export function countEgress(service: AdapterName, kind: "http" | "spawn" | "socket" = "http"): void {
  counters.real[service] = (counters.real[service] ?? 0) + 1;
  if (kind === "spawn") counters.spawns += 1;
}

/** 先挡后计：只给"挡住之后马上就发出"的调用方用。 */
export function guardEgress(service: AdapterName, kind: "http" | "spawn" | "socket" = "http"): void {
  assertEgressAllowed(service, kind);
  countEgress(service, kind);
}

/**
 * bucket：限速与 429 冷却按服务商分开（第四次审查 F9：Tiingo 限频不能挡住 Alpaca 的下单参考价），默认就是适配器名。
 * priority：同一服务商排队时数小的先发（plan 3.1 币安只读额度：下单前检查 > 卖出 > 充值和付款核对 > 行情），默认 0。
 * return429：429 照样记冷却，但把响应交回调用方自己分类（Claude 的 enforced_spend_limit_reached 要通知发起人，CL-07）。
 */
export type HttpRequest = { method: "GET" | "POST" | "PUT" | "DELETE"; url: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; bucket?: string; priority?: number; return429?: boolean };
export type HttpResponse = { status: number; headers: Record<string, string>; text: string; timedOut?: boolean };

// ---- 429 冷却 ----
/** Retry-After 的上限：币安封 IP 最长 3 天；再长的按 3 天算，不让一个离谱的日期把服务永久挡住。 */
export const MAX_COOLDOWN_MS = 3 * 24 * 3600_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const cooldownUntil = new Map<string, number>();
let storeLoaded = false;
let storeOverride: string | null | undefined;

/** 冷却截止时间存在哪：RATE_LIMIT_STATE_FILE；没设时生产 runner（ADAPTER_MODE=real 且 RUNNER_ENV=production）用本机状态目录，其余只放内存。 */
function storePath(): string | null {
  if (storeOverride !== undefined) return storeOverride;
  if (process.env.RATE_LIMIT_STATE_FILE) return process.env.RATE_LIMIT_STATE_FILE;
  return process.env.ADAPTER_MODE === "real" && process.env.RUNNER_ENV === "production" ? "/var/lib/btdr-runner/rate-limits.json" : null;
}

function loadStore(): void {
  if (storeLoaded) return;
  storeLoaded = true;
  const path = storePath();
  if (!path) return;
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
    for (const [bucket, until] of Object.entries(saved as Record<string, unknown>)) {
      if (typeof until === "number" && Number.isFinite(until) && until > Date.now()) cooldownUntil.set(bucket, Math.max(until, cooldownUntil.get(bucket) ?? 0));
    }
  } catch {
    // 文件不在或读不出：当作没有冷却（第一轮）。
  }
}

function saveStore(): void {
  const path = storePath();
  if (!path) return;
  const now = Date.now();
  const live = Object.fromEntries([...cooldownUntil].filter(([, until]) => until > now));
  try {
    writeFileSync(path + ".tmp", JSON.stringify(live), { mode: 0o600 });
    renameSync(path + ".tmp", path);
  } catch {
    // 写不进去时内存里的冷却照样生效；下一轮读不到就按没有冷却处理。
  }
}

/** Retry-After：整数秒，或 HTTP 日期；都读不出按 60 秒（第四次审查 F8：日期不再降成 60 秒）。 */
export function retryAfterMs(header: string | undefined, now = Date.now()): number {
  const v = (header ?? "").trim();
  if (/^\d+$/.test(v)) return Math.min(Number(v) * 1000, MAX_COOLDOWN_MS);
  if (v !== "") {
    const at = Date.parse(v);
    if (Number.isFinite(at)) return Math.min(Math.max(0, at - now), MAX_COOLDOWN_MS);
  }
  return DEFAULT_COOLDOWN_MS;
}

/** 给某个服务商设冷却（429 的提示，或币安 HTTP 200 带 -1003 的五分钟，BN-19）。只延长，不缩短。 */
export function coolDown(bucket: string, ms: number): void {
  loadStore();
  const until = Date.now() + Math.min(Math.max(0, ms), MAX_COOLDOWN_MS);
  if (until > (cooldownUntil.get(bucket) ?? 0)) cooldownUntil.set(bucket, until);
  saveStore();
}

export function coolingDown(bucket: string): boolean {
  loadStore();
  return Date.now() < (cooldownUntil.get(bucket) ?? 0);
}

// ---- 统一限速：排队领取发送时刻 ----
// 间隔按"真正发出"的时刻算：拿到发送时刻的请求调过 fetch（或因冷却不发）之后才记时刻、放下一个，
// 不按放行的时刻算（放行到发出之间还要读冷却文件、拼请求，负载下卡一下时两次发出会挨得比间隔还近）。
type Waiter = { priority: number; seq: number; go: () => void };
type Queue = { waiters: Waiter[]; timer: ReturnType<typeof setTimeout> | null; busy: boolean };
const queues = new Map<string, Queue>();
let seq = 0;

function pump(bucket: string, gap: number): void {
  const q = queues.get(bucket);
  if (!q || q.timer || q.busy || q.waiters.length === 0) return;
  const wait = (lastCall.get(bucket) ?? -Infinity) + gap - Date.now();
  if (wait > 0) {
    q.timer = setTimeout(() => {
      q.timer = null;
      pump(bucket, gap);
    }, wait);
    return;
  }
  const next = q.waiters.shift() as Waiter;
  q.busy = true;
  next.go();
}

/** 排队等到这个服务商的下一个发送时刻（同一时刻只放一个，按优先级，同级先来先发）。拿到以后必须调 releaseSlot。 */
function takeSlot(bucket: string, gap: number, priority: number): Promise<void> {
  if (!queues.has(bucket)) queues.set(bucket, { waiters: [], timer: null, busy: false });
  const q = queues.get(bucket) as Queue;
  return new Promise<void>((resolve) => {
    q.waiters.push({ priority, seq: seq++, go: resolve });
    q.waiters.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    pump(bucket, gap);
  });
}

/** 发出（sent=true，记下这一刻）或决定不发之后，放下一个。 */
function releaseSlot(bucket: string, gap: number, sent: boolean): void {
  if (sent) lastCall.set(bucket, Date.now());
  const q = queues.get(bucket);
  if (!q) return;
  q.busy = false;
  pump(bucket, gap);
}

export async function request(service: AdapterName, req: HttpRequest): Promise<HttpResponse> {
  const bucket = req.bucket ?? service;
  if (coolingDown(bucket)) throw new Deferred(`${bucket} rate-limited`);
  assertEgressAllowed(service, "http");
  const gap = MIN_INTERVAL_MS[service] ?? 0;
  await takeSlot(bucket, gap, req.priority ?? 0);
  let sending = false;
  let pending: Promise<Response>;
  try {
    // 排队时别的请求收到了 429：醒来重查，不发（第四次审查 F7）。
    if (coolingDown(bucket)) throw new Deferred(`${bucket} rate-limited`);
    countEgress(service, "http");
    sending = true;
    pending = fetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: "manual", signal: AbortSignal.timeout(req.timeoutMs ?? 15_000) });
  } finally {
    // fetch 调用返回之后才记发送时刻、放下一个：调用前后的准备与负载下的卡顿都算在这一次之内，
    // 下一个只会更晚，不会因为时刻记早了而挨得比间隔还近（E1b 第二轮收尾：负载下实测 436 毫秒）。
    releaseSlot(bucket, gap, sending);
  }
  let response: Response;
  try {
    response = await pending;
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return { status: 0, headers: {}, text: "", timedOut: true };
    throw error;
  }
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => (headers[k] = v));
  const text = await response.text();
  if (response.status === 429) {
    coolDown(bucket, retryAfterMs(headers["retry-after"]));
    if (req.return429) return { status: response.status, headers, text };
    throw new Deferred(`${bucket} rate-limited`);
  }
  return { status: response.status, headers, text };
}

/** 只给测试用：清掉冷却、发送时刻与排队；store 传路径或 null 改冷却文件（undefined 恢复默认）。 */
export function resetHttpState(opts: { store?: string | null } = {}): void {
  cooldownUntil.clear();
  lastCall.clear();
  for (const q of queues.values()) if (q.timer) clearTimeout(q.timer);
  queues.clear();
  storeOverride = "store" in opts ? opts.store : undefined;
  storeLoaded = false;
}
