// 最小真实链路适配器（附录 B.2，E3 动作 3 由 node .ai/bin/real-chain.mjs 在受限子进程里调用）。
// 所有请求只经 ctx.request，密钥只经 ctx.secret；不直连外网、不读文件、不读环境变量。
// 本项目的计划（docs/plan.md"最小真实链路"）：external 做（服务 SEC EDGAR）、failure 做；callback、upload、topology 不适用。
// 用法：node .ai/bin/real-chain.mjs --sha <受测提交> --pilot-pr <试点 PR> --allow-secret DEBUG_TOKEN
//   DEBUG_TOKEN 不在运行器的默认允许列表里，要运行者在命令行点名；适配器用它经 /api/debug/run 触发样板任务。

export const secrets = ["DEBUG_TOKEN"];

const scopeOf = (id) => "e2e-" + String(id).toLowerCase().replace(/[^a-z0-9-]/g, "-");

async function debugCall(ctx, body) {
  const token = await ctx.secret("DEBUG_TOKEN");
  const response = await ctx.request("/api/debug/run", { method: "POST", headers: { "content-type": "application/json", "x-debug-token": token }, body: JSON.stringify(body) });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

async function runSample(ctx, id, scenario) {
  const scope = scopeOf(id);
  const reg = await debugCall(ctx, { action: "register", scope });
  if (reg.status !== 201) return { ok: false };
  const run = await debugCall(ctx, { action: "run", scope, scenario, data: { runId: id } });
  const job = run.data?.cycles?.[0]?.jobs?.[0];
  return { ok: run.status === 200 && !!job, status: job?.status ?? null };
}

export async function sendCallback() {
  throw new Error("callback 不适用：本项目没有外部回调");
}

export async function upload() {
  throw new Error("upload 不适用：本项目没有上传入口");
}

/** 只影响测试数据的失败：请求一个不存在的文件编号，记录状态为失败和简短原因。 */
export async function triggerFailure(ctx, { runId }) {
  const id = `${runId}-f`;
  await runSample(ctx, id, "edgar-failure");
  return { id };
}

/** 对 SEC EDGAR 做一次真实往返（manual-test 部署设 ADAPTER_MODE=sandbox，EDGAR 走真实），应用写进 real_chain_records。 */
export async function externalRoundtrip(ctx, { runId }) {
  const r = await runSample(ctx, runId, "edgar-sample");
  return { ok: r.ok && r.status === "ok", ref: runId };
}

/** 用正常的用户入口读回：以发起人身份带调试标记登录，打开 /debug，看页面上有没有这个编号的记录。 */
export async function readBack(ctx, { kind, id }) {
  const scope = scopeOf(id);
  const session = await debugCall(ctx, { action: "session", scope, identity: "owner", debug: true });
  if (session.status !== 200) return { found: false };
  const page = await ctx.request("/debug", { method: "GET" });
  if (page.status !== 200) return { found: false };
  const html = await page.text();
  return { found: html.includes(`data-real-chain-run="${id}"`) && html.includes(`data-kind="${kind}"`) };
}
