import { existsSync, readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

// 适配器是给 .ai/bin/real-chain.mjs 加载的纯 JS 模块，没有类型声明：按路径动态导入，再标注用到的签名。
type Ctx = ReturnType<typeof ctx>;
type Adapter = {
  externalRoundtrip: (c: Ctx, a: { runId: string }) => Promise<{ ok: boolean; ref: string }>;
  triggerFailure: (c: FailCtx, a: { runId: string }) => Promise<{ id: string }>;
  readBack: (c: Ctx, a: { kind: string; id: string }) => Promise<{ found: boolean }>;
};
const ADAPTER = "./real-chain-adapter.mjs";
const RUNNER = "../.ai/bin/real-chain.mjs"; // 运行器也没有类型声明，同样按路径动态导入（第 9 轮审查 F2 的用例只读它的 ADAPTER_SECRETS）
let adapter: Adapter;
beforeAll(async () => {
  adapter = (await import(/* @vite-ignore */ ADAPTER)) as Adapter;
});

// 最小真实链路适配器（审查返修 R1-F8/R2-F6、R2-F7）：Mock 的 EDGAR 让样板任务成功也不能算真实往返。
type Init = { method?: string; headers?: Record<string, string>; body?: string };
type Back = { edgar?: string; ref?: string | null; record?: boolean };
const RUN = "abc-123";

function ctx(back: Back) {
  const calls: string[] = [];
  return {
    calls,
    secret: async () => "token-for-test",
    request: async (path: string, init: Init = {}) => {
      calls.push(`${init.method ?? "GET"} ${path}`);
      const json = (status: number, body: unknown) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });
      if (init.method === "POST") {
        const body = JSON.parse(init.body ?? "{}") as { action: string };
        if (body.action === "register") return json(201, { ok: true });
        if (body.action === "run") return json(200, { cycles: [{ jobs: [{ job: "foundation.edgar-sample", status: "ok", reason: null }] }] });
      }
      if (path.startsWith("/api/debug/run?scope=")) {
        return json(200, {
          tables: {
            job_runs: [{ job: "foundation.edgar-sample", status: "ok", details: back.edgar ? { edgar: back.edgar } : {} }],
            real_chain_records: back.record === false ? [] : [{ run_id: RUN, kind: "external", status: "ok", external_ref: back.ref === undefined ? "0001899123-27-000004" : back.ref }],
          },
        });
      }
      return json(404, null);
    },
  };
}

describe("externalRoundtrip", () => {
  it("EDGAR 是 Mock 时不算真实往返（旧实现只看任务状态，返回 ok）", async () => {
    expect(await adapter.externalRoundtrip(ctx({ edgar: "mock" }), { runId: RUN })).toEqual({ ok: false, ref: RUN });
    expect(await adapter.externalRoundtrip(ctx({}), { runId: RUN })).toEqual({ ok: false, ref: RUN });
  });
  it("EDGAR 真实、这次运行写了带披露编号的记录：ok", async () => {
    const c = ctx({ edgar: "real" });
    expect(await adapter.externalRoundtrip(c, { runId: RUN })).toEqual({ ok: true, ref: RUN });
    expect(c.calls).toEqual(["POST /api/debug/run", "POST /api/debug/run", "GET /api/debug/run?scope=e2e-abc-123"]);
  });
  it("真实但没有记录、或记录没有披露编号：不算", async () => {
    expect((await adapter.externalRoundtrip(ctx({ edgar: "real", record: false }), { runId: RUN })).ok).toBe(false);
    expect((await adapter.externalRoundtrip(ctx({ edgar: "real", ref: null }), { runId: RUN })).ok).toBe(false);
  });
});

describe("readBack", () => {
  it("不适用：不开 Mock 会话（manual-test 用 Privy 登录），直接说明", async () => {
    const c = ctx({});
    await expect(adapter.readBack(c, { kind: "external", id: RUN })).rejects.toThrow(/不适用/);
    expect(c.calls).toEqual([]);
  });
});

// 第四次审查 F30：failure 一项交出编号前，要核对注册、任务结果，以及任务确实用了真实 EDGAR、记下了失败。
type FailBack = { register?: number; run?: number; job?: string; status?: string; edgar?: string; recorded?: string; reason?: string; record?: { status: string; reason: string } | null };
type FailCtx = ReturnType<typeof failCtx>;
function failCtx(b: FailBack = {}) {
  const calls: string[] = [];
  const id = `${RUN}-f`;
  return {
    calls,
    secret: async () => "token-for-test",
    request: async (path: string, init: Init = {}) => {
      calls.push(`${init.method ?? "GET"} ${path}`);
      const json = (status: number, body: unknown) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });
      if (init.method === "POST") {
        const body = JSON.parse(init.body ?? "{}") as { action: string; scenario?: string };
        if (body.action === "register") return json(b.register ?? 201, { ok: true });
        if (body.action === "run") return json(b.run ?? 200, { cycles: [{ jobs: [{ job: b.job ?? "foundation.edgar-failure", status: b.status ?? "ok", reason: null }] }] });
      }
      if (path.startsWith("/api/debug/run?scope=")) {
        const record = b.record === undefined ? { run_id: id, kind: "failure", status: "failed", reason: "http-404" } : b.record === null ? null : { run_id: id, kind: "failure", ...b.record };
        return json(200, {
          tables: {
            job_runs: [{ job: b.job ?? "foundation.edgar-failure", status: b.status ?? "ok", details: { edgar: b.edgar ?? "real", recorded: b.recorded ?? "failed", reason: b.reason ?? "http-404" } }],
            real_chain_records: record ? [record] : [],
          },
        });
      }
      return json(404, null);
    },
  };
}

describe("triggerFailure", () => {
  it("真实 EDGAR、任务记下了失败、记录状态为失败并带原因：交出编号", async () => {
    const c = failCtx();
    expect(await adapter.triggerFailure(c, { runId: RUN })).toEqual({ id: `${RUN}-f` });
    expect(c.calls).toEqual(["POST /api/debug/run", "POST /api/debug/run", "GET /api/debug/run?scope=e2e-abc-123-f"]);
  });
  it("注册返回 500、运行返回 500：抛错，不交出编号（旧实现照样交出）", async () => {
    await expect(adapter.triggerFailure(failCtx({ register: 500 }), { runId: RUN })).rejects.toThrow(/register/);
    await expect(adapter.triggerFailure(failCtx({ run: 500 }), { runId: RUN })).rejects.toThrow(/run/);
  });
  it("EDGAR 是 Mock、任务没记下失败、任务名或状态不对、没有失败记录：都抛错", async () => {
    for (const b of [{ edgar: "mock" }, { recorded: "none" }, { job: "foundation.edgar-sample" }, { status: "failed" }, { record: null }, { record: { status: "ok", reason: "x" } }, { record: { status: "failed", reason: "" } }] as FailBack[]) {
      await expect(adapter.triggerFailure(failCtx(b), { runId: RUN }), JSON.stringify(b)).rejects.toThrow();
    }
  });
  // 第 10 轮审查 F2 举一反三：合格的失败证据只有上游答复"没有这个文件"（http-404）；任务记下的原因或那条失败记录的原因是超时、被拦截、
  // 服务端错误时，说明没拿到上游对不存在编号的答复，不交出编号（旧实现只看原因非空）。
  it("任务记下的原因或失败记录的原因不是 http-404（超时、403、5xx、拦截页）：抛错，不交出编号", async () => {
    for (const reason of ["timeout", "http-403", "http-500", "blocked-page"]) {
      await expect(adapter.triggerFailure(failCtx({ reason }), { runId: RUN }), `job ${reason}`).rejects.toThrow(/不存在/);
      await expect(adapter.triggerFailure(failCtx({ record: { status: "failed", reason } }), { runId: RUN }), `record ${reason}`).rejects.toThrow(/不存在/);
    }
  });
});

// 第 9 轮审查 F2：交接报告第 4 节给的 E3 动作 3 命令没有 --allow-secret DEBUG_TOKEN。运行器（.ai/bin/real-chain.mjs）默认只放行
// ADAPTER_SECRETS 里的名字，适配器声明的别的密钥要在命令行逐个点名，否则在发业务请求之前就以 PRECHECK adapter-secret-not-allowed 退出码 2 拒绝。
// 举一反三：仓库里地基写的文档（模板手册 workflow-manual.md 除外，它是各项目通用的写法）凡给出这条命令的，都要带齐；
// 运行器还从 .env.local 读 REAL_CHAIN_TOKEN 和放行的密钥值（readEnvLocal、readSecret），报告的那一行要写明它们放在哪里。
describe("交接文档里的 E3 动作 3 命令（第 9 轮审查 F2）", () => {
  const read = (path: string) => readFileSync(path, "utf8");
  const commandsIn = (text: string) => [...text.matchAll(/node \.ai\/bin\/real-chain\.mjs --[^`\n]*/g)].map((m) => m[0]);
  const docs = () => {
    const files = ["docs/stage0-report.md", "docs/acceptance-script.md", "docs/wiring.md", "docs/field-notes.md", "scripts/real-chain-adapter.mjs"];
    for (const dir of ["docs/decisions", "docs/stage0-fixes", "docs/ops"]) {
      for (const name of readdirSync(dir)) if (name.endsWith(".md")) files.push(`${dir}/${name}`);
    }
    return files.filter((f) => existsSync(f));
  };
  let declared: string[] = [];
  let allowed: readonly string[] = [];
  beforeAll(async () => {
    declared = ((await import(/* @vite-ignore */ ADAPTER)) as { secrets: string[] }).secrets;
    allowed = ((await import(/* @vite-ignore */ RUNNER)) as { ADAPTER_SECRETS: readonly string[] }).ADAPTER_SECRETS;
  });
  it("F2 适配器声明了不在运行器默认允许列表里的密钥（本项目是 DEBUG_TOKEN），所以命令必须点名", () => {
    expect(declared).toEqual(["DEBUG_TOKEN"]);
    expect(allowed).not.toContain("DEBUG_TOKEN");
  });
  it("F2 交接报告第 4 节\"最小真实链路（动作 3）\"一行的命令为每个要点名的密钥带了 --allow-secret", () => {
    const row = read("docs/stage0-report.md").split("\n").find((l) => l.includes("最小真实链路（动作 3）"));
    expect(row).toBeDefined();
    const commands = commandsIn(row ?? "");
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) for (const name of declared.filter((n) => !allowed.includes(n))) expect(command).toContain(`--allow-secret ${name}`);
  });
  it("F2 地基写的文档里凡给出这条命令的都带齐 --allow-secret，参数只用运行器认的四个选项", () => {
    let seen = 0;
    for (const file of docs()) {
      for (const command of commandsIn(read(file))) {
        seen += 1;
        for (const name of declared.filter((n) => !allowed.includes(n))) expect(command, file).toContain(`--allow-secret ${name}`);
        const flags = command.split(/\s+/).filter((t) => t.startsWith("--"));
        for (const flag of flags) expect(["--sha", "--pilot-pr", "--via", "--allow-secret"], `${file}: ${command}`).toContain(flag);
        expect(command, file).toMatch(/--sha \S+/);
        expect(command, file).toMatch(/--pilot-pr \S+/);
      }
    }
    expect(seen).toBeGreaterThanOrEqual(2);
  });
  it("F2 报告那一行写明运行器从 .env.local 读的值：REAL_CHAIN_TOKEN 与每个点名的密钥", () => {
    const row = read("docs/stage0-report.md").split("\n").find((l) => l.includes("最小真实链路（动作 3）")) ?? "";
    expect(row).toContain(".env.local");
    for (const name of ["REAL_CHAIN_TOKEN", ...declared]) expect(row).toContain(name);
  });
});

// 第 11 轮审查 F3：联调分支 manual-test 开了真实 EDGAR 之后，触发入口（POST /api/debug/run 的 edgar-sample、edgar-failure）只认 DEBUG_TOKEN；
// 仓库 secret DEBUG_TOKEN 会交给每次 e2e 里跑 PR 代码的 browser 作业。计划第 15 节第 8 条放它进仓库级的前提是"只能触发和清理 e2e- 合成数据"，
// 所以交接要求 manual-test 用分支级变量把 DEBUG_TOKEN 覆盖成 CI 拿不到的另一个值，real-chain 脚本从本机 .env.local 读这个值。
describe("联调分支的调试凭据与自动验收的分开（第 11 轮审查 F3）", () => {
  const report = () => readFileSync("docs/stage0-report.md", "utf8");
  const vercelStep = () => report().split("\n4. **Vercel")[1]?.split("\n5. **")[0] ?? "";
  it("F3 第 3.1 节第 4 步：全部预览的 DEBUG_TOKEN 同第 2 步，manual-test 那一条另设不同的值", () => {
    const step = vercelStep();
    expect(step).toContain("`DEBUG_TOKEN`：同第 2 步的值");
    const manual = step.split("**只给 `manual-test` 分支**")[1]?.split("\n   -")[0] ?? "";
    expect(manual).toContain("把 `DEBUG_TOKEN` 覆盖为**另一个**");
    expect(manual).toContain("不要与第 2 步的仓库 secret 同值");
    expect(manual).toContain("不进 GitHub");
  });
  it("F3 第 2 步、变量汇总表、E3 动作 3 一行都写明 manual-test 用的是另一个值，脚本读的是它", () => {
    const text = report();
    const secretLine = text.split("\n").find((l) => l.includes("New repository secret：`DEBUG_TOKEN`")) ?? "";
    expect(secretLine).toContain("`manual-test` 另设一个不同的值");
    const row = text.split("\n").find((l) => l.startsWith("| `DEBUG_TOKEN` |")) ?? "";
    expect(row).toContain("`manual-test` 分支级覆盖");
    const e3 = text.split("\n").find((l) => l.includes("最小真实链路（动作 3）")) ?? "";
    expect(e3).toContain("与 `manual-test` 分支级覆盖的那个值相同，不是仓库 secret 那个");
    expect(e3).not.toContain("`DEBUG_TOKEN`（与 Vercel Preview 上的同值）");
  });
  it("F3 接线表的夹具凭据一段写明 manual-test 的覆盖", () => {
    const wiring = readFileSync("docs/wiring.md", "utf8").split("\n").find((l) => l.startsWith("夹具凭据：")) ?? "";
    expect(wiring).toContain("`manual-test` 用分支级变量覆盖成另一个值");
  });
});

// 第 11 轮审查 F4（plan"最小真实链路"：两者的记录都按运行编号清理）：人工验收"真实读取披露"在读回之后按运行编号清理成功与故意失败两组记录，
// 并读回核对清理结果。范围与适配器一致：成功 e2e-<运行编号>、故意失败 e2e-<运行编号>-f（scripts/real-chain-adapter.mjs 的 scopeOf）。
describe("真实链路两组记录按运行编号清理并核对（第 11 轮审查 F4）", () => {
  const section = () => readFileSync("docs/acceptance-script.md", "utf8").split("板块：foundation（真实读取披露）")[1]?.split("\n```")[0] ?? "";
  it("F4 验收脚本：两个范围、清理接口、读回、按运行编号查真实链路记录都在，预期写明清理后为空", () => {
    const s = section();
    for (const part of ["运行编号", "`e2e-<运行编号>`", "`e2e-<运行编号>-f`", "-X DELETE", "/api/debug/run?scope=<范围>", "op=lookup&kind=external&id=<运行编号>", "kind=failure&id=<运行编号>-f"]) expect(s, part).toContain(part);
    for (const part of ['"status":"cleaned"', "每张表都是空的", '"found":false', "两条记录都不见了"]) expect(s, part).toContain(part);
    // 凭据只从终端变量读，不写进命令行。
    expect(s).toContain("read -rs DEBUG_TOKEN");
    expect(s).toMatch(/unset DEBUG_TOKEN REAL_CHAIN_TOKEN/);
    expect(s).not.toMatch(/x-debug-token: [^$"]/);
  });
  it("F4 范围的写法与适配器推出的范围一致：成功 e2e-<编号>，故意失败 e2e-<编号>-f", async () => {
    const src = readFileSync("scripts/real-chain-adapter.mjs", "utf8");
    expect(src).toContain('const scopeOf = (id) => "e2e-" + String(id).toLowerCase()');
    expect(src).toContain("const id = `${runId}-f`;");
    const calls: string[] = [];
    const c = { secret: async () => "t", request: async (path: string, init: Init = {}) => {
      calls.push(`${init.method ?? "GET"} ${path} ${init.body ?? ""}`);
      return { status: 500, json: async () => ({}), text: async () => "{}" };
    } };
    await adapter.triggerFailure(c as unknown as FailCtx, { runId: "rc20270101000000abcd" }).catch(() => undefined);
    expect(calls[0]).toContain('"scope":"e2e-rc20270101000000abcd-f"');
  });
  it("F4 交接报告 E3 动作 3 一行写明运行后清理两组记录并核对", () => {
    const e3 = readFileSync("docs/stage0-report.md", "utf8").split("\n").find((l) => l.includes("最小真实链路（动作 3）")) ?? "";
    for (const part of ["清理", "`e2e-<运行编号>`", "`e2e-<运行编号>-f`", "found:false"]) expect(e3, part).toContain(part);
  });
});
