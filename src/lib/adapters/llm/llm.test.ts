import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as realSleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { applyVariant, loadScenario } from "@/lib/debug/scenario";
import { createLlm, mockCodexRunner, spawnLauncher } from "./index";
import { CLAUDE_MAX_OUTPUT_TOKENS, CLAUDE_MAX_PROMPT_TOKENS, claudeCostUsd, claudePromptTokenBound, claudeRequest, claudeWorstCaseUsd, parseClaudeMessage } from "./parse";

// 第四次审查 F21（CL-01、W-17）、F22（plan 1.6、CR-006）。
const X = z.object({ x: z.string() });
const res = (body: unknown) => ({ status: 200, headers: {}, text: JSON.stringify(body) });

describe("Claude 的 200 响应形状不对（F21）", () => {
  it("content 是对象、含 null、含不是对象的块、text 不是字符串、整个正文不是对象：格式不对、可重读，不抛异常", () => {
    for (const body of [{ stop_reason: "end_turn", content: {} }, { stop_reason: "end_turn", content: [null] }, { stop_reason: "end_turn", content: [1] }, { stop_reason: "end_turn", content: [{ type: "text", text: 5 }] }, { stop_reason: "end_turn" }, null, [1]]) {
      const run = () => parseClaudeMessage(res(body), X);
      expect(run, JSON.stringify(body)).not.toThrow();
      expect(run(), JSON.stringify(body)).toEqual({ ok: false, reason: "format", retryable: true, notifyOwner: false });
    }
  });
  it("usage 不是对象也不抛；正常结果照用", () => {
    expect(parseClaudeMessage(res({ stop_reason: "end_turn", usage: 3, content: [{ type: "text", text: '{"x":"a"}' }] }), X)).toEqual({ ok: true, data: { x: "a" }, usage: null, usageKnown: false });
  });
});

describe("Codex 启动器（F22）", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "btdr-codex-test-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("启动器不存在：返回没读成，不因未处理的 error 事件结束进程", async () => {
    const r = await spawnLauncher("/__btdr_test_nonexistent__/launcher", [], "", join(dir, "o.json"), dir);
    expect(r.exitCode).toBeNull();
    expect(r.events).toEqual([{ type: "error", message: "codex-launcher-failed" }]);
  });
  // 真实时间只用来等外部进程（装好 trap、子进程退出）；到时与宽限的计时器走假时钟，负载下启动慢也不会先到时（E1b 第二轮收尾）。
  const until = async <T>(probe: () => T | null, ms = 10_000): Promise<T | null> => {
    const deadline = performance.now() + ms;
    for (;;) {
      const v = probe();
      if (v !== null || performance.now() > deadline) return v;
      await realSleep(20);
    }
  };
  it("到时整组结束：外层包装和它启动的子进程都退出，并且马上返回超时，不等 close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const pidFile = join(dir, "child.pid");
      const launcher = join(dir, "launcher.sh");
      // 外层包装把真正干活的进程放到后台、忽略 SIGTERM 地等它（像 sudo 下面的 codex 那样）。
      writeFileSync(launcher, `#!/bin/sh\ntrap '' TERM\nsleep 30 &\necho $! > ${pidFile}\nwait\n`, { mode: 0o700 });
      const started = Date.now();
      const pending = spawnLauncher(launcher, [], "", join(dir, "o.json"), dir, { timeoutMs: 300, killGraceMs: 200 });
      const child = await until(() => {
        const text = existsSync(pidFile) ? readFileSync(pidFile, "utf8") : "";
        return /^\d+\n$/.test(text) ? Number(text) : null;
      });
      expect(child, "外层包装装好 trap、把子进程放到后台").not.toBeNull();
      await vi.advanceTimersByTimeAsync(300);
      const r = await pending;
      expect(r).toMatchObject({ exitCode: null, timedOut: true });
      expect(Date.now() - started).toBeLessThan(2_000);
      // SIGTERM 被忽略、SIGKILL 还没到：此刻整组都还在，说明返回没有等 close。
      expect(alive(child as number)).toBe(true);
      await vi.advanceTimersByTimeAsync(200);
      expect(await until(() => (alive(child as number) ? null : "gone")), "SIGKILL 之后整组退出").toBe("gone");
    } finally {
      vi.useRealTimers();
    }
  });
  it("正常退出：读事件流和结果文件", async () => {
    const out = join(dir, "o.json");
    const launcher = join(dir, "ok.sh");
    writeFileSync(launcher, `#!/bin/sh\necho '{"type":"turn.completed"}'\necho '{"x":"a"}' > ${out}\n`, { mode: 0o700 });
    const r = await spawnLauncher(launcher, [], "", out, dir);
    expect(r).toEqual({ exitCode: 0, events: [{ type: "turn.completed" }], lastMessage: '{"x":"a"}\n' });
    expect(existsSync(out)).toBe(true);
  });
});

// 收尾返修（a5 F28 #7、a7 F11）：场景 facts-bad-output#codex-error 的 Mock Codex 真的把 `error` 事件交给取数，
// 经 createLlm 走一遍就是"没读成"（error-event，可重读），不是读成或抛异常（plan 4.3、CR-006）。
describe("Mock Codex 能模拟 --json 里的 error 事件", () => {
  it("facts-bad-output#codex-error：退出码 0、有 turn.completed 和合格输出，只多一个 error 事件，结果算没读成", async () => {
    const runs = applyVariant(loadScenario("facts-bad-output"), "codex-error").mocks.codex as Parameters<typeof mockCodexRunner>[0];
    expect(runs.some((r) => r.events.some((e) => e.type === "error"))).toBe(true);
    const llm = createLlm({ real: false, claude: async () => ({ status: 500, headers: {}, text: "" }), codex: mockCodexRunner(runs) });
    const r = await llm.extract({ provider: "codex", accession: "0001899123-26-000101", prompt: { system: "s", user: "230,000,000" }, schema: z.object({ fields: z.array(z.unknown()) }), callsSoFar: 0 });
    expect(r).toMatchObject({ ok: false, reason: "error-event", retryable: true });
  });
});

describe("Claude 单次调用的最坏费用（发起人 2026-12-29 定，报告第 10 条）", () => {
  it("最坏费用 =（提示词 token 上限 × 输入标价 + max_tokens × 输出标价）；请求里的 max_tokens 就是算账用的那个", () => {
    expect(claudeWorstCaseUsd()).toBe("0.150000");
    expect(claudeRequest({ system: "s", user: "u" }, {}).max_tokens).toBe(CLAUDE_MAX_OUTPUT_TOKENS);
  });
  it("实际费用按用量算，缓存读写按输入标价；用量不明返回 null（预留不释放）", () => {
    expect(claudeCostUsd({ input_tokens: 4000, output_tokens: 300 })).toBe("0.027500");
    expect(claudeCostUsd({ input_tokens: 4000, output_tokens: 300, cache_read_input_tokens: 1000 })).toBe("0.032500");
    expect(claudeCostUsd(null)).toBeNull();
    expect(claudeCostUsd({ output_tokens: 1 })).toBeNull();
  });
  it("提示词超过 token 上限（按 UTF-8 字节估上界）就不发出，一次请求都没有", async () => {
    const sent: string[] = [];
    const llm = createLlm({ real: false, claude: async (req) => (sent.push(req.key), res({ stop_reason: "end_turn", content: [{ type: "text", text: '{"x":"a"}' }] })), codex: mockCodexRunner([]) });
    const big = "字".repeat(Math.ceil(CLAUDE_MAX_PROMPT_TOKENS / 3));
    expect(claudePromptTokenBound({ system: "", user: big }, {})).toBeGreaterThan(CLAUDE_MAX_PROMPT_TOKENS);
    expect(await llm.extract({ provider: "claude", accession: "a", prompt: { system: "", user: big }, schema: X, callsSoFar: 0 })).toEqual({ ok: false, reason: "prompt-too-long", retryable: false, notifyOwner: false });
    expect(sent).toEqual([]);
    expect(await llm.extract({ provider: "claude", accession: "a", prompt: { system: "s", user: "短" }, schema: X, callsSoFar: 0 })).toMatchObject({ ok: true });
    expect(sent).toHaveLength(1);
  });
  it("场景 facts-budget-concurrent：剩余额度在一次到两次最坏预留之间，且先发的那份结算后剩下的也不够第二次预留——两份并发、先后跑都恰好一份能发", () => {
    const s = loadScenario("facts-budget-concurrent");
    const spent = (s.seed.model_calls ?? []).filter((c) => c.provider === "claude").reduce((p, c) => p + Math.max(Number(c.cost_usd ?? 0), Number(c.reserve_usd ?? 0)), 0);
    const left = Math.round((10 - spent) * 1e6) / 1e6;
    const worst = Number(claudeWorstCaseUsd());
    expect(left).toBeGreaterThanOrEqual(worst);
    expect(left).toBeLessThan(2 * worst);
    const usage = ((s.mocks.claude as Record<string, Array<{ body: { usage: Record<string, number> } }>>)["POST /v1/messages"] ?? [])[0]?.body.usage ?? null;
    const actual = Number(claudeCostUsd(usage));
    expect(actual).toBeGreaterThan(0);
    expect(left - actual).toBeLessThan(worst);
    // 两份披露的提示词都远低于上限，最坏预留按上限算。
    for (const doc of s.seed.disclosure_documents ?? []) expect(claudePromptTokenBound({ system: "", user: String(doc.body) }, {})).toBeLessThan(CLAUDE_MAX_PROMPT_TOKENS);
  });
});
