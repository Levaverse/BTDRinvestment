import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Deferred } from "@/lib/runner/types";
import { assertEgressAllowed, countEgress } from "../http";
import type { Transport } from "../transport";
import { CLAUDE_MAX_PROMPT_TOKENS, claudePromptTokenBound, claudeRequest, codexArgs, CODEX_TIMEOUT_MS, mayCall, parseClaudeMessage, parseCodexRun, type CodexRun, type LlmResult } from "./parse";

// 大模型适配器（W-17）：extract() 用固定的格式让两家各读一次。Codex 一方是唯一不走 http.ts 的外呼：
// 以 plan 1.6 的 Codex 用户、经固定命令（CODEX_LAUNCHER）启动 codex exec，每次一个新建的空目录，环境变量只留 PATH 与 HOME。
// Claude 一方的 429：花费到上限按 CL-07 返回（不重试、通知发起人）；其余 429 抛 Deferred（任务记推迟）。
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
        // 最坏费用按提示词 token 上限算（parse.ts#claudeWorstCaseUsd）：超过上限的不发出，预留才是真的上界（报告第 10 条）。
        if (claudePromptTokenBound(req.prompt, jsonSchema) > CLAUDE_MAX_PROMPT_TOKENS) return { ok: false, reason: "prompt-too-long", retryable: false, notifyOwner: false };
        const res = await opts.claude({
          key: "POST /v1/messages",
          method: "POST",
          url: "https://api.anthropic.com/v1/messages",
          headers: opts.real ? { "x-api-key": opts.anthropicKey as string, "anthropic-version": "2023-06-01", "content-type": "application/json" } : {},
          body: JSON.stringify(claudeRequest(req.prompt, jsonSchema)),
          timeoutMs: 120_000,
          // 429 也把正文交回来分类：花费到上限（CL-07）要停读、不重试、通知发起人，不能被通用传输层当成普通限速吞掉（第四次审查 F20）。
          return429: true,
        });
        const result = parseClaudeMessage(res, req.schema);
        // 其余的 429 才是普通限速：冷却已由 http.ts 记下，任务记"推迟"。
        if (res.status === 429 && !(result.ok === false && result.reason === "spend-limit")) throw new Deferred("llm rate-limited");
        return result;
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

/** 到时先发 SIGTERM 给整组进程（启动器、sudo 与其下的 Codex），过这么久还没退就 SIGKILL。 */
export const CODEX_KILL_GRACE_MS = 5_000;

/**
 * 真实的 Codex 启动：只用固定命令，提示词从标准输入给；超过 5 分钟结束子进程，算没读成。
 * 启动器在自己的进程组里运行（detached），到时整组发信号，不只杀外层包装（第四次审查 F22）；到时就返回"超时"，不再等 close。
 * 启动器不存在、没有执行权限等启动失败走 error 事件，返回"没读成"，不让 runner 因为未处理的 error 退出。
 */
export function realCodexRunner(launcher: string | undefined, opts: { timeoutMs?: number; killGraceMs?: number } = {}): CodexRunner {
  return async (args, stdin, outputFile, cwd) => {
    assertEgressAllowed("llm", "spawn");
    if (!launcher || !launcher.startsWith("/")) return { exitCode: null, events: [{ type: "error", message: "CODEX_LAUNCHER 没有配置" }], lastMessage: null };
    return spawnLauncher(launcher, args, stdin, outputFile, cwd, { ...opts, onSpawn: () => countEgress("llm", "spawn") });
  };
}

/** 启动一次启动器并收结果（realCodexRunner 的内层，不做外呼登记；测试用本地脚本直接测它）。 */
export function spawnLauncher(launcher: string, args: string[], stdin: string, outputFile: string, cwd: string, opts: { timeoutMs?: number; killGraceMs?: number; onSpawn?: () => void } = {}): Promise<CodexRun> {
  return new Promise<CodexRun>((resolve) => {
    let settled = false;
    const finish = (run: CodexRun) => {
      if (settled) return;
      settled = true;
      resolve(run);
    };
    const child = spawn(launcher, args, { cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd } as unknown as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "ignore"], detached: true });
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        if (typeof child.pid === "number") process.kill(-child.pid, signal);
      } catch {
        // 整组已经退出，或拿不到组：退回只给启动器发。
        try {
          child.kill(signal);
        } catch {
          /* 已退出 */
        }
      }
    };
    let out = "";
    const timer = setTimeout(() => {
      signalGroup("SIGTERM");
      setTimeout(() => signalGroup("SIGKILL"), opts.killGraceMs ?? CODEX_KILL_GRACE_MS).unref?.();
      finish({ exitCode: null, events: [], lastMessage: null, timedOut: true });
    }, opts.timeoutMs ?? CODEX_TIMEOUT_MS);
    // 启动成功才计入实际外呼（第四次审查 F19）。
    child.on("spawn", () => opts.onSpawn?.());
    child.on("error", () => {
      clearTimeout(timer);
      finish({ exitCode: null, events: [{ type: "error", message: "codex-launcher-failed" }], lastMessage: null });
    });
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.on("close", async (code) => {
      clearTimeout(timer);
      // 超时那条路已经返回；SIGKILL 的定时照旧（启动器退了，组里别的进程可能还在）。
      if (settled) return;
      const events = out.split("\n").filter(Boolean).flatMap((l) => {
        try {
          return [JSON.parse(l) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
      const lastMessage = await readFile(outputFile, "utf8").catch(() => null);
      finish({ exitCode: code, events, lastMessage });
    });
    child.stdin.end(stdin);
  });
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
