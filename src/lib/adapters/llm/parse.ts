import Decimal from "decimal.js";
import type { z } from "zod";
import type { HttpResponse } from "../http";
import { parseJson } from "../transport";

// 读条款两家模型的解析（provider-variants 第 6、7 节，CR-006）。纯函数。
// 大模型只从披露原文里提取事实：每个字段必填并允许 null；输出必须按格式校验；拿不准按"没读成"。
export const CLAUDE_MODEL = "claude-opus-5-6";
export const CODEX_MODEL = "gpt-6.3-astra";
export const CODEX_TIMEOUT_MS = 5 * 60_000;
export const MAX_CALLS_PER_DISCLOSURE = 3;

/**
 * Claude 一方单次调用的最坏费用（plan 4.3"按最坏费用预留"，发起人 2026-12-29 定，报告第 10 条）：
 *   最坏费用 = 提示词 token 上限 × 输入标价 + max_tokens × 输出标价（标价按每百万 token）。
 * 提示词的 token 数按"系统说明 + 用户内容 + 格式文件的 UTF-8 字节数 + 固定余量"估上界（每个 token 至少一个字节）；
 * 超过上限的提示词不发出（`prompt-too-long`），所以这个数确实是上界。facts 在 model_calls 里按它预留，返回后按 claudeCostUsd 结算。
 * 标价是写进代码的常量，D1/F2 按控制台价目表核对，变了就改这里（场景 facts-budget-concurrent 的前提由单测按这几个常量重算）。
 */
export const CLAUDE_MAX_PROMPT_TOKENS = 20_000;
export const CLAUDE_MAX_OUTPUT_TOKENS = 2_000;
export const CLAUDE_PROMPT_OVERHEAD_TOKENS = 1_000;
export const CLAUDE_PRICE_USD_PER_MTOK = { input: "5", output: "25" } as const;

/** 提示词 token 数的上界：三段文字的 UTF-8 字节数加固定余量（消息结构、格式约束的包装）。 */
export function claudePromptTokenBound(prompt: { system: string; user: string }, schema: Record<string, unknown>): number {
  const bytes = (v: string) => new TextEncoder().encode(v).length;
  return bytes(prompt.system) + bytes(prompt.user) + bytes(JSON.stringify(schema)) + CLAUDE_PROMPT_OVERHEAD_TOKENS;
}

const perToken = (usdPerMTok: string) => new Decimal(usdPerMTok).div(1_000_000);

/** 单次调用的最坏费用（美元，6 位小数的字符串）：0.150000 = 20000 × 5 / 1e6 + 2000 × 25 / 1e6。 */
export function claudeWorstCaseUsd(): string {
  return perToken(CLAUDE_PRICE_USD_PER_MTOK.input).times(CLAUDE_MAX_PROMPT_TOKENS).plus(perToken(CLAUDE_PRICE_USD_PER_MTOK.output).times(CLAUDE_MAX_OUTPUT_TOKENS)).toFixed(6, Decimal.ROUND_UP);
}

/** 返回后的实际费用：输入类用量（含缓存读写，一律按输入标价，只会高估）加输出用量；用量不明返回 null（预留不释放）。 */
export function claudeCostUsd(usage: Usage | null): string | null {
  if (!usage || typeof usage.input_tokens !== "number" || typeof usage.output_tokens !== "number") return null;
  const input = usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  return perToken(CLAUDE_PRICE_USD_PER_MTOK.input).times(input).plus(perToken(CLAUDE_PRICE_USD_PER_MTOK.output).times(usage.output_tokens)).toFixed(6, Decimal.ROUND_UP);
}

export type Usage = Record<string, number>;
export type LlmFailure =
  | "not-end-turn" | "refusal" | "format" | "overloaded" | "spend-limit" | "retention-required" | "request-error" | "http-error" | "timeout"
  | "exit-nonzero" | "error-event" | "no-completion" | "model-unsupported" | "not-json" | "call-limit" | "transport" | "prompt-too-long";
export type LlmResult<T> = { ok: true; data: T; usage: Usage | null; usageKnown: boolean } | { ok: false; reason: LlmFailure; retryable: boolean; notifyOwner: boolean };

/** CL-04、CL-05：请求里不带自带引用，也没有换模型的配置；格式约束用 output_config.format，收到后自己再校验。 */
export function claudeRequest(prompt: { system: string; user: string }, schema: Record<string, unknown>, maxTokens = CLAUDE_MAX_OUTPUT_TOKENS) {
  return {
    model: CLAUDE_MODEL,
    max_tokens: maxTokens,
    system: prompt.system,
    messages: [{ role: "user", content: prompt.user }],
    output_config: { format: { type: "json_schema", schema } },
  };
}

/** CL-06 到 CL-08：错误按 error.details.error_code 和状态码分类；details 可以没有。 */
export function classifyClaudeError(res: HttpResponse): { reason: LlmFailure; retryable: boolean; notifyOwner: boolean } {
  if (res.timedOut) return { reason: "timeout", retryable: true, notifyOwner: false };
  const json = parseJson(res.text);
  const err = (json.ok ? (json.value as { error?: { type?: unknown; message?: unknown; details?: { error_code?: unknown } } })?.error : undefined) ?? {};
  const code = err.details?.error_code;
  if (code === "enforced_spend_limit_reached") return { reason: "spend-limit", retryable: false, notifyOwner: true };
  if (err.type === "overloaded_error" || res.status === 529) return { reason: "overloaded", retryable: true, notifyOwner: false };
  if (res.status === 400 && typeof err.message === "string" && /retention/i.test(err.message)) return { reason: "retention-required", retryable: false, notifyOwner: true };
  if (res.status === 400) return { reason: "request-error", retryable: false, notifyOwner: false };
  return { reason: "http-error", retryable: res.status >= 500, notifyOwner: false };
}

/** CL-01、CL-02：只有 end_turn 才读结果；文本按 JSON 解析后再用格式校验。 */
export function parseClaudeMessage<T>(res: HttpResponse, schema: z.ZodType<T>): LlmResult<T> {
  if (res.status !== 200 || res.timedOut) return { ok: false, ...classifyClaudeError(res) };
  const json = parseJson(res.text);
  if (!json.ok) return { ok: false, reason: "not-json", retryable: true, notifyOwner: false };
  // 形状不对（不是对象、content 不是数组、content 里有 null 或不是对象的块）都算格式不对、可以重读，不抛异常（第四次审查 F21）。
  if (!json.value || typeof json.value !== "object" || Array.isArray(json.value)) return { ok: false, reason: "format", retryable: true, notifyOwner: false };
  const m = json.value as { stop_reason?: unknown; content?: unknown; usage?: unknown };
  const usage = m.usage && typeof m.usage === "object" && !Array.isArray(m.usage) ? (Object.fromEntries(Object.entries(m.usage).filter(([, v]) => typeof v === "number")) as Usage) : null;
  if (m.stop_reason === "refusal") return { ok: false, reason: "refusal", retryable: true, notifyOwner: false };
  if (m.stop_reason !== "end_turn") return { ok: false, reason: "not-end-turn", retryable: true, notifyOwner: false };
  if (!Array.isArray(m.content) || m.content.some((c) => !c || typeof c !== "object" || Array.isArray(c))) return { ok: false, reason: "format", retryable: true, notifyOwner: false };
  const blocks = m.content as Array<{ type?: unknown; text?: unknown }>;
  if (blocks.some((c) => c.type === "text" && typeof c.text !== "string")) return { ok: false, reason: "format", retryable: true, notifyOwner: false };
  const text = blocks.filter((c) => c.type === "text").map((c) => c.text as string).join("");
  const data = parseJson(text);
  if (!data.ok) return { ok: false, reason: "format", retryable: true, notifyOwner: false };
  const valid = schema.safeParse(data.value);
  if (!valid.success) return { ok: false, reason: "format", retryable: true, notifyOwner: false };
  return { ok: true, data: valid.data, usage, usageKnown: usage !== null };
}

/** CL-03：引用必须在原文里逐字找到（空白折叠后比对）；找不到就作废。 */
export function quoteInSource(quote: string | null, source: string): boolean {
  if (!quote) return false;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const q = norm(quote);
  return q.length > 0 && norm(source).includes(q);
}

/** OA-01、OA-06：固定参数，型号写明，提示词走标准输入不进参数。 */
export function codexArgs(schemaFile: string, outputFile: string): string[] {
  return ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-m", CODEX_MODEL, "--output-schema", schemaFile, "-o", outputFile, "--json", "-"];
}

export type CodexRun = { exitCode: number | null; events: Array<Record<string, unknown>>; lastMessage: string | null; timedOut?: boolean };

/** OA-05：五个用量数；没有就记"用量不明"，结果照用。 */
export function codexUsage(events: CodexRun["events"]): Usage | null {
  const done = [...events].reverse().find((e) => e.type === "turn.completed");
  const usage = done?.usage;
  if (!usage || typeof usage !== "object") return null;
  return Object.fromEntries(Object.entries(usage as Record<string, unknown>).filter(([, v]) => typeof v === "number")) as Usage;
}

/** OA-02 到 OA-04：退出码 0、有 turn.completed、没有 error 和 turn.failed，才读 -o 的结果；结果要能按格式解析。 */
export function parseCodexRun<T>(run: CodexRun, schema: z.ZodType<T>): LlmResult<T> {
  if (run.timedOut) return { ok: false, reason: "timeout", retryable: true, notifyOwner: false };
  const messages = run.events.map((e) => String((e as { message?: unknown }).message ?? (e as { error?: { message?: unknown } }).error?.message ?? ""));
  if (messages.some((m) => /is not supported when using Codex/i.test(m))) return { ok: false, reason: "model-unsupported", retryable: false, notifyOwner: true };
  if (run.exitCode !== 0) return { ok: false, reason: "exit-nonzero", retryable: true, notifyOwner: false };
  if (run.events.some((e) => e.type === "error" || e.type === "turn.failed")) return { ok: false, reason: "error-event", retryable: true, notifyOwner: false };
  if (!run.events.some((e) => e.type === "turn.completed")) return { ok: false, reason: "no-completion", retryable: true, notifyOwner: false };
  const json = parseJson(run.lastMessage ?? "");
  if (!json.ok) return { ok: false, reason: "not-json", retryable: true, notifyOwner: false };
  const valid = schema.safeParse(json.value);
  if (!valid.success) return { ok: false, reason: "format", retryable: true, notifyOwner: false };
  const usage = codexUsage(run.events);
  return { ok: true, data: valid.data, usage, usageKnown: usage !== null };
}

/** OA-07：同一份披露每家最多调用 3 次（首次加 2 次重读），429、额度用尽和超时也算在内。 */
export const mayCall = (callsSoFar: number, max = MAX_CALLS_PER_DISCLOSURE): boolean => callsSoFar < max;

/** OA-08：Codex 一方不按费用预留，model_calls 里费用记"不适用"（null）。 */
export const codexCostRecord = () => ({ provider: "codex" as const, reserveUsd: null, costUsd: null });
