import { request, type FullConfig } from "@playwright/test";
import { egressMarker, resetMarker } from "./egress";
import { debugToken } from "./env";
import { healthProblems, identityProblems, type Health, type Identity } from "./preflight";

// 写入型测试只打测试目标（plan 3.1）：开跑前读 /api/health 与调试接口的身份，任一不符就整轮中止。具体判断见 ./preflight.ts：
//   环境是预览或本机；提交号相符（DEPLOYMENT_SHA）；每个适配器都是 Mock；网页连接（databaseRole）与后台连接（workerRole）的角色都是测试角色、都连着登记的测试项目；
//   开了槽位就要有槽位和代际，并且和 CI 给的预期值一致。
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
    const health = (await h.json()) as Health;
    const fromHealth = healthProblems(health, process.env);
    if (fromHealth.length) fail(fromHealth.join("；"));
    const id = await ctx.get("/api/debug/run?op=identity", { headers: { "x-debug-token": debugToken() } });
    if (id.status() !== 200) fail(`调试接口身份返回 ${id.status()}`);
    const fromIdentity = identityProblems((await id.json()) as Identity, process.env);
    if (fromIdentity.length) fail(fromIdentity.join("；"));
  } finally {
    await ctx.dispose();
  }
}
