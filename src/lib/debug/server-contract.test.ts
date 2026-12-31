import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// 调试接口的服务端契约登记（E1b G-g1-08、G-g3-06、G-g4-12、G-g5-07、G-g7-01、G-g2-08）：
// e2e/support/global-setup.ts 开跑前必调 GET /api/debug/run?op=identity，公共夹具的 cleanupAll 在 DELETE 之后必调 GET ?scope=… 读回，
// run-scope-denied 用 GET ?op=live-counts，/debug 页的按钮经服务端动作 POST /debug。这些入口服务端早已接通，
// docs/wiring.md 的服务端契约表和验收登记的 routes 要逐项登记出来，契约矩阵才看得见。
// 解析器用 .ai/bin/acceptance-lib.mjs（E2 动作 8c 的 contract-matrix 读的同一份）：纯 JS、没有类型声明，按路径动态导入。
type Tok = { type: string; value: string };
type Block = { id: string | null; startTok: number; endTok: number };
type Wiring = {
  links: Array<{ id: string; consumerCases: string[] }>;
  server: Array<{ id: string; kind: string; proof: string[]; cells: string[] }>;
};
type Lib = { parseWiring(text: string): Wiring; testBlocks(text: string): { blocks: Block[]; tokens: Tok[] } };
type Route = { call?: number; extra?: string; kind?: string; method?: string; url?: string; none?: string };
type Case = { id: string; module: string; contracts: string[]; routes: Route[] };

const LIB = "../../../.ai/bin/acceptance-lib.mjs";
let lib: Lib;
let wiring: Wiring;
const registry = JSON.parse(readFileSync("e2e/support/required-tests.json", "utf8")) as { cases: Case[] };
const byId = new Map(registry.cases.map((c) => [c.id, c]));
beforeAll(async () => {
  lib = (await import(/* @vite-ignore */ LIB)) as Lib;
  wiring = lib.parseWiring(readFileSync("docs/wiring.md", "utf8"));
});

/** 服务端契约表里"服务端入口或授权"一格写着这个入口的那一行。 */
const serverRow = (needle: string) => wiring.server.find((s) => (s.cells[2] ?? "").includes(needle));

describe("调试接口的 GET 与 /debug 页动作有自己的服务端契约行", () => {
  it.each([
    ["GET /api/debug/run?op=identity", ["foundation:debug-guard", "foundation:run-scenario"]],
    ["GET /api/debug/run?scope=", ["foundation:cleanup", "foundation:run-scope-denied"]],
    ["GET /api/debug/run?op=live-counts", ["foundation:run-scope-denied"]],
    ["POST /debug", ["foundation:run-scenario", "foundation:debug-guard"]],
  ])("%s", (entry, proofs) => {
    const row = serverRow(entry);
    expect(row, `docs/wiring.md 服务端契约表缺 ${entry} 这一行`).toBeDefined();
    expect(row?.kind).toBe("夹具授权");
    expect(row?.proof).toEqual(expect.arrayContaining(proofs));
    for (const p of row?.proof ?? []) expect(byId.get(p)?.module, p).toBe("foundation");
    // 每一格都有内容（required-tests.mjs check 的 wiring-cell），凭据来源写到暂存工作流和本机两处。
    expect(row?.cells.every((c) => c.trim() !== "")).toBe(true);
    expect(row?.cells[3]).toContain(entry === "POST /debug" ? "btdr_session" : "x-debug-token");
  });
  it("身份探测一行写明返回的四个字段、两种 404 和预检中止条件", () => {
    const row = serverRow("GET /api/debug/run?op=identity");
    for (const field of ["databaseRole", "databaseProject", "workerRole", "workerProject"]) expect(row?.cells[4]).toContain(field);
    expect(row?.cells[5]).toContain("404");
    expect(row?.cells[5]).toContain("生产");
    expect(row?.cells[5]).toContain("identityProblems");
    expect(row?.cells[3]).toContain("stage0/github/workflows/e2e.yml");
  });
  it("按范围读回一行写明未登记 400、缺令牌 404 和脱敏", () => {
    const row = serverRow("GET /api/debug/run?scope=");
    expect(row?.cells[5]).toMatch(/400/);
    expect(row?.cells[5]).toMatch(/404/);
    expect(row?.cells[4]).toContain("command_secrets");
    expect(row?.cells[4]).toContain("disclosure_documents");
  });
  it("G-g2-08 S-02 点名调试接口的第四种 Mock 身份 followerB", () => {
    expect(wiring.server.find((s) => s.id === "S-02")?.cells[2]).toContain("followerB");
    const route = readFileSync("src/app/api/debug/run/route.ts", "utf8");
    expect(route).toMatch(/identity: z\.enum\(\["owner", "follower", "followerB", "other"\]\)/);
  });
});

/** 用例的 test 回调解构了哪些夹具（`async ({ page, run }) =>`）。 */
function fixturesOf(tokens: Tok[], block: Block): string[] {
  let k = block.startTok;
  while (k <= block.endTok && !(tokens[k]?.type === "id" && tokens[k]?.value === "async")) k++;
  if (tokens[k + 1]?.value !== "(" || tokens[k + 2]?.value !== "{") return [];
  const out: string[] = [];
  for (let j = k + 3; j <= block.endTok && tokens[j]?.value !== "}"; j++) if (tokens[j]?.type === "id") out.push(tokens[j]?.value ?? "");
  return out;
}

describe("用了 run 夹具的用例都登记了清理后的 GET 读回（G-g3-06、G-g2-08，举一反三到全部用例）", () => {
  it("e2e/support/fixtures.ts 的 run 夹具结束时经 cleanupAll 先 DELETE 再 GET 读回", () => {
    const fixtures = readFileSync("e2e/support/fixtures.ts", "utf8");
    expect(fixtures).toContain("await cleanupAll([...run.children, run]);");
    const run = readFileSync("e2e/support/run.ts", "utf8");
    expect(run).toMatch(/const res = await r\.cleanup\(\);[\s\S]*const back = await r\.read\(\);/);
    expect(run).toContain("this.page.request.get(`/api/debug/run?scope=");
  });
  it("每条用 run 夹具的锁定用例，routes 里都有 POST、GET、DELETE /api/debug/run", () => {
    const missing: string[] = [];
    let checked = 0;
    for (const file of ["foundation", "prices", "disclosures", "facts", "rules", "trading", "console", "notify", "follow"]) {
      const path = join("e2e/acceptance", `${file}.spec.ts`);
      if (!existsSync(path)) continue;
      const { blocks, tokens } = lib.testBlocks(readFileSync(path, "utf8"));
      for (const b of blocks) {
        if (!b.id || !fixturesOf(tokens, b).includes("run")) continue;
        checked += 1;
        const routes = byId.get(b.id)?.routes ?? [];
        for (const method of ["POST", "GET", "DELETE"]) {
          if (!routes.some((r) => r.extra === "/api/debug/run" && r.kind === "api" && r.method === method)) missing.push(`${b.id} ${method}`);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(130);
    expect(missing).toEqual([]);
  });
});

// E1b 第二轮（l3）G2-g7-04、G2-g5-01、G2-g6-03、G2-g1-07：global-setup.ts 在 S-81 之前先调 GET /api/health，这一步也要有自己的服务端契约行：
// 平台放行（预览保护层）、应用层公开的浅探针返回哪些字段、healthProblems 判哪些中止条件、中止时一个运行都不登记。
describe("开跑预检第一步 GET /api/health 有自己的服务端契约行（G2-g7-04、G2-g5-01、G2-g6-03、G2-g1-07）", () => {
  it("G2-g7-01 S-84 一行引用动作的运行证明 debug-actions.test.ts", () => {
    const row = serverRow("POST /debug");
    expect(row?.cells[5]).toContain("src/lib/debug/debug-actions.test.ts");
    expect(existsSync("src/lib/debug/debug-actions.test.ts")).toBe(true);
    const test = readFileSync("src/lib/debug/debug-actions.test.ts", "utf8");
    for (const needle of ['await import("@/app/debug/actions")', "cleanupAction()", "runScenarioAction(", "NEXT_NOT_FOUND", 'VERCEL_ENV = "production"']) expect(test).toContain(needle);
  });
  it("G2-g7-04 健康预检一行：类别、证明用例、平台放行凭据的来源", () => {
    const row = serverRow("GET /api/health");
    expect(row, "docs/wiring.md 服务端契约表缺 GET /api/health 这一行").toBeDefined();
    expect(row?.kind).toBe("夹具授权");
    expect(row?.proof).toEqual(expect.arrayContaining(["foundation:home-health", "foundation:debug-guard"]));
    for (const p of row?.proof ?? []) expect(byId.get(p)?.module, p).toBe("foundation");
    expect(row?.cells.every((c) => c.trim() !== "")).toBe(true);
    for (const needle of ["x-vercel-protection-bypass", "VERCEL_AUTOMATION_BYPASS_SECRET", "stage0/github/workflows/e2e.yml", "不带 `x-debug-token`"]) expect(row?.cells[3]).toContain(needle);
  });
  it("G2-g5-01 返回字段与 src/lib/health.ts#shallowHealth 一致；中止条件写明提交号、适配器、Mock 登录、项目、槽位与代际，且在 S-81 和登记运行之前", () => {
    const row = serverRow("GET /api/health");
    const health = readFileSync("src/lib/health.ts", "utf8");
    const body = health.slice(health.indexOf("export async function shallowHealth"), health.indexOf("class ProbeRollback"));
    const fields = ["environment", "revision", "previewSchemaMode", "slot", "generation", "sharedDatabaseVars", "databaseProject", "workerProject", "auth", "mockLogin", "adapters"];
    for (const f of fields) {
      expect(body, `shallowHealth 返回 ${f}`).toMatch(new RegExp(`\\b${f}\\b`));
      expect(row?.cells[4], `契约行写了 ${f}`).toContain(`\`${f}\``);
    }
    for (const needle of ["healthProblems", "DEPLOYMENT_SHA", "Mock", "EXPECTED_DATABASE_HOST", "EXPECTED_PREVIEW_SLOT", "EXPECTED_PREVIEW_GENERATION", "S-81", "一个运行都不登记", "e2e/support/preflight.test.ts"]) expect(row?.cells[5]).toContain(needle);
  });
  it("G2-g6-03 global-setup.ts 先调 /api/health、healthProblems 不过就中止，之后才调 S-81 的身份探测", () => {
    const setup = readFileSync("e2e/support/global-setup.ts", "utf8");
    const health = setup.indexOf('ctx.get("/api/health")');
    const problems = setup.indexOf("healthProblems(health, process.env)");
    const identity = setup.indexOf('ctx.get("/api/debug/run?op=identity"');
    expect(health).toBeGreaterThan(0);
    expect(problems).toBeGreaterThan(health);
    expect(identity).toBeGreaterThan(problems);
    expect(setup).toContain('"x-vercel-protection-bypass": bypass');
    // 预检里不登记运行：global-setup 不调 POST /api/debug/run。
    expect(setup).not.toMatch(/ctx\.post\(/);
  });
});

describe("开跑预检的凭据来源（G-g5-07）", () => {
  it("暂存的 e2e 工作流在跑 Playwright 那一步给 DEBUG_TOKEN（仓库 secret）和 EXPECTED_DATABASE_HOST（仓库变量）", () => {
    const staged = "stage0/github/workflows/e2e.yml";
    const yml = readFileSync(existsSync(staged) ? staged : ".github/workflows/e2e.yml", "utf8");
    const step = yml.slice(0, yml.indexOf("corepack pnpm e2e"));
    const env = step.slice(step.lastIndexOf("env:"));
    expect(env).toContain("DEBUG_TOKEN: ${{ secrets.DEBUG_TOKEN }}");
    expect(env).toContain("EXPECTED_DATABASE_HOST: ${{ vars.EXPECTED_DATABASE_HOST }}");
    const setup = readFileSync("e2e/support/global-setup.ts", "utf8");
    expect(setup).toContain('ctx.get("/api/debug/run?op=identity", { headers: { "x-debug-token": debugToken() } })');
    expect(setup).toContain("identityProblems(");
  });
});
