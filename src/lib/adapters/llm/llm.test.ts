import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { spawnLauncher } from "./index";
import { parseClaudeMessage } from "./parse";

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
  it("到时整组结束：外层包装和它启动的子进程都退出，并且马上返回超时，不等 close", async () => {
    const pidFile = join(dir, "child.pid");
    const launcher = join(dir, "launcher.sh");
    // 外层包装把真正干活的进程放到后台、忽略 SIGTERM 地等它（像 sudo 下面的 codex 那样）。
    writeFileSync(launcher, `#!/bin/sh\ntrap '' TERM\nsleep 30 &\necho $! > ${pidFile}\nwait\n`, { mode: 0o700 });
    const started = Date.now();
    const r = await spawnLauncher(launcher, [], "", join(dir, "o.json"), dir, { timeoutMs: 300, killGraceMs: 200 });
    expect(r).toMatchObject({ exitCode: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    const child = Number(readFileSync(pidFile, "utf8"));
    await new Promise((ok) => setTimeout(ok, 600));
    expect(alive(child)).toBe(false);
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
