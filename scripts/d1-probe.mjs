#!/usr/bin/env node
// 部署探针（只读，不写数据，只打印状态）：
//   node scripts/d1-probe.mjs schema   e2e.yml 在 integration 部署上跑：/api/health?deep=1 必须返回 200 ok（测试库可读写、表已建好）
//   node scripts/d1-probe.mjs health   打印 /api/health 的模式、槽位、代际、共享变量名和适配器
// 读 BASE_URL；设了 VERCEL_AUTOMATION_BYPASS_SECRET 就带放行头；设了 DEPLOYMENT_SHA 就核对部署的提交号。
const base = process.env.BASE_URL;
const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
const command = process.argv[2];

async function get(path) {
  const headers = { accept: "application/json" };
  if (bypass) headers["x-vercel-protection-bypass"] = bypass;
  const response = await fetch(new URL(path, base), { headers, redirect: "manual", signal: AbortSignal.timeout(20000) });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

async function main() {
  if (!base || !["schema", "health"].includes(command)) {
    console.error("用法：BASE_URL=<部署地址> node scripts/d1-probe.mjs schema|health");
    return 2;
  }
  const shallow = await get("/api/health");
  if (shallow.status !== 200 || shallow.body?.status !== "ok") {
    console.log(`D1-PROBE health=unavailable status=${shallow.status}`);
    return 1;
  }
  const b = shallow.body;
  if (process.env.DEPLOYMENT_SHA && b.revision !== process.env.DEPLOYMENT_SHA) {
    console.log(`D1-PROBE revision-mismatch deployed=${String(b.revision).slice(0, 12)}`);
    return 1;
  }
  console.log(`D1-PROBE environment=${b.environment} mode=${b.previewSchemaMode} slot=${b.slot ?? "-"} generation=${b.generation ?? "-"} shared=${(b.sharedDatabaseVars ?? []).join(",") || "-"}`);
  if (command === "health") return 0;
  const deep = await get("/api/health?deep=1");
  console.log(`D1-PROBE schema=${deep.body?.status ?? "unavailable"} status=${deep.status}`);
  return deep.status === 200 && deep.body?.status === "ok" ? 0 : 1;
}

process.exitCode = await main();
