import { request, type FullConfig } from "@playwright/test";
import { egressMarker, resetMarker } from "./egress";
import { debugToken } from "./env";

// 写入型测试只打测试目标（plan 3.1）：开跑前读 /api/health 与调试接口的身份，任一不符就整轮中止。
//   环境是预览或本机；提交号相符（DEPLOYMENT_SHA）；数据库角色是 test_web 或 preview_web；
//   数据库是测试项目（项目编号与仓库变量 EXPECTED_DATABASE_HOST 的第一段比对）；开了槽位就要有槽位和代际；每个适配器都是 Mock。
export default async function globalSetup(config: FullConfig): Promise<void> {
  // 浏览器外呼护栏的本轮标记：清掉上一轮留下的（./egress.ts）。
  resetMarker(egressMarker());
  const baseURL = config.projects[0]?.use.baseURL;
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  const ctx = await request.newContext({ baseURL, extraHTTPHeaders: bypass ? { "x-vercel-protection-bypass": bypass } : {} });
  const fail = (why: string): never => {
    throw new Error(`e2e 预检没通过，整轮中止：${why}`);
  };
  try {
    const h = await ctx.get("/api/health");
    if (h.status() !== 200) fail(`/api/health 返回 ${h.status()}`);
    const health = (await h.json()) as Record<string, unknown>;
    if (!["preview", "local"].includes(String(health.environment))) fail(`环境是 ${String(health.environment)}`);
    if (process.env.DEPLOYMENT_SHA && health.revision !== process.env.DEPLOYMENT_SHA) fail("部署的提交号与 DEPLOYMENT_SHA 不一致");
    const adapters = (health.adapters ?? {}) as Record<string, string>;
    const real = Object.entries(adapters).filter(([, mode]) => mode !== "mock").map(([name]) => name);
    if (Object.keys(adapters).length === 0 || real.length) fail(`有适配器不是 Mock：${real.join("、") || "读不到适配器"}`);
    if (health.auth !== "mock") fail("登录适配器不是 mock");
    if (health.previewSchemaMode === "slots" && process.env.INTEGRATION !== "true" && (!health.slot || !health.generation)) fail("槽位模式下没有槽位或代际");
    const id = await ctx.get("/api/debug/run?op=identity", { headers: { "x-debug-token": debugToken() } });
    if (id.status() !== 200) fail(`调试接口身份返回 ${id.status()}`);
    const identity = (await id.json()) as { databaseRole?: string; databaseProject?: string | null };
    if (!["test_web", "preview_web"].includes(String(identity.databaseRole))) fail(`数据库角色是 ${String(identity.databaseRole)}`);
    const expected = process.env.EXPECTED_DATABASE_HOST?.split(".")[0];
    if (expected && identity.databaseProject !== expected) fail("数据库不是仓库变量登记的测试项目");
    if (!expected && process.env.CI) fail("CI 里没有 EXPECTED_DATABASE_HOST，核对不了测试项目");
  } finally {
    await ctx.dispose();
  }
}
