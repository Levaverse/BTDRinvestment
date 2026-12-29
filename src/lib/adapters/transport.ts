import { request, type HttpRequest, type HttpResponse } from "./http";
import type { AdapterName } from "./mode";

// 适配器只认这一个传输接口：真实实现经 http.ts 外呼；Mock 按场景脚本返回与真实接口同形状的原始响应，
// 再由同一套解析函数解析（plan 3.1：解析和 Mock 共用 C4 补的合成样例）。
export type Transport = (req: HttpRequest & { key: string }) => Promise<HttpResponse>;

export const realTransport = (service: AdapterName): Transport => (req) => request(service, req);

/** 脚本里的一条响应：http 默认 200；body 转成 JSON 文本，rawBody 原样；timeout 表示请求超时（结果不明）；from 表示从这个时刻起才返回它。 */
export type ScriptedResponse = { http?: number; body?: unknown; rawBody?: string; timeout?: boolean; headers?: Record<string, string>; from?: string; match?: string };
export type Script = Record<string, ScriptedResponse | ScriptedResponse[]>;

export class UnscriptedRequestError extends Error {
  constructor(key: string) {
    super(`Mock 没有为这个请求准备响应：${key}`);
    this.name = "UnscriptedRequestError";
  }
}

/**
 * Mock 传输：按请求键（例如 "GET /sapi/v1/equity/market/quote"）取脚本。数组里每条都带 from 时按时钟选最后一条已生效的；
 * 带 match 的只回应请求正文（GET 是查询串）里含这段文字的请求（同一个 match 的几条按顺序用）；其余按顺序一条一条用，用完后一直重复最后一条。
 * 没准备的请求抛错，不会悄悄返回空。
 */
/**
 * Mock 公链的区块时间（第二次审查 F8：公链适配器先按区块时间把窗口换成区块范围）。场景没写 `rpc eth_getBlockByNumber:<块号或 latest>` 时，
 * 按一条合成的时间线回答：链头（最新块，记作 L）的时间是场景时钟这一刻，往前每块 15 分钟（L 为 0x20 时覆盖 8 小时，0x40 时 16 小时），
 * 高于 L 的块还不存在（返回 null）。
 *   - 默认 L 就是场景里的"最终确认块"（`rpc eth_getBlockByNumber` 返回的 number，记作 F）。
 *   - 场景可以写一个高于 F 的链头：`rpc eth_getBlockByNumber:latest` 只写 `number`、不写 `timestamp`，L 就取它，F 不变。
 *     这样能表达"区块已经出了、还没最终确认"（地基返修收尾，a6 返修报告 F24）。L 低于 F 是场景写错，直接报错。
 * 锁定场景里的块号主要用来比"是否最终确认"；场景要别的时间线，就把那几个块（带 timestamp）明确写出来。
 */
export const MOCK_CHAIN_BLOCK_SECONDS = 900;
const pickAt = (entry: ScriptedResponse | ScriptedResponse[] | undefined, now: Date): ScriptedResponse | undefined =>
  Array.isArray(entry) ? [...entry].filter((e) => typeof e.from !== "string" || new Date(e.from).getTime() <= now.getTime()).pop() : entry;
const resultOf = (r: ScriptedResponse | undefined) => (r?.body as { result?: { number?: unknown; timestamp?: unknown } | null } | undefined)?.result;
/** 场景声明的链头：`:latest` 只写了 number（没写 timestamp）。 */
function declaredHead(script: Script, now: Date): number | null {
  const r = resultOf(pickAt(script["rpc eth_getBlockByNumber:latest"], now));
  if (!r || typeof r !== "object" || r.timestamp !== undefined) return null;
  const n = Number.parseInt(String(r.number ?? ""), 16);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function syntheticBlock(script: Script, key: string, now: Date): ScriptedResponse | undefined {
  const m = /^rpc eth_getBlockByNumber:(latest|0x[0-9a-f]+)$/.exec(key);
  const finalizedEntry = script["rpc eth_getBlockByNumber"];
  if (!m || finalizedEntry === undefined) return undefined;
  const f = Number.parseInt(String(resultOf(pickAt(finalizedEntry, now))?.number ?? ""), 16);
  if (!Number.isSafeInteger(f) || f <= 0) return undefined;
  const head = declaredHead(script, now) ?? f;
  if (head < f) throw new Error(`Mock 公链：链头 0x${head.toString(16)} 低于最终确认块 0x${f.toString(16)}`);
  const n = m[1] === "latest" ? head : Number.parseInt(m[1] as string, 16);
  if (n > head) return { body: { jsonrpc: "2.0", id: 1, result: null } };
  const ts = Math.floor(now.getTime() / 1000) - (head - n) * MOCK_CHAIN_BLOCK_SECONDS;
  return { body: { jsonrpc: "2.0", id: 1, result: { number: "0x" + n.toString(16), timestamp: "0x" + ts.toString(16) } } };
}

export function mockTransport(script: Script, now: () => Date, calls: Array<{ key: string; body?: string }> = []): Transport {
  const cursor = new Map<string, number>();
  return async (req) => {
    calls.push({ key: req.key, body: req.body });
    // 只声明了链头的 `:latest` 不原样返回（没有 timestamp），按合成的时间线回答。
    const headOnly = req.key === "rpc eth_getBlockByNumber:latest" && declaredHead(script, now()) !== null;
    const entry = (headOnly ? undefined : script[req.key]) ?? syntheticBlock(script, req.key, now());
    if (entry === undefined) throw new UnscriptedRequestError(req.key);
    let picked: ScriptedResponse | undefined;
    if (Array.isArray(entry)) {
      if (entry.length > 0 && entry.every((e) => typeof e.from === "string")) {
        const t = now().getTime();
        picked = [...entry].filter((e) => new Date(e.from as string).getTime() <= t).pop();
        if (!picked) throw new UnscriptedRequestError(req.key + " @" + now().toISOString());
      } else {
        const q = req.url.indexOf("?");
        const body = req.body ?? (q < 0 ? "" : req.url.slice(q + 1));
        const matching = entry.filter((e) => typeof e.match === "string" && body.includes(e.match));
        const pool = matching.length ? matching : entry.filter((e) => typeof e.match !== "string");
        const tag = matching.length ? `${req.key}|${matching[0]?.match}` : req.key;
        const i = cursor.get(tag) ?? 0;
        picked = pool[Math.min(i, pool.length - 1)];
        cursor.set(tag, i + 1);
      }
    } else {
      picked = entry;
    }
    if (!picked) throw new UnscriptedRequestError(req.key);
    if (picked.timeout) return { status: 0, headers: {}, text: "", timedOut: true };
    const text = picked.rawBody !== undefined ? picked.rawBody : picked.body === undefined ? "" : JSON.stringify(picked.body);
    return { status: picked.http ?? 200, headers: { "content-type": picked.rawBody !== undefined ? "text/plain" : "application/json", ...(picked.headers ?? {}) }, text };
  };
}

export function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  if (text.trim() === "") return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}
