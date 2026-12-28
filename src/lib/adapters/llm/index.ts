import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { guardEgress } from "../http";
import type { Transport } from "../transport";
import { claudeRequest, codexArgs, CODEX_TIMEOUT_MS, mayCall, parseClaudeMessage, parseCodexRun, type CodexRun, type LlmResult } from "./parse";

// 大模型适配器（W-17）：extract() 用固定的格式让两家各读一次。Codex 一方是唯一不走 http.ts 的外呼：
// 以 plan 1.6 的 Codex 用户、经固定命令（CODEX_LAUNCHER）启动 codex exec，每次一个新建的空目录，环境变量只留 PATH 与 HOME。
export type ExtractRequest<T> = { provider: "claude" | "codex"; accession: string; prompt: { system: string; user: string }; schema: z.ZodType<T>; callsSoFar: number };

export type LlmAdapter = { readonly real: boolean; extract<T>(req: ExtractRequest<T>): Promise<LlmResult<T>> };

export type CodexRunner = (args: string[], stdin: string, outputFile: string, cwd: string) => Promise<CodexRun>;

export function createLlm(opts: { real: boolean; claude: Transport; anthropicKey?: string; codex: CodexRunner }): LlmAdapter {
  return {
    real: opts.real,
    async extract(req) {
      if (!mayCall(req.callsSoFar)) return { ok: false, reason: "call-limit", retryable: false, notifyOwner: false };
      const jsonSchema = z.toJSONSchema(req.schema) as Record<string, unknown>;
      if (req.provider === "claude") {
        if (opts.real && !opts.anthropicKey) return { ok: false, reason: "request-error", retryable: false, notifyOwner: true };
        const res = await opts.claude({
          key: "POST /v1/messages",
          method: "POST",
          url: "https://api.anthropic.com/v1/messages",
          headers: opts.real ? { "x-api-key": opts.anthropicKey as string, "anthropic-version": "2023-06-01", "content-type": "application/json" } : {},
          body: JSON.stringify(claudeRequest(req.prompt, jsonSchema)),
          timeoutMs: 120_000,
        });
        return parseClaudeMessage(res, req.schema);
      }
      const dir = await mkdtemp(join(tmpdir(), "btdr-codex-"));
      try {
        const schemaFile = join(dir, "schema.json");
        const outputFile = join(dir, "result.json");
        await writeFile(schemaFile, JSON.stringify(jsonSchema));
        const run = await opts.codex(codexArgs(schemaFile, outputFile), `${req.prompt.system}\n\n${req.prompt.user}`, outputFile, dir);
        return parseCodexRun(run, req.schema);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/** 真实的 Codex 启动：只用固定命令，提示词从标准输入给；超过 5 分钟结束子进程，算没读成。 */
export function realCodexRunner(launcher: string | undefined): CodexRunner {
  return async (args, stdin, outputFile, cwd) => {
    guardEgress("llm", "spawn");
    if (!launcher || !launcher.startsWith("/")) return { exitCode: null, events: [{ type: "error", message: "CODEX_LAUNCHER 没有配置" }], lastMessage: null };
    return new Promise<CodexRun>((resolve) => {
      const child = spawn(launcher, args, { cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd } as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, CODEX_TIMEOUT_MS);
      child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
      child.on("close", async (code) => {
        clearTimeout(timer);
        const events = out.split("\n").filter(Boolean).flatMap((l) => {
          try {
            return [JSON.parse(l) as Record<string, unknown>];
          } catch {
            return [];
          }
        });
        const lastMessage = await readFile(outputFile, "utf8").catch(() => null);
        resolve({ exitCode: code, events, lastMessage, timedOut });
      });
      child.stdin.end(stdin);
    });
  };
}

/** Mock 的 Codex：按场景脚本依次返回 { exitCode, events, lastMessage } 或超时；带 match 的只回应提示词里含这段文字的调用。从不启动子进程。 */
export function mockCodexRunner(runs: Array<CodexRun & { elapsedMs?: number; match?: string }>, calls: string[][] = []): CodexRunner {
  const cursor = new Map<string, number>();
  return async (args, stdin) => {
    calls.push(args);
    const matching = runs.filter((r) => typeof r.match === "string" && stdin.includes(r.match));
    const pool = matching.length ? matching : runs.filter((r) => typeof r.match !== "string");
    const tag = matching[0]?.match ?? "";
    const i = cursor.get(tag) ?? 0;
    const run = pool[Math.min(i, pool.length - 1)];
    cursor.set(tag, i + 1);
    if (!run) return { exitCode: null, events: [{ type: "error", message: "Mock 没有准备 Codex 的结果" }], lastMessage: null };
    if (typeof run.elapsedMs === "number" && run.elapsedMs > CODEX_TIMEOUT_MS) return { exitCode: null, events: run.events ?? [], lastMessage: null, timedOut: true };
    return run;
  };
}
