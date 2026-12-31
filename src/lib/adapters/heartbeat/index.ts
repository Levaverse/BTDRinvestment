import type { Transport } from "../transport";

// 心跳适配器（W-18、HC-01 到 HC-06）。Healthchecks 对错误地址也返回 200，所以正文必须正好是 OK。
export type HeartbeatAdapter = { readonly real: boolean; ping(kind: "ok" | "fail"): Promise<{ delivered: boolean; reason: string | null }> };

/** HC-01、HC-02：只有 200 且正文正好是 OK 才算送到；"OK (not found)"、"OK (rate limited)" 都不算。 */
export function heartbeatDelivered(status: number, body: string): boolean {
  return status === 200 && body === "OK";
}

/** HC-03：任务失败时发到地址后加 /fail。 */
export function heartbeatUrl(base: string, kind: "ok" | "fail"): string {
  return kind === "fail" ? base.replace(/\/+$/, "") + "/fail" : base;
}

/** HC-04、HC-06：时区明写 America/New_York、宽限 90 分钟；告警渠道有邮件就算齐备。 */
export function validCheckConfig(c: { schedule: string; tz: string; graceSeconds: number; channels?: string[] }): boolean {
  return c.tz === "America/New_York" && c.graceSeconds === 5400 && /^[\d*/,-]+( [\d*/,-]+){4}$/.test(c.schedule) && (c.channels === undefined || c.channels.includes("email"));
}

/** HC-05：还没收到过心跳（status new）不算正常，先发一次再确认变绿。 */
export const checkHealthy = (c: { status: string; lastPing: string | null }): boolean => c.status === "up" && c.lastPing !== null;

export function createHeartbeat(transport: Transport, opts: { real: boolean; url?: string }): HeartbeatAdapter {
  return {
    real: opts.real,
    async ping(kind) {
      if (opts.real && !opts.url) return { delivered: false, reason: "heartbeat-url-missing" };
      const url = heartbeatUrl(opts.url ?? "https://hc-ping.example.invalid/mock", kind);
      const res = await transport({ key: `GET heartbeat ${kind}`, method: "GET", url, timeoutMs: 10_000 });
      if (res.timedOut) return { delivered: false, reason: "timeout" };
      const ok = heartbeatDelivered(res.status, res.text);
      return { delivered: ok, reason: ok ? null : `body:${res.text.slice(0, 40)}` };
    },
  };
}
