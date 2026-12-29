import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

// 浏览器外呼护栏（plan 3.1"写入型测试只打测试目标"）：发往 Privy、公链服务商和其他真实服务商的请求在发出之前就拦下（route.abort），
// 记进本轮共用的标记文件；之后每个用例开始前读标记，有记录就直接失败，等于整轮中止。global-setup 开跑前清掉上一轮的标记。
export const FORBIDDEN_HOSTS = /(^|\.)(privy\.io|privy\.systems|alchemy\.com|g\.alchemy\.com|infura\.io|binance\.com|sec\.gov|tiingo\.com|alpaca\.markets|anthropic\.com)$/;

export function forbiddenHost(url: string): string | null {
  try {
    const host = new URL(url).hostname;
    return FORBIDDEN_HOSTS.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** 本轮的标记文件：各 worker 共用（同一个工作目录）；可以用 E2E_EGRESS_MARKER 指到别处。 */
export const egressMarker = (): string => process.env.E2E_EGRESS_MARKER ?? join(process.cwd(), "test-results", ".egress-guard-hits");

export function recordedHits(marker: string): string[] {
  if (!existsSync(marker)) return [];
  return readFileSync(marker, "utf8").split("\n").filter(Boolean);
}

export function resetMarker(marker: string): void {
  rmSync(marker, { force: true });
}

export type RouteLike = { request(): { url(): string }; abort(errorCode?: string): Promise<void>; fallback(): Promise<void> };

/** 路由处理：命中就记下并中止请求（不发出），返回主机名；其余交给后面的处理（fallback）。 */
export async function guardRoute(route: RouteLike, marker: string): Promise<string | null> {
  const host = forbiddenHost(route.request().url());
  if (!host) {
    await route.fallback();
    return null;
  }
  recordHit(marker, host);
  await route.abort("blockedbyclient");
  return host;
}

export function recordHit(marker: string, host: string): void {
  mkdirSync(dirname(marker), { recursive: true });
  appendFileSync(marker, `${host}\n`);
}

/** WebSocket 地址按同一张主机名单判断。 */
export const forbiddenSocketHost = (url: string): string | null => forbiddenHost(url.replace(/^ws(s?):/, "http$1:"));
